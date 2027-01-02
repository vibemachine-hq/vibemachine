/**
 * Polling fallback of cloud git integrations (SPEC §17.44.3 "Events", task VM-859). A master on a LAN gets no webhooks
 * from github.com, gitlab.com, Bitbucket Cloud or Codeberg, so per integration (`settings.events`):
 * - `webhook`: never polls (deliveries reach the master);
 * - `poll`: always polls;
 * - `auto` (default): polls each repo of the integration's projects that got no authenticated webhook delivery of its
 *   own in the last 24 h (since the master started) — a working webhook switches polling off by itself, a dead one back
 *   on, and a repo without a hook is polled while its neighbours deliver (VM-2461).
 * Every `settings.poll_seconds` (default: global `integrations.poll_seconds`, 300; 0 = off) one pass per integration
 * looks at the repos of the projects that use it as their git provider:
 * - the branch list, with `If-None-Match` per page (a 304 costs no GitHub rate limit): heads that moved, appeared or
 *   vanished become `repo.pushed` like a push webhook — run branches, VibeMachine's own recent merges and pushes a
 *   webhook already reported are skipped; the first pass after a start only records the heads. A list longer than
 *   {@link MAX_PAGES} pages is cut: what it does not show is neither deleted nor new (VM-2461), `merge_to` and the
 *   default branch are asked for by name, and the card names the repo;
 * - the most recently updated issue / pull request (conditional too): a change asks the provider sync for a pass soon,
 *   as an issue or pull request webhook does.
 * Every answer's rate-limit headers (`X-RateLimit-*`, GitLab's `RateLimit-*`, Bitbucket's `X-RateLimit-NearLimit`) are
 * the integration's budget, shown on its card. Under 10 % left the integration raises a `health` inbox item (key
 * `integration-budget:<id>`) and polls nothing until the budget resets, so the rest is left for merges and pull
 * requests; a 429 (or a 403 with nothing left) waits for `Retry-After` / the reset. A repo that cannot be read is named in
 * the last error and the others are polled as usual (VM-2290); a pass that read none doubles the interval (at most 1 h)
 * until one succeeds.
 */
import {
  INTEGRATION_EVENT_MODES,
  POLL_SECONDS_MAX,
  POLL_SECONDS_MIN,
  POLLED_PROVIDERS,
  WEBHOOK_PING_WAIT_MS,
  type IntegrationConfig,
  type IntegrationEventMode,
  type IntegrationEvents,
  type IntegrationRateLimit,
  type Repo,
} from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import type { IntegrationRow } from '../db/repositories/integrations.js';
import type { EventBus } from '../events/index.js';
import { BITBUCKET_API } from '../git/bitbucket.js';
import { clonesFromUrl, cloneUrlAt } from '../git/clone-host.js';
import { fetchFailure, type FetchLike } from '../git/fetch.js';
import { ownMergeShas, type RemoteHeads } from '../git/poll.js';
import { normalizeRemote } from '../git/protect.js';
import { latestPush, OWN_MERGE_WINDOW_MS, runBranchMatcher } from '../git/ref-events.js';
import { reviewMoves } from '../git/ref-events.js';
import { remotePath } from '../git/remote-path.js';
import type { ProviderSync } from '../git/provider-sync.js';
import { HealthItems } from '../inbox/health.js';

/**
 * REST bases (as the adapters compute them; core may not import concrete adapters): api.github.com for github.com,
 * `<url>/api/v3` for GitHub Enterprise Server; `<url>/api/v4` for GitLab (gitlab.com by default).
 */
function githubApiBase(url: string | null): string {
  const web = (url || 'https://github.com').replace(/\/+$/, '');
  let host: string;
  try {
    host = new URL(web).hostname.toLowerCase();
  } catch {
    return `${web}/api/v3`;
  }
  if (host === 'github.com' || host === 'www.github.com') return 'https://api.github.com';
  return host.startsWith('api.') ? web : `${web}/api/v3`;
}
const gitlabApiBase = (url: string | null) => `${(url || 'https://gitlab.com').replace(/\/+$/, '')}/api/v4`;

/** A repo counts as reached by webhooks for this long after its last authenticated delivery. */
export const WEBHOOK_FRESH_MS = 24 * 3600_000;
/** Under this share of the limit left the budget is low: a health item, no polls until the reset. */
export const LOW_BUDGET_SHARE = 0.1;
/** Longest wait after failed passes. */
const MAX_BACKOFF_MS = 3600_000;
/** Branch list pages read per repo at most. */
const MAX_PAGES = 10;
/** Branches missing from a list of several pages that one pass asks for by name; the others wait for the next pass. */
const MAX_LOOKUPS = 20;
const TIMEOUT_MS = 20_000;
const UA = 'VibeMachine';

/** Health item key of an integration whose rate-limit budget runs low. */
export const budgetHealthKey = (id: string) => `integration-budget:${id}`;
/** Health item of an integration in `webhook` mode whose webhooks deliver nothing (VM-2195). */
export const webhookHealthKey = (id: string) => `integration-webhook:${id}`;
/**
 * In `webhook` mode a merge VibeMachine pushed to a repo of the integration brings a push delivery; none this long
 * after it (and none since) opens the webhook health item (VM-2195). Silence alone proves nothing: a quiet repo sends
 * nothing either.
 */
export const WEBHOOK_SILENT_AFTER_MS = 3600_000;

/** Problems of the polling settings an integration may carry (any provider; checked by the integration service). */
export function eventSettingProblems(settings: Record<string, unknown>): string[] {
  const out: string[] = [];
  const mode = settings.events;
  if (mode !== undefined && !(INTEGRATION_EVENT_MODES as readonly unknown[]).includes(mode)) {
    out.push(`settings.events: one of ${INTEGRATION_EVENT_MODES.join(', ')}`);
  }
  const s = settings.poll_seconds;
  if (
    s !== undefined &&
    (typeof s !== 'number' || !Number.isInteger(s) || s < POLL_SECONDS_MIN || s > POLL_SECONDS_MAX)
  ) {
    out.push(`settings.poll_seconds: an integer from ${POLL_SECONDS_MIN} to ${POLL_SECONDS_MAX}`);
  }
  return out;
}

