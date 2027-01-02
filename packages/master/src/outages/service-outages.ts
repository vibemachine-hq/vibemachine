/**
 * Outages of the outside services a run cannot start or finish without (task VM-3123): git servers of any provider,
 * container registries, package sources. While one does not answer, no run that needs it starts, its projects' ready
 * tasks say why, and a run that was being set up ends `stopped` — no task attempt, no run without progress, no setup
 * hold. One health item per service; it resolves itself on recovery and the scheduler goes on.
 *
 * - **Git servers** are probed by the master (every clone and push goes through its proxy): each server that repos of
 *   active projects live on, every {@link PROBE_EVERY_MS}. The first failure holds starts (`suspect`), an immediate
 *   second one makes it an outage; one good probe ends it. Projects on other servers are not touched.
 * - **Registries and package sources** are looked at only when a run's setup error names one: a project whose image is
 *   already on its node needs no registry, and a master without internet must not hold everything. Only hosts this
 *   master knows are ever contacted, never an address taken from an error text. Held are the projects that ran into it.
 *
 * An outage survives a restart through its last event (`service.outage` / `service.recovered`).
 */
import {
  DEFAULT_EGRESS_ALLOW,
  integrationHealthKey,
  type EventEnvelope,
  type JsonObject,
  type Project,
  type Repo,
} from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import type { IntegrationRow } from '../db/repositories/integrations.js';
import type { EventBus } from '../events/index.js';
import { HealthItems } from '../inbox/health.js';
import { CLONE_FROM_URL_INSTEAD, cloneHostFix } from '../git/clone-host.js';
import { remoteOrigin } from '../projects/repos.js';
import { looksLikeOutage } from '../runs/setup-retry.js';
import type { ServiceProbe } from './probe.js';

export const SERVICE_OUTAGE_EVENT = 'service.outage';
export const SERVICE_RECOVERED_EVENT = 'service.recovered';
/** Whether a bus event says a service answers again (it has no type of its own there: it travels as `activity`). */
export const isServiceRecovered = (event: EventEnvelope): boolean =>
  event.type === 'activity' && (event.data as { type?: unknown } | null)?.type === SERVICE_RECOVERED_EVENT;
/** Health item key: `service-outage:<integration id>`, or the origin of a server without an integration. */
export const SERVICE_OUTAGE_KEY = 'service-outage:';

/** How often a git server that answers is probed, and one that does not. */
export const PROBE_EVERY_MS = 60_000;
export const PROBE_DOWN_EVERY_MS = 30_000;
const TICK_MS = 10_000;

export type ServiceKind = 'git' | 'registry' | 'packages';

interface ServiceState {
  /** `scheme://host:port`: what is up or down. */
  origin: string;
  kind: ServiceKind;
  /** What the probe asks. */
  url: string;
  status: 'up' | 'suspect' | 'down';
  since: string;
  error: string | null;
  checkedAt: number;
  /** Projects whose runs ran into it as a registry or package source; a git server's own follow from the repos. */
  projects: Set<string>;
}

export interface ServiceOutagesDeps {
  repos: Pick<Repositories, 'projects' | 'repos' | 'integrations' | 'inbox' | 'events' | 'tasks'>;
  events: EventBus;
  probe: ServiceProbe;
  /** Origin of the built-in git server's clone URLs: this master itself, never probed. */
  ownOrigin?: string | null;
  now?: () => number;
  log?: (msg: string, data?: Record<string, unknown>) => void;
}

/** What a run's setup failure means: the service is down, it is being looked at, or it is no outage. */
export type SetupFailureVerdict = { state: 'down' | 'checking'; message: string } | null;

const PROVIDER_LABEL: Readonly<Record<string, string>> = {
  gitea: 'Gitea',
  forgejo: 'Forgejo',
  github: 'GitHub',
  gitlab: 'GitLab',
  bitbucket: 'Bitbucket',
  harbor: 'Harbor',
  ghcr: 'GitHub Container Registry',
  dockerhub: 'Docker Hub',
  oci: 'Container registry',
};
const KIND_LABEL: Record<ServiceKind, string> = {
  git: 'Git server',
  registry: 'Container registry',
  packages: 'Package source',
};
/** Where a provider's rows without a URL live. */
const DEFAULT_URL: Readonly<Record<string, string>> = {
  github: 'https://github.com',
  gitlab: 'https://gitlab.com',
  bitbucket: 'https://bitbucket.org',
  ghcr: 'https://ghcr.io',
  dockerhub: 'https://registry-1.docker.io',
};

