/**
 * The morning digest (task VM-200, owner request 2026-11-30: the inbox is used for everything): once a day one inbox
 * item of type `digest` sums up what happened since the previous digest — built by code from stored state (the event
 * log, tasks, inbox, usage), no provider usage, so it works while limits or the controller are down.
 *
 * - When: at `notifications.digest` (owner timezone) once the quiet hours are over; with no digest time (or one inside
 *   the quiet hours) when they end; neither a digest time nor quiet hours = no digest item. A master that was down at
 *   that minute catches up later the same day. One item per local day (`dedup_key` `digest:<YYYY-MM-DD>`).
 * - What: one global item with a section per project — tasks done, branches merged into their merge branch, merge
 *   conflicts and failures, failed or limited runs, finished milestones, requests from runs the controller handled
 *   (task VM-3159) — then what waits for the owner (open items by
 *   type, blocked tasks), system changes (account limits and invalid logins, nodes offline and back, new health items)
 *   and the provider spend of the period. Nothing happened = no item (open items alone are not news).
 * - Agent decisions (tasks VM-1621, VM-3122): the last section lists every `vibem assume` of the period by project, cards
 *   or not, each with a Change link.
 * - Run requests (task VM-888): per project, the run → controller requests of the last 7 days by cause (missing
 *   right, platform, decision, config, other) next to the 7 days before, so the trend of VM-803 is visible. Shown while
 *   there were any in those 14 days; never news on its own.
 * - Life: low urgency, option `read` (the default); it resolves itself after 24 h, and a new digest resolves the
 *   previous unread one. The push of the digest (route `notifications.routes.digest`) carries the notifications held
 *   during quiet hours and deep-links to this item (`announce`, the push service).
 * - Off: `notifications.digest_inbox: false` — then only the held-notifications push of task 87 remains.
 */
import {
  CONTROLLER_REQUEST_CAUSE_LABELS,
  CONTROLLER_REQUEST_CAUSES,
  type ControllerRequestCause,
  DEFAULT_CONFIG,
  isQuietTime,
  localMinuteOfDay,
  minuteInRange,
  ownerTimeZone,
  parseTimeRange,
  resolveConfig,
  type ActivityEvent,
  type ConfigOverrides,
  type InboxItem,
  type JsonObject,
  type Run,
} from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import type { EventBus } from '../events/index.js';
import { CONFIRM_GATE } from './service.js';

export const DIGEST_OPTION = 'read';
/** A digest resolves itself after this long. */
export const DIGEST_TTL_MS = 24 * 60 * 60_000;
/** The first digest (no previous one) looks back this far. */
export const DIGEST_FIRST_LOOKBACK_MS = 24 * 60 * 60_000;
export const digestKey = (day: string) => `digest:${day}`;
/** The window of the run-request counts (task VM-888): this week and the week before. */
export const REQUEST_WEEK_MS = 7 * 24 * 60 * 60_000;
/** Title prefix of run → controller requests (`ControllerRequests`); older ones have no stored cause. */
export const RUN_REQUEST_TITLE = 'Run request: ';
/** Lines listed per kind before "… and N more". */
const LIST_MAX = 8;
/** Agent decisions listed in one digest: all of a busy day, since this is the only place that shows them (VM-3122). */
const DECISIONS_MAX = 100;

type Repos = Pick<Repositories, 'inbox' | 'tasks' | 'projects' | 'events' | 'usage' | 'config'> &
  Partial<Pick<Repositories, 'owner' | 'controllerEvents'>>;

export interface MorningDigestDeps {
  repos: Repos;
  events?: Pick<EventBus, 'publish'> | undefined;
  now?: () => number;
  /** Announces a new digest (the push service: held notifications + deep link). Never throws. */
  announce?: (item: InboxItem) => unknown;
}

export interface DigestLine {
  text: string;
  url: string | null;
  /** Opens an agent decision with Change picked (task VM-3122); absent once the owner answered it. */
  change?: string;
}