/** The mode and interval (seconds, 0 = off) of an integration. */
export function eventSettings(
  settings: Readonly<Record<string, unknown>>,
  defaultSeconds: number,
): { mode: IntegrationEventMode; intervalS: number } {
  const mode = (INTEGRATION_EVENT_MODES as readonly unknown[]).includes(settings.events)
    ? (settings.events as IntegrationEventMode)
    : 'auto';
  const own = settings.poll_seconds;
  const intervalS = typeof own === 'number' && own >= POLL_SECONDS_MIN ? own : defaultSeconds;
  return { mode, intervalS };
}

/** What an answer's headers say about the rate limit. */
export interface RateObservation {
  limit: number | null;
  remaining: number | null;
  resetMs: number | null;
  /** Bitbucket's `X-RateLimit-NearLimit: true` (under 20 % left; it sends no count). */
  near: boolean;
}

const headerNumber = (h: Headers, name: string): number | null => {
  const v = h.get(name);
  if (v === null || v.trim() === '') return null;
  const n = Number(v.split(/[,;]/)[0]!.trim());
  return Number.isFinite(n) && n >= 0 ? n : null;
};

/**
 * The rate limit an answer reports: `X-RateLimit-Limit/Remaining/Reset` (GitHub, Gitea/Forgejo deployments, Bitbucket's
 * limit), `RateLimit-Limit/Remaining/Reset` (GitLab, the IETF draft), `X-RateLimit-NearLimit` (Bitbucket). A reset above
 * 10^9 is an epoch in seconds, else seconds from now. Null when the answer names none.
 */
export function rateLimitOf(h: Headers, now: number): RateObservation | null {
  const limit = headerNumber(h, 'x-ratelimit-limit') ?? headerNumber(h, 'ratelimit-limit');
  const remaining = headerNumber(h, 'x-ratelimit-remaining') ?? headerNumber(h, 'ratelimit-remaining');
  const reset = headerNumber(h, 'x-ratelimit-reset') ?? headerNumber(h, 'ratelimit-reset');
  const near = (h.get('x-ratelimit-nearlimit') ?? '').toLowerCase() === 'true';
  if (limit === null && remaining === null && !near) return null;
  const resetMs = reset === null ? null : reset > 1e9 ? reset * 1000 : now + reset * 1000;
  return {
    limit: limit === null ? null : Math.floor(limit),
    remaining: remaining === null ? null : Math.floor(remaining),
    resetMs,
    near,
  };
}

/** `Retry-After` in ms from now (seconds or an HTTP date), or null. */
export function retryAfterMs(h: Headers, now: number): number | null {
  const v = h.get('retry-after');
  if (!v) return null;
  const s = Number(v);
  if (Number.isFinite(s)) return Math.max(0, s * 1000);
  const at = Date.parse(v);
  return Number.isFinite(at) ? Math.max(0, at - now) : null;
}

/** Whether an observation is under the warning threshold. */
export function budgetLow(o: Pick<RateObservation, 'limit' | 'remaining' | 'near'>): boolean {
  if (o.remaining !== null && o.limit) return o.remaining < o.limit * LOW_BUDGET_SHARE;
  if (o.remaining === 0) return true;
  return o.near;
}

/** One activity check: the URL to read and the signature of what it answered (a change asks for a sync pass). */
interface ActivityWatch {
  key: string;
  url(since: string | null): string;
  /** Since-mode (Gitea issues have no sort): any item updated after the previous check is a change. */
  since?: boolean;
  /** The server answers 404 here while the repo has no commits (Gitea and Forgejo pull requests): nothing to list yet. */
  missingWhenEmpty?: boolean;
  sig(body: unknown): string;
}

/** How to watch one repo of a provider. */
interface WatchPlan {
  headers: Record<string, string>;
  branches: string;
  /** One branch by name, and its head in the answer. */
  branch(name: string): string;
  head(body: unknown): string;
  heads(body: unknown): RemoteHeads;
  next(body: unknown, headers: Headers): string | null;
  activity: ActivityWatch[];
}

const arr = (v: unknown): Record<string, unknown>[] =>
  Array.isArray(v) ? (v as Record<string, unknown>[]).filter((x) => x && typeof x === 'object') : [];
const str = (v: unknown): string => (typeof v === 'string' || typeof v === 'number' ? String(v) : '');
const firstSig = (items: Record<string, unknown>[], updated: string) =>
  items[0] ? `${str(items[0].id)}:${str(items[0][updated])}` : '';

/** The `rel="next"` URL of a `Link` header (GitHub, GitLab, Gitea). */
export function linkNext(h: Headers): string | null {
  const link = h.get('link');
  if (!link) return null;
  for (const part of link.split(',')) {
    const m = /<([^>]+)>\s*;\s*rel="?next"?/.exec(part);
    if (m) return m[1]!;
  }
  return null;
}

/** A field of an object field (`commit.sha`), as text. */
const nested = (v: unknown, a: string, b: string): string =>
  str(((v as Record<string, unknown> | undefined)?.[a] as Record<string, unknown> | undefined)?.[b]);
/** A branch name in a URL path whose slashes stay (GitHub, Bitbucket). */
const encPath = (name: string) => name.split('/').map(encodeURIComponent).join('/');