const REGISTRY_HOSTS = [
  'registry-1.docker.io',
  'ghcr.io',
  'quay.io',
  'registry.gitlab.com',
  'mcr.microsoft.com',
  'gcr.io',
  'public.ecr.aws',
  'registry.k8s.io',
];
/** Names of Docker Hub in pull errors and image references. */
const HOST_ALIAS: Readonly<Record<string, string>> = {
  'docker.io': 'registry-1.docker.io',
  'index.docker.io': 'registry-1.docker.io',
  'auth.docker.io': 'registry-1.docker.io',
};
const PACKAGE_HOSTS = [
  ...DEFAULT_EGRESS_ALLOW,
  'security.debian.org',
  'archive.ubuntu.com',
  'dl-cdn.alpinelinux.org',
  'proxy.golang.org',
  'crates.io',
  'static.crates.io',
  'index.crates.io',
  'rubygems.org',
  'repo.maven.apache.org',
];

/** A setup error about getting the project's repos. */
const GIT_FAILURE = /\bclon(?:e|ing)\b|\bgit\b|\bfetch\b|could not read (?:username|password)|remote end hung up/i;
/** The end of the reason on a waiting task; tells ours from a run profile's (VM-1911). */
const WAITS = 'runs wait until it is back';

/** Projects whose runs can start at all. */
const RUNS_START: ReadonlySet<string> = new Set(['active', 'paused']);

const hostOf = (origin: string) => new URL(origin).hostname.toLowerCase();
/** `host`, with the port when it is not the scheme's own. */
function shownHost(origin: string): string {
  const u = new URL(origin);
  const own = { 'https:': '443', 'http:': '80', 'ssh:': '22' }[u.protocol];
  return u.port && u.port !== own ? `${u.hostname}:${u.port}` : u.hostname;
}
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const names = (text: string, host: string) =>
  new RegExp(`(?:^|[^\\w.-])${escapeRe(host)}(?![\\w-]|\\.\\w)`, 'i').test(text);

export class ServiceOutages {
  private readonly states = new Map<string, ServiceState>();
  private readonly checking = new Map<string, Promise<void>>();
  private readonly health: HealthItems;
  private timer: NodeJS.Timeout | undefined;
  private closed = false;