/** One project's part of the digest. */
export interface ProjectFacts {
  slug: string;
  name: string;
  /** Its page, when it is not the project's: the global controller's requests. */
  url?: string;
  done: DigestLine[];
  merged: DigestLine[];
  conflicts: DigestLine[];
  failed_runs: DigestLine[];
  milestones: DigestLine[];
  /** Requests from runs its controller handled (task VM-3159); the chat shows them folded. */
  handled?: DigestLine[];
  /**
   * Agent decisions of the period (`vibem assume`, task VM-1621): most have no inbox card, this is where they show, in
   * one section for all projects (task VM-3122).
   */
  assumptions?: DigestLine[];
}

/** Lines of a project's section (its agent decisions have their own section). */
const projectLines = (p: ProjectFacts) =>
  p.done.length +
  p.merged.length +
  p.conflicts.length +
  p.failed_runs.length +
  p.milestones.length +
  (p.handled?.length ?? 0);

/** A cause, or `unknown` for requests filed before causes were stored (task VM-888). */
export type RequestCauseKey = ControllerRequestCause | 'unknown';

/** One project's run requests (task VM-888): the last 7 days by cause, and the total of the 7 days before. */
export interface RequestCounts {
  slug: string;
  name: string;
  week: Partial<Record<RequestCauseKey, number>>;
  previous: number;
}

/** Everything the digest says, collected for a period (pure data; `renderMorningDigest` turns it into text). */
export interface DigestFacts {
  since: string;
  until: string;
  projects: ProjectFacts[];
  /** Open items waiting for the owner, by type (`question` → 3). */
  waiting: Record<string, number>;
  waiting_items: DigestLine[];
  blocked_tasks: DigestLine[];
  accounts: DigestLine[];
  nodes: DigestLine[];
  health: DigestLine[];
  /** New inbox items for the owner in the period (any type but digests, updates and health). */
  new_items: number;
  spend: { cost_usd: number; unpriced: boolean; by_model: { model: string; cost_usd: number }[] };
  /** Run requests per project (task VM-888); projects with none in 14 days are left out. Absent = none. */
  requests?: RequestCounts[];
}

/** Item types that wait for the owner (agent decisions confirm themselves; updates and digests are information). */
const WAITING_TYPES = new Set([
  'question',
  'decision',
  'approval',
  'blocked',
  'owner_task',
  'proposal',
  'limit',
  'node',
]);
const WAITING_LABEL: Record<string, [string, string]> = {
  question: ['question', 'questions'],
  decision: ['decision', 'decisions'],
  approval: ['approval', 'approvals'],
  blocked: ['blocked item', 'blocked items'],
  owner_task: ['owner check', 'owner checks'],
  proposal: ['proposal', 'proposals'],
  limit: ['limit', 'limits'],
  node: ['node item', 'node items'],
};

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const clip = (s: string, n = 100) => {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
};
/** Markdown link text without brackets that would end it early. */
const linkText = (s: string) => clip(s).replace(/[[\]]/g, '');
const md = (l: DigestLine) => (l.url ? `[${linkText(l.text)}](${l.url})` : clip(l.text));

function list(lines: readonly DigestLine[]): string[] {
  const out = lines.slice(0, LIST_MAX).map((l) => `- ${md(l)}`);
  if (lines.length > LIST_MAX) out.push(`- … and ${lines.length - LIST_MAX} more`);
  return out;
}

/** The digest's last section: every project's agent decisions, each with Change (task VM-3122). */
function decisionLines(projects: readonly ProjectFacts[]): string[] {
  const out: string[] = [];
  let left = DECISIONS_MAX;
  for (const p of projects) {
    const all = p.assumptions ?? [];
    if (!all.length) continue;
    const shown = all.slice(0, left);
    left -= shown.length;
    out.push(
      '',
      `**${linkText(p.name)}** (${all.length})`,
      ...shown.map((l) => `- ${md(l)}${l.change ? ` · [Change](${l.change})` : ''}`),
    );
    if (all.length > shown.length) {
      const archive = `/inbox?status=archive&type=assumption&project=${encodeURIComponent(p.slug)}`;
      out.push(`- [${all.length - shown.length} more in the Archive](${archive})`);
    }
  }
  return out.length ? ['', '### Agent decisions (confirmed unless you change them)', ...out] : [];
}