/** The watch plan of a repo, or null when the provider cannot be polled. */
export function watchPlan(cfg: IntegrationConfig, path: string): WatchPlan | null {
  const secret = cfg.auth.secret ?? '';
  const linkOnly = (_b: unknown, h: Headers) => linkNext(h);
  switch (cfg.provider) {
    case 'github': {
      const base = `${githubApiBase(cfg.url)}/repos/${path}`;
      return {
        headers: {
          accept: 'application/vnd.github+json',
          'x-github-api-version': '2022-11-28',
          'user-agent': UA,
          ...(secret ? { authorization: `Bearer ${secret}` } : {}),
        },
        branches: `${base}/branches?per_page=100`,
        branch: (name) => `${base}/branches/${encPath(name)}`,
        head: (b) => nested(b, 'commit', 'sha'),
        heads: (b) =>
          Object.fromEntries(arr(b).map((x) => [str(x.name), str((x.commit as { sha?: unknown } | undefined)?.sha)])),
        next: linkOnly,
        // Issues include pull requests; a comment or review updates `updated_at`.
        activity: [
          {
            key: 'issues',
            url: () => `${base}/issues?state=all&sort=updated&direction=desc&per_page=1`,
            sig: (b) => firstSig(arr(b), 'updated_at'),
          },
        ],
      };
    }
    case 'gitlab': {
      const base = `${gitlabApiBase(cfg.url)}/projects/${encodeURIComponent(path)}`;
      const recent = '?order_by=updated_at&sort=desc&per_page=1&scope=all';
      return {
        headers: { accept: 'application/json', 'user-agent': UA, ...(secret ? { 'private-token': secret } : {}) },
        branches: `${base}/repository/branches?per_page=100`,
        branch: (name) => `${base}/repository/branches/${encodeURIComponent(name)}`,
        head: (b) => nested(b, 'commit', 'id'),
        heads: (b) =>
          Object.fromEntries(arr(b).map((x) => [str(x.name), str((x.commit as { id?: unknown } | undefined)?.id)])),
        next: linkOnly,
        activity: [
          { key: 'issues', url: () => `${base}/issues${recent}`, sig: (b) => firstSig(arr(b), 'updated_at') },
          {
            key: 'merge_requests',
            url: () => `${base}/merge_requests${recent}`,
            sig: (b) => firstSig(arr(b), 'updated_at'),
          },
        ],
      };
    }
    case 'bitbucket': {
      const base = `${BITBUCKET_API}/repositories/${path}`;
      const authorization =
        cfg.auth.method === 'basic'
          ? `Basic ${Buffer.from(`${cfg.auth.username ?? ''}:${secret}`).toString('base64')}`
          : `Bearer ${secret}`;
      const values = (b: unknown) => arr((b as { values?: unknown } | undefined)?.values);
      return {
        headers: { accept: 'application/json', 'user-agent': UA, ...(secret ? { authorization } : {}) },
        branches: `${base}/refs/branches?pagelen=100`,
        branch: (name) => `${base}/refs/branches/${encPath(name)}`,
        head: (b) => nested(b, 'target', 'hash'),
        heads: (b) =>
          Object.fromEntries(
            values(b).map((x) => [str(x.name), str((x.target as { hash?: unknown } | undefined)?.hash)]),
          ),
        next: (b) => {
          const n = (b as { next?: unknown } | undefined)?.next;
          return typeof n === 'string' && n.startsWith(`${BITBUCKET_API}/`) ? n : null;
        },
        activity: [
          {
            key: 'pullrequests',
            url: () => `${base}/pullrequests?state=OPEN&state=MERGED&state=DECLINED&sort=-updated_on&pagelen=1`,
            sig: (b) => firstSig(values(b), 'updated_on'),
          },
        ],
      };
    }
    case 'gitea':
    case 'forgejo': {
      if (!cfg.url) return null;
      const base = `${cfg.url.replace(/\/+$/, '')}/api/v1/repos/${path}`;
      return {
        headers: {
          accept: 'application/json',
          'user-agent': UA,
          ...(secret ? { authorization: `token ${secret}` } : {}),
        },
        branches: `${base}/branches?limit=50`,
        branch: (name) => `${base}/branches/${encodeURIComponent(name)}`,
        head: (b) => nested(b, 'commit', 'id'),
        heads: (b) =>
          Object.fromEntries(arr(b).map((x) => [str(x.name), str((x.commit as { id?: unknown } | undefined)?.id)])),
        next: linkOnly,
        activity: [
          {
            key: 'pulls',
            missingWhenEmpty: true,
            url: () => `${base}/pulls?state=all&sort=recentupdate&limit=1`,
            sig: (b) => firstSig(arr(b), 'updated_at'),
          },
          {
            // The issue list has no sort: anything updated since the previous check (server time) is a change.
            key: 'issues',
            since: true,
            url: (since) =>
              `${base}/issues?state=all&type=issues&limit=1${since ? `&since=${encodeURIComponent(since)}` : ''}`,
            sig: (b) => (arr(b).length ? 'changed' : ''),
          },
        ],
      };
    }
    default:
      return null;
  }
}

class RateLimited extends Error {
  constructor(readonly untilMs: number) {
    super('rate limit reached');
  }
}

/** An answer that is a refusal. */
class Refused extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** No answer at all: the git server may be down, not only this repo. */
class Unreachable extends Error {}
/** This many repos in a row without an answer end the pass: each may take the whole timeout. */
const UNREACHABLE_MAX = 3;
/**
 * Heads older than this are only a new baseline (VM-2290): the events that tell known pushes may be deleted by now
 * (`activity.retention_days`). Longer than the longest poll interval (a day).
 */
const HEADS_MAX_AGE_MS = 7 * 24 * 3600_000;
/** Heads may be read a moment after the event of the push that made them. */
const HEADS_SLACK_MS = 3600_000;

/** Per-integration poll state (in memory: a restart starts with a baseline pass). */
interface PollState {
  nextAt: number;
  lastPollAt: number | null;
  lastError: string | null;
  failures: number;
  rate: (RateObservation & { observedAt: number; low: boolean }) | null;
  busy: boolean;
}

/** Per-repo watch state. */
interface RepoState {
  remote: string;
  heads: RemoteHeads | undefined;
  /** When `heads` were read (ms): polling may have paused since, e.g. while webhooks arrived. */
  headsAt: number;
  /** The branch list had more than {@link MAX_PAGES} pages at the last read. */
  cut: boolean;
  /** `heads` may lack branches the server has: the list was cut, or a branch could not be asked for by name. */
  partial: boolean;
  /** Branches the server said it does not have when asked by name. */
  absent: Set<string>;
  /** The repo's path when the server answered to another one than the remote and its address say (GitLab). */
  path: string | null;
  /** Conditional request cache: URL → ETag / Last-Modified and the parsed answer it stands for. */
  pages: Map<string, { etag: string | null; modified: string | null; body: unknown; headers: Headers }>;
  sigs: Map<string, string>;
  since: Map<string, string>;
}