  constructor(private readonly deps: ServiceOutagesDeps) {
    this.health = new HealthItems({ repos: deps.repos, events: deps.events, now: () => this.now() });
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  /** Takes up the outages of before a restart and probes from now on. */
  start(tickMs = TICK_MS): void {
    this.restore();
    this.sync();
    const tick = () => void this.tick().catch((err: unknown) => this.failed(err));
    this.timer = setInterval(tick, tickMs);
    this.timer.unref();
    tick();
  }

  private failed(err: unknown): void {
    if (this.closed) return;
    this.deps.log?.('checking outside services failed', { error: err instanceof Error ? err.message : String(err) });
  }

  stop(): void {
    this.closed = true;
    clearInterval(this.timer);
  }

  /** The newest event of each service says whether it was down; the next probe decides whether it still is. */
  restore(): void {
    const seen = new Set<string>();
    const past = this.deps.repos.events.list({ types: [SERVICE_OUTAGE_EVENT, SERVICE_RECOVERED_EVENT], limit: 500 });
    for (const e of past) {
      const d = e.data as Partial<Record<'origin' | 'kind' | 'url' | 'since' | 'error', string>> & {
        project_ids?: string[];
      };
      if (!d?.origin || seen.has(d.origin)) continue;
      seen.add(d.origin);
      if (e.type !== SERVICE_OUTAGE_EVENT || !d.url || this.states.has(d.origin)) continue;
      this.states.set(d.origin, {
        origin: d.origin,
        kind: (d.kind as ServiceKind | undefined) ?? 'git',
        url: d.url,
        status: 'down',
        since: d.since ?? e.ts,
        error: d.error ?? null,
        checkedAt: 0,
        projects: new Set(d.project_ids ?? []),
      });
    }
  }

  /** Why no run of the project may start now (null = nothing holds it). */
  hold(project: Pick<Project, 'id'>): string | null {
    const bad = this.badFor(project.id);
    return bad.length ? this.message(bad) : null;
  }

  /** {@link hold}, telling an outage from a first failed probe that is being checked again. */
  verdict(project: Pick<Project, 'id'>): SetupFailureVerdict {
    const bad = this.badFor(project.id);
    if (!bad.length) return null;
    return { state: bad.some((s) => s.status === 'down') ? 'down' : 'checking', message: this.message(bad) };
  }

  /**
   * `<service> does not answer` when the git server of a repo is down, asked now unless that is known; null = it answers
   * or is not watched (the built-in server, a project whose runs cannot start). A run merge waits for it (VM-3135).
   */
  async gitDown(repo: Pick<Repo, 'project_id' | 'remote'>): Promise<string | null> {
    const origin = remoteOrigin(repo.remote);
    if (!origin || origin === this.deps.ownOrigin) return null;
    if (!RUNS_START.has(this.deps.repos.projects.get(repo.project_id)?.status ?? '')) return null;
    const s = this.state(origin, 'git', origin.startsWith('ssh:') ? origin : refsUrl(repo.remote));
    if (s.status !== 'down') await this.check(s);
    // Still `suspect` = the master shut down while it asked: the next process asks again.
    return s.status === 'up' ? null : `${this.nameOf(s)} does not answer`;
  }

  /**
   * A run failed before its agent started: whether a service it needs is the cause. An error that points at a service
   * thought to be up has it probed now (`checking`): the caller tries the run again instead of blaming the project.
   */
  setupFailure(project: Pick<Project, 'id'>, reason: string): SetupFailureVerdict {
    const touched: ServiceState[] = [];
    if (GIT_FAILURE.test(reason)) {
      for (const [origin, url] of this.gitServers([project.id])) touched.push(this.state(origin, 'git', url));
    }
    for (const s of this.knownHosts(reason)) {
      // A git host's trouble is the git server's; the same host is not judged twice.
      if (touched.some((t) => hostOf(t.origin) === hostOf(s.origin))) continue;
      const state = this.state(s.origin, s.kind, s.url);
      touched.push(state);
      if (state.projects.has(project.id) || (state.status !== 'down' && !looksLikeOutage(reason))) continue;
      state.projects.add(project.id);
      if (state.status === 'down') this.announce(state);
    }
    if (!touched.length) return null;
    const down = touched.filter((s) => s.status === 'down');
    if (down.length) {
      this.sync();
      return { state: 'down', message: this.message(down) };
    }
    if (!looksLikeOutage(reason)) return null;
    for (const s of touched) {
      if (s.status === 'up') this.set(s, 'suspect', 'a run could not reach it');
      void this.check(s).catch((err: unknown) => this.failed(err));
    }
    return { state: 'checking', message: this.message(touched) };
  }

  /** Whether an outage card stands for this integration's server (its own "is failing" card is not raised then). */
  covers(row: Pick<IntegrationRow, 'id' | 'provider' | 'url'>): boolean {
    return [...this.states.values()].some((s) => s.status === 'down' && this.integrationOf(s)?.id === row.id);
  }

  /** Probes what is due; the card, the tasks and the event log follow. */
  async tick(): Promise<void> {
    const servers = this.gitServers();
    for (const [origin, url] of servers) this.state(origin, 'git', url);
    for (const s of [...this.states.values()]) {
      // Being asked now, for a merge of a paused project perhaps (VM-3135): the answer decides.
      if (this.checking.has(s.origin)) continue;
      // Nothing active lives there any more: no reason to ask, and nothing waits for it.
      if (s.kind === 'git' && s.status === 'up' ? !servers.has(s.origin) : !this.affected(s).length) this.forget(s);
    }
    const now = this.now();
    await Promise.all(
      [...this.states.values()]
        .filter((s) => now - s.checkedAt >= (s.status === 'up' ? PROBE_EVERY_MS : PROBE_DOWN_EVERY_MS))
        .map((s) => this.check(s)),
    );
    // Tasks that became ready and projects that moved here during the outage.
    if (!this.closed && [...this.states.values()].some((s) => s.status === 'down')) this.sync();
  }

  private check(s: ServiceState): Promise<void> {
    const running = this.checking.get(s.origin);
    if (running) return running;
    const p = this.probe(s).finally(() => this.checking.delete(s.origin));
    this.checking.set(s.origin, p);
    return p;
  }

  private async probe(s: ServiceState): Promise<void> {
    const ask = async () => {
      const { error } = await this.deps.probe(s.url).catch((err: unknown) => ({ error: String(err) }));
      s.checkedAt = this.now();
      // Closed, or dropped while the probe was out.
      if (this.closed || this.states.get(s.origin) !== s) return null;
      return { error };
    };
    let r = await ask();
    if (!r) return;
    if (r.error && s.status !== 'down') {
      this.set(s, 'suspect', r.error);
      r = await ask();
      if (!r) return;
    }
    if (!r.error) return this.recovered(s);
    const first = s.status !== 'down';
    this.set(s, 'down', r.error);
    if (first) this.announce(s);
    this.sync();
  }

  private set(s: ServiceState, status: ServiceState['status'], error: string | null): void {
    if (s.status === 'up' && status !== 'up') s.since = new Date(this.now()).toISOString();
    s.status = status;
    s.error = error;
  }

  private recovered(s: ServiceState): void {
    const was = s.status;
    this.set(s, 'up', null);
    if (was === 'down') this.publishRecovered(s, 'answers again');
    s.projects.clear();
    if (s.kind !== 'git') this.states.delete(s.origin);
    if (was === 'down') this.sync();
  }

  private forget(s: ServiceState): void {
    this.states.delete(s.origin);
    if (s.status !== 'down') return;
    this.publishRecovered(s, 'is not needed by any project any more');
    this.sync();
  }

  private state(origin: string, kind: ServiceKind, url: string): ServiceState {
    let s = this.states.get(origin);
    if (!s) {
      const since = new Date(this.now()).toISOString();
      s = { origin, kind, url, status: 'up', since, error: null, checkedAt: 0, projects: new Set() };
      this.states.set(origin, s);
    } else if (kind === 'git' && s.kind !== 'git') {
      // One server for both (a git host with a registry): watched as the git server.
      s.kind = kind;
      s.url = url;
    }
    return s;
  }

  /** Origin → probe URL of the git servers the projects' repos live on (default: every active project). */
  private gitServers(projectIds?: readonly string[]): Map<string, string> {
    const ids =
      projectIds ??
      this.deps.repos.projects
        .list()
        .filter((p) => p.status === 'active')
        .map((p) => p.id);
    const out = new Map<string, string>();
    for (const id of ids) {
      for (const repo of this.deps.repos.repos.list(id)) {
        const origin = remoteOrigin(repo.remote);
        if (!origin || origin === this.deps.ownOrigin || out.has(origin)) continue;
        out.set(origin, origin.startsWith('ssh:') ? origin : refsUrl(repo.remote));
      }
    }
    return out;
  }

  /** The registries and package sources this master knows that an error names. */
  private knownHosts(reason: string): { origin: string; kind: ServiceKind; url: string }[] {
    const out = new Map<string, { origin: string; kind: ServiceKind; url: string }>();
    const add = (base: string, kind: ServiceKind) => {
      const origin = remoteOrigin(base);
      if (!origin || origin.startsWith('ssh:') || origin === this.deps.ownOrigin || out.has(origin)) return;
      out.set(origin, { origin, kind, url: new URL(kind === 'registry' ? '/v2/' : '/', origin).toString() });
    };
    for (const row of this.deps.repos.integrations.list()) {
      const base = row.url ?? DEFAULT_URL[row.provider];
      if (!row.enabled || !base || !row.kinds.includes('registry')) continue;
      const origin = remoteOrigin(base);
      if (origin && names(reason, hostOf(origin))) add(base, 'registry');
    }
    for (const host of REGISTRY_HOSTS) if (names(reason, host)) add(`https://${host}`, 'registry');
    for (const [alias, host] of Object.entries(HOST_ALIAS))
      if (names(reason, alias)) add(`https://${host}`, 'registry');
    for (const host of PACKAGE_HOSTS) if (names(reason, host)) add(`https://${host}`, 'packages');
    return [...out.values()];
  }

  private badFor(projectId: string): ServiceState[] {
    const bad = [...this.states.values()].filter((s) => s.status !== 'up');
    if (!bad.length) return [];
    const git = this.gitServers([projectId]);
    return bad.filter((s) => (s.kind === 'git' && git.has(s.origin)) || s.projects.has(projectId));
  }

  /** The projects that need the service, by name; paused ones too, whose runs are started by hand. */
  private affected(s: ServiceState): Project[] {
    return this.deps.repos.projects
      .list()
      .filter(
        (p) =>
          RUNS_START.has(p.status) &&
          ((s.kind === 'git' && this.gitServers([p.id]).has(s.origin)) || s.projects.has(p.id)),
      )
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /** The integration of the same server: its git (or registry) row with that origin, else that host (an ssh remote). */
  private integrationOf(s: Pick<ServiceState, 'origin' | 'kind'>): IntegrationRow | undefined {
    if (s.kind === 'packages') return undefined;
    const rows = this.deps.repos.integrations
      .list()
      .filter((r) => r.enabled && r.kinds.includes(s.kind as 'git' | 'registry'))
      .flatMap((row) => {
        const origin = remoteOrigin(row.url ?? DEFAULT_URL[row.provider]);
        return origin ? [{ row, origin }] : [];
      });
    return (
      rows.find((r) => r.origin === s.origin) ??
      (s.origin.startsWith('ssh:') ? rows.find((r) => hostOf(r.origin) === hostOf(s.origin)) : undefined)
    )?.row;
  }

  /**
   * A git server known only from clone URLs of a provider that lives at another address (VM-3176): the provider itself
   * may be fine and advertise a host the master cannot reach. Says so and names the setting.
   */
  private advertisedBy(s: ServiceState): string | null {
    if (s.kind !== 'git' || s.origin.startsWith('ssh:') || this.integrationOf(s)) return null;
    const rows = this.deps.repos.integrations.list().filter((r) => r.enabled && r.kinds.includes('git') && r.url);
    for (const project of this.affected(s)) {
      for (const repo of this.deps.repos.repos.list(project.id)) {
        if (!repo.provider_access || remoteOrigin(repo.remote) !== s.origin) continue;
        const name = repo.host ?? project.git_provider;
        const row = rows.find((r) => (r.migrated_table === 'git_providers' ? r.migrated_key : r.name) === name);
        const fix = row && cloneHostFix(row.provider);
        if (!row || !fix || !remoteOrigin(row.url)) continue;
        return (
          `The integration ${row.name} (${remoteOrigin(row.url)}) gives this address for its clones. If only this ` +
          `address does not answer, ${fix}, then give its repos their new clone URL (vibem repo set <repo> --remote <url>).` +
          (row.source === 'env' ? '' : ` ${CLONE_FROM_URL_INSTEAD}.`)
        );
      }
    }
    return null;
  }

  /** `Gitea home-gitea`, `Container registry ghcr.io`. */
  private nameOf(s: Pick<ServiceState, 'origin' | 'kind'>): string {
    const row = this.integrationOf(s);
    if (!row) return `${KIND_LABEL[s.kind]} ${shownHost(s.origin)}`;
    return `${PROVIDER_LABEL[row.provider] ?? KIND_LABEL[s.kind]} ${row.name}`;
  }

  private keyOf(s: ServiceState): string {
    return `${SERVICE_OUTAGE_KEY}${this.integrationOf(s)?.id ?? s.origin}`;
  }

  private message(bad: readonly ServiceState[]): string {
    const down = bad.filter((s) => s.status === 'down');
    const who = [...new Set((down.length ? down : bad).map((s) => this.nameOf(s)))];
    if (!down.length) return `${who.join(' and ')} gave no answer just now and is being checked again`;
    return `${who.join(' and ')} ${who.length > 1 ? 'do' : 'does'} not answer: ${WAITS}`;
  }

  private announce(s: ServiceState): void {
    const affected = this.affected(s);
    const name = this.nameOf(s);
    this.deps.events.publish({
      type: SERVICE_OUTAGE_EVENT,
      actor: 'system',
      summary: `${name} does not answer (${s.error ?? 'no answer'}): runs of ${affected.map((p) => p.name).join(', ') || 'its projects'} wait`,
      data: {
        origin: s.origin,
        kind: s.kind,
        url: s.url,
        name,
        since: s.since,
        error: s.error,
        project_ids: [...s.projects],
      } as unknown as JsonObject,
    });
  }

  private publishRecovered(s: ServiceState, what: string): void {
    const name = this.nameOf(s);
    this.deps.events.publish({
      type: SERVICE_RECOVERED_EVENT,
      actor: 'system',
      summary: `${name} ${what}`,
      data: { origin: s.origin, kind: s.kind, name, since: s.since },
    });
  }

  /** Makes the cards and the waiting tasks match what is down. */
  private sync(): void {
    const down = new Map<string, ServiceState[]>();
    for (const s of this.states.values()) {
      if (s.status === 'down') down.set(this.keyOf(s), [...(down.get(this.keyOf(s)) ?? []), s]);
    }
    for (const [key, group] of down) {
      const row = this.integrationOf(group[0]!);
      const name = this.nameOf(group[0]!);
      const projects = [...new Set(group.flatMap((s) => this.affected(s).map((p) => p.name)))];
      this.health.raise({
        key,
        title: `${name} does not answer`,
        context: [
          ...group.map(
            (s) => `${name} at ${new URL(s.origin).protocol}//${shownHost(s.origin)}: ${s.error ?? 'no answer'}.`,
          ),
          ...group.flatMap((s) => this.advertisedBy(s) ?? []),
          '',
          `No run that needs it is started. Runs that were being set up stopped; their tasks lost no attempt.`,
          `Projects waiting: ${projects.join(', ') || 'none'}.`,
          '',
          'Check that the server runs and can be reached from the master; tokens and the git proxy are not the cause. ' +
            'It is checked every 30 seconds: once it answers, this item resolves itself and runs start again.',
        ].join('\n'),
        urgency: 'normal',
      });
      // One item per cause: this one replaces "Integration X is failing".
      if (row) this.health.resolve(integrationHealthKey(row.id), `now reported as "${name} does not answer"`);
    }
    for (const item of this.health.episodesWith(SERVICE_OUTAGE_KEY)) {
      if (!down.has(item.dedup_key!)) this.health.resolve(item.dedup_key!);
    }
    this.syncTasks();
  }

  /** Ready tasks of the held projects say why they wait (`run_wait`); the note goes with the outage. */
  private syncTasks(): void {
    const { projects, tasks } = this.deps.repos;
    for (const p of projects.list()) {
      const bad = RUNS_START.has(p.status) ? this.badFor(p.id).filter((s) => s.status === 'down') : [];
      const reason = bad.length ? this.message(bad) : null;
      for (const task of tasks.list(p.id, { status: 'ready' })) {
        const current = task.run_wait ?? null;
        const ours = current?.reason.endsWith(WAITS) ?? false;
        if (reason ? current?.reason === reason : !ours) continue;
        const updated = tasks.update(task.id, {
          run_wait: reason
            ? { reason, since: (ours ? current?.since : undefined) ?? new Date(this.now()).toISOString() }
            : null,
        });
        this.deps.events.publish({
          type: 'task.updated',
          actor: 'system',
          project_id: p.id,
          task_id: task.id,
          summary: reason ? `${task.key} waits: ${reason}`.slice(0, 300) : `${task.key} no longer waits for a service`,
          data: { task: updated, action: 'run_wait' } as unknown as JsonObject,
        });
      }
    }
  }
}

/** The first request of a clone; credentials in the remote are not sent. */
function refsUrl(remote: string): string {
  const url = new URL(remote.trim());
  url.username = '';
  url.password = '';
  url.search = '';
  url.hash = '';
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/info/refs`;
  url.search = '?service=git-upload-pack';
  return url.toString();
}