const usd = (n: number) => `$${n < 10 ? n.toFixed(2) : n.toFixed(0)}`;

/** Whether anything happened in the period (open items alone are not news). */
export function digestHasNews(f: DigestFacts): boolean {
  return (
    f.projects.some((p) => projectLines(p) > 0 || !!p.assumptions?.length) ||
    f.accounts.length > 0 ||
    f.nodes.length > 0 ||
    f.health.length > 0 ||
    f.new_items > 0 ||
    f.spend.cost_usd > 0
  );
}

/** Title and markdown body of the digest (pure), null when nothing happened. */
export function renderMorningDigest(
  f: DigestFacts,
  sinceLabel: string,
): { title: string; context: string; summary: string } | null {
  if (!digestHasNews(f)) return null;
  const sum = (k: keyof Omit<ProjectFacts, 'slug' | 'name' | 'url'>) =>
    f.projects.reduce((n, p) => n + (p[k]?.length ?? 0), 0);
  const waitingTotal = Object.values(f.waiting).reduce((a, b) => a + b, 0);
  const head = [
    sum('done') ? plural(sum('done'), 'task') + ' done' : null,
    sum('merged') ? plural(sum('merged'), 'merge') : null,
    sum('conflicts') ? plural(sum('conflicts'), 'merge problem') : null,
    sum('failed_runs') ? plural(sum('failed_runs'), 'run') + ' failed' : null,
    sum('milestones') ? plural(sum('milestones'), 'milestone') + ' done' : null,
    sum('handled') ? plural(sum('handled'), 'run request') + ' handled' : null,
    sum('assumptions') ? plural(sum('assumptions'), 'agent decision') : null,
    f.nodes.length || f.accounts.length ? plural(f.nodes.length + f.accounts.length, 'system change') : null,
    waitingTotal + f.blocked_tasks.length ? `${waitingTotal + f.blocked_tasks.length} waiting for you` : null,
  ].filter(Boolean);
  const title = `Morning digest: ${head.length ? head.join(' · ') : 'quiet night'}`.slice(0, 200);
  // Flat markdown (the UI renders headings, paragraphs and flat lists): a heading per part, a bold label per kind.
  const lines: string[] = [`What happened since ${sinceLabel}. Built from the event log; nothing to answer.`];
  const group = (label: string, items: readonly DigestLine[]) => {
    if (items.length) lines.push('', `**${label}** (${items.length})`, ...list(items));
  };

  if (waitingTotal || f.blocked_tasks.length) {
    lines.push('', '### Waiting for you');
    if (waitingTotal) {
      const kinds = Object.entries(f.waiting)
        .sort((a, b) => b[1] - a[1])
        .map(([t, n]) => {
          const [one, many] = WAITING_LABEL[t] ?? [t, `${t}s`];
          return plural(n, one, many);
        });
      lines.push(
        '',
        `${plural(waitingTotal, 'open item')}: ${kinds.join(', ')} · [Inbox](/inbox)`,
        ...list(f.waiting_items),
      );
    }
    group('Blocked tasks', f.blocked_tasks);
  }

  for (const p of f.projects) {
    if (projectLines(p) === 0) continue;
    lines.push('', `### [${linkText(p.name)}](${p.url ?? `/projects/${encodeURIComponent(p.slug)}`})`);
    group('Tasks done', p.done);
    group('Merged', p.merged);
    group('Merge conflicts and failures', p.conflicts);
    group('Failed or limited runs', p.failed_runs);
    group('Milestones done', p.milestones);
    group('Requests from runs handled', p.handled ?? []);
  }

  if (f.accounts.length || f.nodes.length || f.health.length) {
    lines.push('', '### System');
    group('Accounts', f.accounts);
    group('Nodes', f.nodes);
    group('New health items', f.health);
  }

  if (f.requests?.length) {
    lines.push('', '### Run requests by cause (last 7 days)', '');
    for (const r of f.requests) {
      const total = Object.values(r.week).reduce((a, b) => a + (b ?? 0), 0);
      // Each cause links to the project's inbox filtered by it; requests from before causes were stored are counted.
      const causes = [...CONTROLLER_REQUEST_CAUSES, 'unknown' as const]
        .filter((c) => r.week[c])
        .map((c) =>
          c === 'unknown'
            ? `no cause ${r.week[c]}`
            : `[${CONTROLLER_REQUEST_CAUSE_LABELS[c]} ${r.week[c]}](/inbox?project=${encodeURIComponent(r.slug)}&cause=${c})`,
        );
      lines.push(
        `- ${linkText(r.name)}: ${total}${causes.length ? ` (${causes.join(', ')})` : ''} · the week before: ${r.previous}`,
      );
    }
  }

  if (f.spend.cost_usd > 0 || f.spend.unpriced) {
    const models = f.spend.by_model
      .filter((m) => m.cost_usd > 0)
      .slice(0, 4)
      .map((m) => `${m.model} ${usd(m.cost_usd)}`);
    lines.push(
      '',
      '### Spend',
      '',
      `${usd(f.spend.cost_usd)}${models.length ? ` (${models.join(', ')})` : ''}${
        f.spend.unpriced ? ' — some usage has no known price' : ''
      } · [Usage](/usage)`,
    );
  }
  lines.push(...decisionLines(f.projects));
  const summary = head.length ? head.join(', ') : 'quiet night';
  return { title, context: lines.join('\n').slice(0, 65_536), summary };
}