/** A repo's branches as one pass read them. */
interface BranchList {
  heads: RemoteHeads;
  pages: number;
  cut: boolean;
}

/** What a pass found in a project's repos. */
interface Seen {
  published: number;
  activity: boolean;
}

export interface IntegrationPollerOptions {
  repos: Pick<Repositories, 'projects' | 'repos' | 'events' | 'inbox'>;
  /** Integration rows and their resolved configs (credentials read per pass, so rotations apply). */
  integrations: {
    rows(): IntegrationRow[];
    adapterConfig(row: IntegrationRow): IntegrationConfig;
    /** Reads the row's external secret refs first (VM-852). */
    prepare?(row: IntegrationRow): Promise<void>;
  };
  sync?: Pick<ProviderSync, 'soon'>;
  events?: EventBus;
  fetch?: FetchLike;
  now?: () => number;
  /** Global `integrations.poll_seconds` (0 = off). */
  defaultSeconds?: () => number;
  /** How often due passes are looked for (default 15 s). */
  tickMs?: number;
  /** Removes credentials from error text (the master's redactor). */
  redact?: (text: string) => string;
  log?: (msg: string, data?: Record<string, unknown>) => void;
}

export class IntegrationPoller {
  private readonly state = new Map<string, PollState>();
  private readonly repoState = new Map<string, RepoState>();
  /** Project id → last authenticated webhook delivery (ms). */
  private readonly webhooks = new Map<string, number>();
  /** Repo id → last authenticated webhook delivery about it (ms, VM-2461): a hook is set per repo. */
  private readonly repoWebhooks = new Map<string, number>();
  /** Project id → last webhook install through the API (ms, VM-2195). */
  private readonly installs = new Map<string, number>();
  /** Project id → deliveries refused for a bad signature or token, and the last one (VM-2195). */
  private readonly rejected = new Map<string, { count: number; at: number }>();
  /** Since when deliveries are counted (webhook state lives in memory). */
  private readonly startedAt: number;
  private timer: NodeJS.Timeout | undefined;
  private ticking: Promise<void> | undefined;