/** `2026-12-03` in the owner's timezone. */
export function localDay(ts: number, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(
    new Date(ts),
  );
}

/** `Wed 22:30` in the owner's timezone. */
function shortTime(ts: number, timeZone: string): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone,
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(new Date(ts));
}

/**
 * The minute of the day the digest is due (owner timezone), or null for none: the digest time unless it lies inside
 * the quiet hours, else the end of the quiet hours.
 */
export function digestMinute(digest: string | null, quietHours: string | null): number | null {
  const quiet = (() => {
    try {
      return quietHours ? parseTimeRange(quietHours) : null;
    } catch {
      return null; // an invalid range never silences anything
    }
  })();
  if (digest !== null) {
    const [h, m] = digest.split(':').map(Number) as [number, number];
    const at = h * 60 + m;
    if (!quiet || !minuteInRange(at, quiet)) return at;
  }
  return quiet && quiet.start !== quiet.end ? quiet.end : null;
}

export class MorningDigest {
  constructor(private readonly deps: MorningDigestDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private get repos(): Repos {
    return this.deps.repos;
  }

  private settings() {
    try {
      const global = this.repos.config.get()?.data as ConfigOverrides | undefined;
      return resolveConfig(global ? { global } : {}).config;
    } catch {
      return DEFAULT_CONFIG;
    }
  }

  /** Digest items, newest first. */
  private digests(status?: 'open'): InboxItem[] {
    return this.repos.inbox
      .list({ type: 'digest', ...(status ? { status } : {}) })
      .sort((a, b) => b.created_at.localeCompare(a.created_at));
  }

  /** What the digest of `[since, until)` says. */
  collect(since: string, until: string, timeZone = 'UTC'): DigestFacts {
    const { repos } = this;
    const projects = repos.projects.list();
    const byId = new Map(projects.map((p) => [p.id, p]));
    const facts = new Map<string, ProjectFacts>();
    const of = (projectId: string | null | undefined): ProjectFacts | null => {
      const p = projectId ? byId.get(projectId) : undefined;
      if (!p) return null;
      let f = facts.get(p.id);
      if (!f) {
        f = {
          slug: p.slug,
          name: p.name,
          done: [],
          merged: [],
          conflicts: [],
          failed_runs: [],
          milestones: [],
          assumptions: [],
        };
        facts.set(p.id, f);
      }
      return f;
    };
    const slugOf = (projectId: string | null | undefined) => (projectId ? byId.get(projectId)?.slug : undefined);
    const board = (slug: string, key: string) =>
      `/projects/${encodeURIComponent(slug)}/board?task=${encodeURIComponent(key)}`;
    const inPeriod = (ts: string | null | undefined) => ts != null && ts >= since && ts < until;

    const blocked: DigestLine[] = [];
    for (const p of projects) {
      for (const t of repos.tasks.list(p.id)) {
        if (t.status === 'done' && inPeriod(t.done_at) && t.type !== 'merge') {
          of(p.id)!.done.push({ text: `${t.key} ${t.title}`, url: board(p.slug, t.key) });
        }
        if (t.status === 'blocked') blocked.push({ text: `${t.key} ${t.title}`, url: board(p.slug, t.key) });
      }
    }

    const events = (types: string[]): ActivityEvent[] =>
      repos.events.list({ types, since, until, order: 'asc', limit: 5000 });
    for (const e of events(['run.merged', 'run.merge_conflict', 'run.merge_failed'])) {
      const f = of(e.project_id);
      if (!f) continue;
      const status = (e.data as { result?: { status?: string } }).result?.status;
      if (e.type === 'run.merged') {
        // Up-to-date branches and deleted merged branches are housekeeping, not merges.
        if (status === 'merged' || status === 'fast_forward') f.merged.push({ text: e.summary, url: null });
      } else {
        const run = e.run_id && f ? `/projects/${encodeURIComponent(f.slug)}/runs/${e.run_id}` : null;
        f.conflicts.push({ text: e.summary, url: run });
      }
    }
    for (const e of events(['run.ended'])) {
      const run = (e.data as { run?: Run }).run;
      if (!run || run.mode === 'chat' || (run.status !== 'failed' && run.status !== 'limited')) continue;
      const f = of(run.project_id ?? e.project_id);
      if (!f) continue;
      const why = run.reason ? `: ${run.reason}` : '';
      f.failed_runs.push({
        text: `${run.mode} run ${run.id.slice(-6)} ${run.status}${why}`,
        url: `/projects/${encodeURIComponent(f.slug)}/runs/${run.id}`,
      });
    }
    for (const e of events(['milestone.done'])) {
      const f = of(e.project_id);
      if (f) f.milestones.push({ text: e.summary, url: `/projects/${encodeURIComponent(f.slug)}/milestones` });
    }

    for (const e of repos.controllerEvents?.listSettled(since, until, ['done', 'declined']) ?? []) {
      // The global controller's project is internal: not in the list, its chat is a page of its own.
      const own = byId.get(e.project_id) ?? repos.projects.get(e.project_id);
      if (!own) continue;
      byId.set(own.id, own);
      const f = of(own.id)!;
      const url = own.internal ? '/controller' : `/projects/${encodeURIComponent(own.slug)}/controller`;
      if (own.internal) f.url = url;
      const outcome = e.note ? `: ${e.note}` : '';
      (f.handled ??= []).push({ text: `${e.title}${e.state === 'declined' ? ' (declined)' : ''}${outcome}`, url });
    }

    const accounts: DigestLine[] = [];
    for (const e of events(['account.state'])) {
      const d = e.data as {
        account?: { name?: string; node_states?: Record<string, { state?: string }> };
        node_id?: string;
      };
      const state = d.node_id ? d.account?.node_states?.[d.node_id]?.state : undefined;
      if (state !== 'limited' && state !== 'exhausted' && state !== 'invalid') continue;
      accounts.push({ text: e.summary || `account ${d.account?.name ?? ''} ${state}`, url: '/accounts' });
    }
    const nodes: DigestLine[] = [];
    for (const e of events(['node.status'])) {
      const d = e.data as { node_id?: string; name?: string; status?: string };
      const back = d.status === 'ready' && / is back$/.test(e.summary);
      if (d.status !== 'unreachable' && !back) continue;
      nodes.push({
        text: `${d.name ?? 'node'} ${back ? 'is back' : 'went offline'} (${shortTime(Date.parse(e.ts), timeZone)})`,
        url: d.node_id ? `/nodes/${d.node_id}` : '/nodes',
      });
    }

    const waiting: Record<string, number> = {};
    const waitingItems: DigestLine[] = [];
    const groups = new Map<string, { line: DigestLine; count: number; first: string }>();
    let newItems = 0;
    const health: DigestLine[] = [];
    for (const item of repos.inbox.list({})) {
      // Digests and weekly reports (task VM-1778) are summaries themselves, not news.
      if (item.type === 'digest' || item.type === 'report') continue;
      // The controller is on it (VM-3159): not the owner's until it is handed back.
      if (item.handled_by && item.type !== 'health') continue;
      const slug = slugOf(item.project_id);
      const line = { text: `${slug ? `${slug} · ` : ''}${item.title}`, url: `/inbox?item=${item.id}` };
      if (inPeriod(item.created_at)) {
        if (item.type === 'health') health.push(line);
        // Agent decisions have their own lines per project (task VM-1621); most never were an inbox card.
        else if (item.type === 'assumption')
          of(item.project_id)?.assumptions?.push({
            text: item.title,
            url: line.url,
            ...(item.status === 'open' || item.status === 'expired' ? { change: `${line.url}&answer=change` } : {}),
          });
        else if (item.type !== 'update') newItems++;
      }
      if (item.status === 'open' && WAITING_TYPES.has(item.type)) {
        // Counted per question (task VM-927): every item holds one; a question group is one line with its count.
        waiting[item.type] = (waiting[item.type] ?? 0) + 1;
        const key = item.group_key ? `${item.project_id ?? ''}\u0000${item.group_key}` : null;
        const seen = key ? groups.get(key) : undefined;
        if (seen) {
          seen.count++;
          // Confirmations of one kind (VM-3125) have no name of their own: the newest one's title stands for them.
          seen.line.text =
            item.gate === CONFIRM_GATE
              ? `${seen.first} and ${seen.count - 1} more like it`
              : `${slug ? `${slug} · ` : ''}${item.group_key}: ${plural(seen.count, 'question')}`;
          seen.line.url = `/inbox?group=${encodeURIComponent(item.group_key ?? '')}`;
        } else {
          const entry = { line: { ...line }, count: 1, first: line.text };
          if (key) groups.set(key, entry);
          waitingItems.push(entry.line);
        }
      }
    }

    // Run requests by cause (task VM-888): the 7 days before `until` and the 7 days before those.
    const untilMs = Date.parse(until);
    const weekStart = new Date(untilMs - REQUEST_WEEK_MS).toISOString();
    const prevStart = new Date(untilMs - 2 * REQUEST_WEEK_MS).toISOString();
    const requests = new Map<string, RequestCounts>();
    for (const item of repos.inbox.list({ type: 'question' })) {
      if (item.created_at < prevStart || item.created_at >= until) continue;
      if (!item.cause && !item.title.startsWith(RUN_REQUEST_TITLE)) continue;
      const p = item.project_id ? byId.get(item.project_id) : undefined;
      if (!p) continue;
      let r = requests.get(p.id);
      if (!r) requests.set(p.id, (r = { slug: p.slug, name: p.name, week: {}, previous: 0 }));
      if (item.created_at < weekStart) r.previous++;
      else {
        const key: RequestCauseKey = item.cause ?? 'unknown';
        r.week[key] = (r.week[key] ?? 0) + 1;
      }
    }

    const byModel = new Map<string, number>();
    let cost = 0;
    let unpriced = false;
    for (const row of repos.usage.series({ since, until, by: 'day' })) {
      cost += row.cost_usd;
      if (row.unpriced > 0) unpriced = true;
      byModel.set(row.model, (byModel.get(row.model) ?? 0) + row.cost_usd);
    }

    return {
      since,
      until,
      projects: [...facts.values()].sort((a, b) => a.name.localeCompare(b.name)),
      waiting,
      waiting_items: waitingItems,
      blocked_tasks: blocked,
      accounts,
      nodes,
      health,
      new_items: newItems,
      spend: {
        cost_usd: Math.round(cost * 100) / 100,
        unpriced,
        by_model: [...byModel]
          .map(([model, cost_usd]) => ({ model, cost_usd }))
          .sort((a, b) => b.cost_usd - a.cost_usd),
      },
      requests: [...requests.values()].sort((a, b) => a.name.localeCompare(b.name)),
    };
  }

  /**
   * Every minute: creates today's digest once it is due (see the module comment) and resolves digests older than
   * 24 h. Returns the new item, or null. Never throws.
   */
  tick(): InboxItem | null {
    try {
      this.expire();
      return this.maybeCreate();
    } catch {
      return null;
    }
  }

  /** Days already handled (an empty period creates nothing, and must not be re-checked all day). */
  private handled = new Set<string>();

  private maybeCreate(): InboxItem | null {
    const c = this.settings();
    if (!c.notifications.digest_inbox) return null;
    const now = this.now();
    const tz = ownerTimeZone(c.schedule.timezone);
    try {
      if (isQuietTime(now, c.schedule.quiet_hours, tz)) return null;
    } catch {
      // an invalid range never silences anything
    }
    const at = digestMinute(c.notifications.digest, c.schedule.quiet_hours);
    if (at === null || localMinuteOfDay(now, tz) < at) return null;
    const day = localDay(now, tz);
    if (this.handled.has(day)) return null;
    // No digest on the day of setup (VM-1854): a new owner's first inbox is not about a night that had nothing yet.
    const setupAt = this.repos.owner?.firstRun()?.setup_at;
    if (setupAt && localDay(Date.parse(setupAt), tz) === day) {
      this.handled.add(day);
      return null;
    }
    const previous = this.digests();
    if (previous.some((d) => d.dedup_key === digestKey(day))) {
      this.handled.add(day);
      return null;
    }
    return this.create(day, previous[0]);
  }

  /** Builds and stores the digest of the period since `previous` (or the last 24 h); null when nothing happened. */
  create(day: string, previous?: InboxItem): InboxItem | null {
    const c = this.settings();
    const tz = ownerTimeZone(c.schedule.timezone);
    const now = this.now();
    const sinceMs = previous ? Date.parse(previous.created_at) : now - DIGEST_FIRST_LOOKBACK_MS;
    const since = new Date(sinceMs).toISOString();
    const until = new Date(now).toISOString();
    const facts = this.collect(since, until, tz);
    const text = renderMorningDigest(
      facts,
      `${previous ? 'the previous digest' : 'yesterday'}, ${shortTime(sinceMs, tz)}`,
    );
    this.handled.add(day);
    if (!text) return null;
    // A new digest replaces the previous unread one.
    for (const old of this.digests('open')) this.resolve(old, 'A newer digest replaced it.');
    const item = this.repos.inbox.create({
      project_id: null,
      type: 'digest',
      title: text.title,
      context: text.context,
      options: [{ key: DIGEST_OPTION, label: 'Read' }],
      default_option: DIGEST_OPTION,
      urgency: 'low',
      dedup_key: digestKey(day),
      auto_resolve_at: new Date(now + DIGEST_TTL_MS).toISOString(),
      created_by: 'system',
    });
    this.deps.events?.publish({ type: 'inbox.created', actor: 'system', summary: item.title, data: item as never });
    try {
      this.deps.announce?.(item);
    } catch {
      // the item stands without its push
    }
    return item;
  }

  /** Open digests older than 24 h resolve themselves (the inbox's auto-resolve does the same at `auto_resolve_at`). */
  private expire(): void {
    const cutoff = this.now() - DIGEST_TTL_MS;
    for (const d of this.digests('open')) {
      if (Date.parse(d.created_at) <= cutoff) this.resolve(d, 'Resolved by itself after 24 hours.');
    }
  }

  private resolve(item: InboxItem, note: string): void {
    const at = new Date(this.now()).toISOString();
    const updated =
      this.repos.inbox.update(item.id, {
        status: 'resolved',
        answer: { option: DIGEST_OPTION, text: null, by: 'auto', at },
        thread: [...item.thread, { by: 'auto', text: note, at }],
      }) ?? item;
    this.deps.events?.publish({
      type: 'inbox.resolved',
      actor: 'system',
      summary: `${item.title} (${note.toLowerCase().replace(/\.$/, '')})`.slice(0, 500),
      data: updated as unknown as JsonObject,
    });
  }
}