  constructor(private readonly opts: IntegrationPollerOptions) {
    this.startedAt = this.now();
  }

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), this.opts.tickMs ?? 15_000);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /**
   * An authenticated webhook delivery for a project (from the webhook routes), with the repo it is about once that is
   * known: only that repo needs no polling (VM-2461).
   */
  noteWebhook(projectId: string, repoId?: string): void {
    this.webhooks.set(projectId, this.now());
    if (repoId) this.repoWebhooks.set(repoId, this.now());
  }

  /** A delivery refused for a bad or missing signature/token (VM-2195): counted on the integration's card. */
  noteRejected(projectId: string): void {
    const r = this.rejected.get(projectId);
    this.rejected.set(projectId, { count: (r?.count ?? 0) + 1, at: this.now() });
  }

  /** The project's webhooks were (re)installed through the API now (VM-2195). */
  noteInstalled(projectId: string): void {
    this.installs.set(projectId, this.now());
  }

  /** The project's last authenticated webhook delivery (ms), if one came since the master started. */
  lastWebhook(projectId: string): number | undefined {
    return this.webhooks.get(projectId);
  }

  private defaultSeconds(): number {
    return this.opts.defaultSeconds?.() ?? 300;
  }

  /** Integrations the poller looks after: enabled, a pollable provider, a git or tracker role. */
  private candidates(): IntegrationRow[] {
    return this.opts.integrations
      .rows()
      .filter(
        (r) =>
          r.enabled &&
          (POLLED_PROVIDERS as readonly string[]).includes(r.provider) &&
          (r.kinds.includes('git') || r.kinds.includes('tracker')),
      );
  }

  /** Whether a git provider's name is this integration (its name, or the legacy provider it was migrated from). */
  private isHost(row: IntegrationRow, provider: string | null | undefined): boolean {
    const name = provider?.toLowerCase();
    if (!name) return false;
    return (
      name === row.name.toLowerCase() ||
      (row.migrated_table === 'git_providers' && name === row.migrated_key?.toLowerCase())
    );
  }

  /** The project's repos on this integration: by their own host (VM-3117), else by the project's git provider. */
  private reposOn(row: IntegrationRow, projectId: string): Repo[] {
    const provider = this.opts.repos.projects.get(projectId)?.git_provider;
    return this.opts.repos.repos.list(projectId).filter((r) => this.isHost(row, r.host ?? provider));
  }

  /** Projects whose git provider is this integration, or with a repo hosted on it. */
  private projectsOf(row: IntegrationRow): string[] {
    return this.opts.repos.projects
      .list()
      .filter(
        (p) =>
          this.isHost(row, p.git_provider) ||
          this.opts.repos.repos.list(p.id).some((r) => r.host && this.isHost(row, r.host)),
      )
      .map((p) => p.id);
  }

  private repoFresh(repoId: string, now: number): boolean {
    const at = this.repoWebhooks.get(repoId);
    return at !== undefined && now - at < WEBHOOK_FRESH_MS;
  }

  /** Whether webhooks cover the project: every repo a pass would read had a delivery of its own (VM-2461). */
  private covered(row: IntegrationRow, projectId: string, now: number): boolean {
    const repos = this.reposOn(row, projectId).filter((r) => r.provider_access && remotePath(r));
    if (repos.length) return repos.every((r) => this.repoFresh(r.id, now));
    const at = this.webhooks.get(projectId);
    return at !== undefined && now - at < WEBHOOK_FRESH_MS;
  }

  /** The projects a pass polls now (empty: webhooks cover them, polling is off or the mode is `webhook`). */
  private polledProjects(
    row: IntegrationRow,
    now: number,
  ): { active: IntegrationEvents['active']; projects: string[] } {
    const { mode, intervalS } = eventSettings(row.settings, this.defaultSeconds());
    if (mode === 'webhook') return { active: 'webhook', projects: [] };
    if (intervalS <= 0) return { active: 'off', projects: [] };
    const projects = this.projectsOf(row);
    if (mode === 'poll') return { active: 'poll', projects };
    const quiet = projects.filter((p) => !this.covered(row, p, now));
    if (projects.length > 0 && quiet.length === 0) return { active: 'webhook', projects: [] };
    return { active: 'poll', projects: quiet };
  }

  /** Runs every pass that is due (one pass per integration at a time; integrations one after another). */
  tick(): Promise<void> {
    if (this.ticking) return this.ticking;
    const run = (async () => {
      const now = this.now();
      const rows = this.candidates();
      const live = new Set(rows.map((r) => r.id));
      for (const [id, st] of this.state) {
        if (live.has(id)) continue;
        this.state.delete(id);
        // Disabled, removed or no longer a git/tracker integration: its budget item has nothing left to watch.
        if (st.rate?.low) this.healthItems().resolve(budgetHealthKey(id), 'integration no longer polled');
      }
      for (const row of this.opts.integrations.rows()) {
        if (!live.has(row.id) && this.healthItems().episode(webhookHealthKey(row.id))) {
          this.healthItems().resolve(webhookHealthKey(row.id), `integration ${row.name} no longer waits for webhooks`);
        }
      }
      const repos = new Set(this.opts.repos.repos.listAll().map((r) => r.id));
      for (const id of this.repoState.keys()) if (!repos.has(id)) this.repoState.delete(id);
      for (const id of this.repoWebhooks.keys()) if (!repos.has(id)) this.repoWebhooks.delete(id);
      for (const row of rows) {
        this.webhookHealth(row, now);
        const st = this.stateOf(row.id);
        if (st.busy || now < st.nextAt) continue;
        const { projects } = this.polledProjects(row, now);
        if (!projects.length) continue;
        const auto = eventSettings(row.settings, this.defaultSeconds()).mode === 'auto';
        await this.pollIntegration(row, projects, auto ? (repo) => this.repoFresh(repo.id, now) : undefined);
      }
    })().finally(() => (this.ticking = undefined));
    this.ticking = run;
    return run;
  }

  private stateOf(id: string): PollState {
    let st = this.state.get(id);
    if (!st) {
      st = { nextAt: 0, lastPollAt: null, lastError: null, failures: 0, rate: null, busy: false };
      this.state.set(id, st);
    }
    return st;
  }

  /**
   * One pass now over the given projects' repos (tests and `tick`) without those `skip` names (webhooks cover them);
   * returns the `repo.pushed` events published.
   */
  async pollIntegration(row: IntegrationRow, projectIds?: string[], skip?: (repo: Repo) => boolean): Promise<number> {
    const st = this.stateOf(row.id);
    if (st.busy) return 0;
    const start = this.now();
    // Still low and not reset yet: nothing is spent (the rest is for merges and pull requests).
    if (st.rate?.low && st.rate.resetMs !== null && st.rate.resetMs > start) {
      st.nextAt = st.rate.resetMs;
      return 0;
    }
    st.busy = true;
    const { intervalS } = eventSettings(row.settings, this.defaultSeconds());
    const intervalMs = Math.max(intervalS, POLL_SECONDS_MIN) * 1000;
    let published = 0;
    try {
      await this.opts.integrations.prepare?.(row);
      const cfg = this.opts.integrations.adapterConfig(row);
      const ids = projectIds ?? this.projectsOf(row);
      const failed: string[] = [];
      let read = 0;
      let silent = 0;
      for (const projectId of ids) {
        if (silent >= UNREACHABLE_MAX) break;
        const seen: Seen = { published: 0, activity: false };
        try {
          for (const repo of this.reposOn(row, projectId)) {
            if (!repo.provider_access || skip?.(repo)) continue;
            const path = this.repoStateOf(repo).path ?? remotePath(repo, cfg);
            const plan = path ? watchPlan(cfg, path) : null;
            if (!plan) continue;
            // One repo that cannot be read (deleted, renamed, no access) does not stop the others (VM-2290).
            const errors: unknown[] = [];
            if (await this.pollRepo(row, cfg, st, repo, plan, seen, errors)) read++;
            if (errors.length) {
              const slug = this.opts.repos.projects.get(projectId)?.slug ?? projectId;
              failed.push(
                `${slug}/${repo.name}: ${errors[0] instanceof Error ? errors[0].message : String(errors[0])}`,
              );
            }
            silent = errors.some((e) => e instanceof Unreachable) ? silent + 1 : 0;
            if (st.rate?.low || silent >= UNREACHABLE_MAX) break;
          }
        } finally {
          published += seen.published;
          if (seen.activity && this.opts.sync) {
            void this.opts.sync
              .soon(projectId)
              .catch((err: unknown) =>
                this.opts.log?.('poll sync failed', { project_id: projectId, error: String(err) }),
              );
          }
        }
        if (st.rate?.low) break;
      }
      const error = failed.length > 1 ? `${failed.length} repos failed, first ${failed[0]}` : failed[0];
      if (error && read === 0) throw new Error(error);
      const before = st.lastError;
      st.failures = 0;
      st.lastError = error ? this.errorText(error) : null;
      if (st.lastError && st.lastError !== before)
        this.opts.log?.('integration poll failed for some repos', { integration: row.name, error: st.lastError });
      st.nextAt = this.now() + intervalMs;
      if (st.rate?.low && st.rate.resetMs !== null) st.nextAt = Math.max(st.nextAt, st.rate.resetMs);
    } catch (err) {
      if (err instanceof RateLimited) {
        st.lastError = `rate limit reached: polling waits until ${new Date(err.untilMs).toISOString()}`;
        st.nextAt = Math.max(err.untilMs, this.now() + intervalMs);
      } else {
        st.failures++;
        st.lastError = this.errorText(err instanceof Error ? err.message : String(err));
        st.nextAt = this.now() + Math.min(intervalMs * 2 ** st.failures, Math.max(intervalMs, MAX_BACKOFF_MS));
        this.opts.log?.('integration poll failed', { integration: row.name, error: st.lastError });
      }
    } finally {
      st.lastPollAt = start;
      st.busy = false;
      this.budgetHealth(row, st);
    }
    return published;
  }

  private errorText(msg: string): string {
    return (this.opts.redact ? this.opts.redact(msg) : msg).slice(0, 500);
  }

  private repoStateOf(repo: Repo): RepoState {
    let rs = this.repoState.get(repo.id);
    if (!rs || rs.remote !== repo.remote) {
      rs = {
        remote: repo.remote,
        heads: undefined,
        headsAt: 0,
        cut: false,
        partial: false,
        absent: new Set(),
        path: null,
        pages: new Map(),
        sigs: new Map(),
        since: new Map(),
      };
      this.repoState.set(repo.id, rs);
    }
    return rs;
  }

  /**
   * Looks at one repo; what it finds goes to `seen`, its failures to `errors` (only a reached rate limit throws).
   * Returns whether its branches were read.
   */
  private async pollRepo(
    row: IntegrationRow,
    cfg: IntegrationConfig,
    st: PollState,
    repo: Repo,
    initial: WatchPlan,
    seen: Seen,
    errors: unknown[],
  ): Promise<boolean> {
    const rs = this.repoStateOf(repo);
    const at = this.now();
    let plan = initial;
    let list: BranchList;
    try {
      try {
        list = await this.branchList(row, st, rs, plan);
      } catch (err) {
        if (!(err instanceof Refused && err.status === 404)) throw err;
        const path = await this.gitlabPath(row, cfg, st, rs, repo);
        const other = path ? watchPlan(cfg, path) : null;
        if (!other) throw err;
        plan = other;
        list = await this.branchList(row, st, rs, plan);
        rs.path = path;
      }
    } catch (err) {
      if (err instanceof RateLimited) throw err;
      errors.push(err);
      return false;
    }
    const { heads, cut } = list;
    const noBranches = !cut && Object.keys(heads).length === 0;
    const before = at - rs.headsAt <= HEADS_MAX_AGE_MS ? rs.heads : undefined;
    const beforeAt = rs.headsAt;
    const wasPartial = rs.partial;
    const wasAbsent = rs.absent;
    let partial = cut;
    const absent = new Set<string>();
    if (list.pages > 1) {
      // Not all of the server's branches, or read page by page while they changed: a branch the list lacks is asked for
      // by name before it counts as deleted; one that was not asked for keeps its old head (VM-2461).
      const watched = new Set([repo.merge_to, repo.default_branch].filter(Boolean));
      const isRun = runBranchMatcher(this.opts.repos, repo);
      const gone = Object.keys(before ?? {}).filter((b) => !heads[b] && !watched.has(b));
      let lookups = MAX_LOOKUPS;
      for (const branch of [...watched, ...gone]) {
        if (heads[branch]) continue;
        const old = before?.[branch];
        if (!watched.has(branch)) {
          if (!cut && isRun(branch)) continue; // never reported
          if (cut || lookups <= 0) {
            if (old) heads[branch] = old;
            continue;
          }
        }
        let found: string | null | undefined;
        if (!st.rate?.low) {
          lookups--;
          try {
            const ans = await this.get(row, st, rs, plan.branch(branch), plan.headers, watched.has(branch));
            found = plan.head(ans.body) || undefined;
          } catch (err) {
            if (err instanceof RateLimited) throw err;
            // 301: GitHub's answer for a renamed branch (a renamed repo would have failed the list).
            if (err instanceof Refused && (err.status === 404 || err.status === 301)) found = null;
            else {
              errors.push(err);
              if (err instanceof Unreachable) lookups = 0;
            }
          }
        }
        if (found) heads[branch] = found;
        else if (found === null) absent.add(branch);
        else if (old) heads[branch] = old;
        else partial = true;
      }
    }
    rs.heads = heads;
    rs.headsAt = at;
    rs.cut = cut;
    rs.partial = partial;
    rs.absent = absent;
    if (before) {
      // A branch seen for the first time is new only when the read before would have shown it.
      const isNew = (branch: string) => (!cut && !wasPartial) || wasAbsent.has(branch);
      seen.published += this.report(repo, before, heads, beforeAt, isNew);
    }
    // Activity: issues and pull requests.
    for (const w of plan.activity) {
      if (st.rate?.low) break;
      const since = w.since ? (rs.since.get(w.key) ?? null) : null;
      let ans: { body: unknown; headers: Headers };
      try {
        ans = await this.get(row, st, rs, w.url(since), plan.headers, !w.since);
      } catch (err) {
        if (err instanceof RateLimited) throw err;
        // The branch list was read, so the repo exists; without a branch it is new and empty (VM-3183).
        if (w.missingWhenEmpty && noBranches && err instanceof Refused && err.status === 404) {
          rs.sigs.set(w.key, '');
          continue;
        }
        errors.push(err);
        if (err instanceof Unreachable) break;
        continue; // e.g. pull requests are off in this repo
      }
      const sig = w.sig(ans.body);
      const prev = rs.sigs.get(w.key);
      if (w.since) {
        if (since !== null && sig) seen.activity = true;
        const date = Date.parse(ans.headers.get('date') ?? '');
        rs.since.set(
          w.key,
          new Date(Number.isFinite(date) ? date : this.now()).toISOString().replace(/\.\d{3}Z$/, 'Z'),
        );
      } else if (prev !== undefined && prev !== sig) {
        seen.activity = true;
      }
      rs.sigs.set(w.key, sig);
    }
    return true;
  }

  /** Branch heads, page by page, each page conditional; `cut` = the server has more pages than are read. */
  private async branchList(row: IntegrationRow, st: PollState, rs: RepoState, plan: WatchPlan): Promise<BranchList> {
    const heads: RemoteHeads = {};
    let url: string | null = plan.branches;
    let pages = 0;
    for (; url && pages < MAX_PAGES; pages++) {
      const ans = await this.get(row, st, rs, url, plan.headers);
      Object.assign(heads, plan.heads(ans.body));
      url = plan.next(ans.body, ans.headers);
    }
    for (const k of Object.keys(heads)) if (!heads[k]) delete heads[k];
    return { heads, pages, cut: url !== null };
  }

  /**
   * GitLab below a path whose integration has an address without it (an internal one): the project whose clone URL has
   * the remote's path, looked for without the remote's first segments. Null when there is none.
   */
  private async gitlabPath(
    row: IntegrationRow,
    cfg: IntegrationConfig,
    st: PollState,
    rs: RepoState,
    repo: Repo,
  ): Promise<string | null> {
    if (cfg.provider !== 'gitlab') return null;
    const want = normalizeRemote(repo.remote)?.path;
    const segments = (remotePath(repo, cfg) ?? '').split('/');
    for (let i = 1; i <= segments.length - 2; i++) {
      const path = segments.slice(i).join('/');
      const plan = watchPlan(cfg, path);
      if (!plan) return null;
      const url = `${gitlabApiBase(cfg.url)}/projects/${encodeURIComponent(path)}`;
      try {
        const { body } = await this.get(row, st, rs, url, plan.headers, false);
        const clone = clonesFromUrl(cfg)
          ? cloneUrlAt(cfg.url || 'https://gitlab.com', path)
          : str((body as { http_url_to_repo?: unknown } | undefined)?.http_url_to_repo);
        if (want && normalizeRemote(clone)?.path === want) return path;
      } catch (err) {
        if (!(err instanceof Refused)) throw err;
      }
    }
    return null;
  }

  /** One GET, conditional when the URL was read before; a 304 answers the cached body. Rate limits are recorded. */
  private async get(
    row: IntegrationRow,
    st: PollState,
    rs: RepoState,
    url: string,
    headers: Record<string, string>,
    conditional = true,
  ): Promise<{ body: unknown; headers: Headers }> {
    const cached = conditional ? rs.pages.get(url) : undefined;
    const h: Record<string, string> = { ...headers };
    if (cached?.etag) h['if-none-match'] = cached.etag;
    if (cached?.modified) h['if-modified-since'] = cached.modified;
    const now = this.now();
    let res: Response;
    try {
      res = await (this.opts.fetch ?? fetch)(url, {
        method: 'GET',
        headers: h,
        signal: AbortSignal.timeout(TIMEOUT_MS),
        redirect: 'manual', // a renamed repo: an answer like any other refusal, never followed
      });
    } catch (err) {
      throw new Unreachable(`${row.provider} unreachable (${fetchFailure(err, TIMEOUT_MS)})`, { cause: err });
    }
    this.observe(st, res.headers, now);
    const where = new URL(url).pathname;
    if (res.status === 304 && cached) {
      await res.body?.cancel().catch(() => undefined);
      return { body: cached.body, headers: cached.headers };
    }
    const retry = retryAfterMs(res.headers, now);
    if (res.status === 429 || (res.status === 403 && st.rate?.remaining === 0)) {
      await res.body?.cancel().catch(() => undefined);
      const until = retry !== null ? now + retry : (st.rate?.resetMs ?? now + 60_000);
      throw new RateLimited(Math.max(until, now + 1000));
    }
    const text = await res.text();
    if (!res.ok) throw new Refused(res.status, `${row.provider} answered ${res.status} on GET ${where}`);
    let body: unknown;
    try {
      body = text ? JSON.parse(text) : undefined;
    } catch {
      throw new Error(`${row.provider} answered no JSON on GET ${where}`);
    }
    if (conditional) {
      const etag = res.headers.get('etag');
      const modified = res.headers.get('last-modified');
      if (etag || modified) rs.pages.set(url, { etag, modified, body, headers: res.headers });
      else rs.pages.delete(url);
    }
    return { body, headers: res.headers };
  }

  private observe(st: PollState, h: Headers, now: number): void {
    const o = rateLimitOf(h, now);
    if (!o) return;
    st.rate = { ...o, observedAt: now, low: budgetLow(o) };
  }

  private healthItems(): HealthItems {
    return new HealthItems({
      repos: this.opts.repos,
      events: this.opts.events,
      ...(this.opts.now ? { now: this.opts.now } : {}),
    });
  }

  /** Raises the budget item when the budget turned low, resolves it once an answer shows enough again. */
  private budgetHealth(row: IntegrationRow, st: PollState): void {
    const items = this.healthItems();
    const key = budgetHealthKey(row.id);
    const r = st.rate;
    if (r?.low) {
      if (items.open(key)) return;
      const left =
        r.remaining !== null && r.limit !== null ? `${r.remaining} of ${r.limit} requests left` : 'near the limit';
      items.raise({
        key,
        title: `Integration ${row.name} is low on API rate limit`,
        context: [
          `The ${row.provider} API reports ${left}${r.resetMs !== null ? `; it resets at ${new Date(r.resetMs).toISOString()}` : ''}.`,
          'Polling waits for the reset so merges and pull requests keep the rest.',
          `If this repeats, raise its interval (\`vibem integration set ${row.name} --setting poll_seconds=900\`, with its other settings) or let webhooks reach the master (\`--setting events=webhook\`).`,
        ].join('\n'),
        urgency: 'normal',
      });
    } else if (r && items.episode(key)) {
      items.resolve(key, `integration ${row.name} has API budget again`);
    }
  }

  /**
   * A push VibeMachine made to a provider repo of a project of `row` (its merges, `run.merged` / `task.merged`) after
   * the project's last delivery (or the master's start) and at least {@link WEBHOOK_SILENT_AFTER_MS} ago: the git
   * server should have sent a push delivery for it. Null when there is none.
   */
  private unansweredPush(row: IntegrationRow, now: number): { project: string; repo: string; at: string } | null {
    for (const projectId of this.projectsOf(row)) {
      const from = Math.max(this.startedAt, this.webhooks.get(projectId) ?? 0);
      const since = new Date(from).toISOString();
      const until = new Date(now - WEBHOOK_SILENT_AFTER_MS).toISOString();
      const remote = new Set(
        this.reposOn(row, projectId)
          .filter((r) => r.provider_access && r.role !== 'reference')
          .map((r) => r.name),
      );
      for (const type of ['run.merged', 'task.merged'] as const) {
        for (const e of this.opts.repos.events.list({ type, project_id: projectId, since })) {
          if (e.ts <= since || e.ts > until) continue;
          const names =
            type === 'run.merged'
              ? [(e.data as { repo?: unknown } | null)?.repo].filter((n): n is string => typeof n === 'string')
              : reviewMoves(e.data).map((m) => m.repo);
          const repo = names.find((n) => remote.has(n));
          if (repo) return { project: this.opts.repos.projects.get(projectId)?.slug ?? projectId, repo, at: e.ts };
        }
      }
    }
    return null;
  }

  /**
   * `webhook` mode never polls (VM-2195): when a push VibeMachine made brought no delivery, the git server does not
   * reach the master (or its signature is refused) and changes on it are missed — a health item says so; the next
   * delivery, or another mode, resolves it.
   */
  private webhookHealth(row: IntegrationRow, now: number): void {
    const key = webhookHealthKey(row.id);
    const items = this.healthItems();
    const { mode } = eventSettings(row.settings, this.defaultSeconds());
    const missed = mode === 'webhook' ? this.unansweredPush(row, now) : null;
    if (missed) {
      if (items.open(key)) return;
      const refused = this.projectsOf(row).reduce((n, p) => n + (this.rejected.get(p)?.count ?? 0), 0);
      items.raise({
        key,
        title: `Webhooks of integration ${row.name} deliver nothing`,
        context: [
          `VibeMachine pushed to ${missed.repo} (project ${missed.project}) at ${missed.at}, and the git server sent no webhook delivery since.`,
          refused > 0
            ? `${refused} deliver${refused === 1 ? 'y was' : 'ies were'} refused for a bad signature: the hook's secret differs from the master's; Install webhooks again sets it.`
            : 'The git server may not reach the master at its webhook URL.',
          `In Webhooks mode the master does not poll, so pushes, pull requests and CI results on the git server are missed. Install the webhooks again from the project's Repos & Git page (it sends a test delivery and waits for it), or set the integration's events to Automatic so polling takes over.`,
        ].join('\n'),
        urgency: 'normal',
      });
    } else if (items.episode(key)) {
      items.resolve(
        key,
        mode === 'webhook' ? `webhooks of ${row.name} deliver again` : `integration ${row.name} polls now`,
      );
    }
  }

  /**
   * Publishes `repo.pushed` for heads that changed since `beforeAt` (as the push webhook does); returns how many. Own
   * merges and pushes already reported are looked up as far back as the old heads go: polling may have paused for days
   * while webhooks arrived (VM-2290). `isNew` says whether a branch without an old head is a new one.
   */
  private report(
    repo: Repo,
    before: RemoteHeads,
    after: RemoteHeads,
    beforeAt: number,
    isNew: (branch: string) => boolean,
  ): number {
    const now = this.now();
    const from = Math.min(now - OWN_MERGE_WINDOW_MS, beforeAt - HEADS_SLACK_MS);
    const own = ownMergeShas(this.opts.repos, repo, now, from);
    const isRun = runBranchMatcher(this.opts.repos, repo);
    let n = 0;
    for (const branch of new Set([...Object.keys(before), ...Object.keys(after)])) {
      const was = before[branch] ?? null;
      const is = after[branch] ?? null;
      if (was === is || (was === null && !isNew(branch))) continue;
      if (isRun(branch)) continue;
      if (is && own.has(is)) continue;
      // A webhook's or an earlier pass's event already says the branch is there.
      const latest = latestPush(this.opts.repos, repo, branch, now, from);
      if (latest && latest.after === is) continue;
      n++;
      this.opts.events?.publish({
        type: 'repo.pushed',
        actor: 'system',
        project_id: repo.project_id,
        summary:
          is === null
            ? `branch ${branch} of ${repo.name} was deleted on the git server`
            : `${repo.name}: ${branch} ${was === null ? 'created' : 'moved'} on the git server (${is.slice(0, 12)})`,
        data: { repo_id: repo.id, repo: repo.name, branch, before: was, after: is, via: 'poll' },
      });
    }
    return n;
  }

  /** The card's view of an integration (null for providers that cannot be polled). */
  view(row: IntegrationRow): IntegrationEvents | null {
    if (!(POLLED_PROVIDERS as readonly string[]).includes(row.provider)) return null;
    const now = this.now();
    const { mode, intervalS } = eventSettings(row.settings, this.defaultSeconds());
    const active = row.enabled ? this.polledProjects(row, now).active : 'off';
    const st = this.state.get(row.id);
    const iso = (ms: number | null | undefined) => (ms ? new Date(ms).toISOString() : null);
    let lastWebhook: number | null = null;
    let installed: number | null = null;
    let rejected = 0;
    let lastRejected: number | null = null;
    let undelivered = false;
    const cut: string[] = [];
    for (const p of this.projectsOf(row)) {
      for (const r of active === 'poll' ? this.reposOn(row, p) : []) {
        if (mode === 'auto' && this.repoFresh(r.id, now)) continue; // its pushes are delivered
        if (r.provider_access && this.repoState.get(r.id)?.cut)
          cut.push(`${this.opts.repos.projects.get(p)?.slug ?? p}/${r.name}`);
      }
      const at = this.webhooks.get(p);
      if (at !== undefined && (lastWebhook === null || at > lastWebhook)) lastWebhook = at;
      const inst = this.installs.get(p);
      if (inst !== undefined) {
        if (installed === null || inst > installed) installed = inst;
        if ((at === undefined || at < inst) && now - inst >= WEBHOOK_PING_WAIT_MS) undelivered = true;
      }
      const r = this.rejected.get(p);
      if (r) {
        rejected += r.count;
        if (lastRejected === null || r.at > lastRejected) lastRejected = r.at;
      }
    }
    const rate: IntegrationRateLimit | null = st?.rate
      ? {
          limit: st.rate.limit,
          remaining: st.rate.remaining,
          reset_at: iso(st.rate.resetMs),
          observed_at: new Date(st.rate.observedAt).toISOString(),
          low: st.rate.low,
        }
      : null;
    return {
      mode,
      active,
      interval_s: intervalS,
      last_poll_at: iso(st?.lastPollAt),
      next_poll_at: active === 'poll' ? (iso(st?.nextAt) ?? iso(now)) : null,
      last_webhook_at: iso(lastWebhook),
      webhook_installed_at: iso(installed),
      no_delivery_since_install: undelivered,
      webhooks_rejected: rejected,
      last_rejected_at: iso(lastRejected),
      last_error: st?.lastError ?? null,
      branch_lists_cut: cut,
      failures: st?.failures ?? 0,
      rate_limit: rate,
    };
  }
}
