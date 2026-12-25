/**
 * Event-driven health items (task VM-165, VM-125 part C): events that mean something became unavailable raise a
 * `health` item at once, by code (no run, controller or provider involved), and the matching recovery resolves it.
 *
 * - `node.status` → `unreachable`: "Node <name> is offline" (urgent), key `doctor:node.connection@<node id>` — the
 *   same key as the self-test and the health watch (VM-142), so the three never make two items for one outage; any
 *   other status of a node that has an open item (back `ready`, draining, cordoned, removed) resolves it.
 * - Run crash loop (VM-167): {@link CRASH_LOOP_RUNS} failed work runs (dev/test/merge) of a project in a row within
 *   {@link CRASH_LOOP_WINDOW_MS} → "Runs of <project> keep failing", key `crash-loop:<project>`; the project's next
 *   succeeded work run resolves it.
 * - Job crash loop (VM-167): {@link CRASH_LOOP_JOBS} failed jobs of one kind (per project, or global) in a row within
 *   the window → key `job-loop:<kind>@<project|global>`; the next succeeded job of that kind resolves it (a test-machine
 *   script that ran and exited non-zero counts as succeeded: the platform did its part, VM-2336). The streak
 *   lives in memory (a restart starts counting again; an open item stays open in the database).
 * - OOM kill (VM-167): a run ending with reason `oom…` (the node saw the kernel kill it) → key `oom:<project>`; the
 *   project's next succeeded run resolves it.
 * - Usage-limit wait (VM-167): a work run ending `limited` or kept on its limit → low-urgency "Runs wait for <provider> usage limits", one
 *   item per provider and episode (VM-1672; key `limit-wait:<provider>`, was one per project) listing the waiting
 *   projects, unless the project already has an open `limit` question (policy `ask`, accounts/limits.ts). A project
 *   leaves the list when its next run of that provider is not limited; the item resolves when none is left.
 */
import { isShortThrottle } from '@vibem/agent-adapters';
import { keptLimitText } from '../accounts/limits.js';
import { WORK_MODES, type InboxItem, type Job, type Node, type Run } from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import type { EventBus } from '../events/index.js';
import { isScriptExit } from '../jobs/script-exit.js';
import { HealthItems } from './health.js';

/** Key of a node's connection item (shared with `doctor:` checks, `checkKey` of `node.connection`). */
export const nodeOfflineKey = (nodeId: string) => `doctor:node.connection@${nodeId}`;

/** Failed work runs of a project in a row that make a crash loop, and the window they must fall in. */
export const CRASH_LOOP_RUNS = 3;
export const CRASH_LOOP_WINDOW_MS = 60 * 60_000;
/** Failed jobs of one kind in a row that make a crash loop (same window). */
export const CRASH_LOOP_JOBS = 3;

export const crashLoopKey = (projectId: string) => `crash-loop:${projectId}`;
export const jobLoopKey = (kind: string, projectId: string | null) => `job-loop:${kind}@${projectId ?? 'global'}`;
export const oomKey = (projectId: string) => `oom:${projectId}`;
export const limitWaitKey = (provider: string) => `limit-wait:${provider}`;
/** The per-project key before VM-1672: an item still open under it is resolved by the project's next good run. */
const legacyLimitWaitKey = (projectId: string, provider: string) => `limit-wait:${projectId}:${provider}`;
/** The waiting projects of a limit-wait item: `<!-- vibem-limit-wait <project id> … -->`. */
const WAITING = /<!-- vibem-limit-wait ([^>]*) -->/;
const waitingOf = (item: InboxItem | undefined) =>
  (item ? (WAITING.exec(item.context)?.[1] ?? '') : '').split(' ').filter(Boolean);

const WORK = new Set<string>(WORK_MODES);

/** `run.ended` data of a run killed for memory: whether the automatic retry started (task VM-322). */
interface OomRetryNote {
  retry: boolean;
  reason?: string;
  node?: string;
  old_limit_mb: number | null;
  new_limit_mb?: number;
}

export interface HealthEventsDeps {
  repos: Pick<Repositories, 'inbox'> & Partial<Pick<Repositories, 'runs' | 'projects' | 'accounts'>>;
  events?: Pick<EventBus, 'publish'> | undefined;
  now?: () => number;
}

export class HealthEvents {
  private readonly health: HealthItems;
  /** Failure streaks of job kinds: key → times of the failures in a row. */
  private readonly jobStreaks = new Map<string, number[]>();

  constructor(private readonly deps: HealthEventsDeps) {
    this.health = new HealthItems({ repos: deps.repos, events: deps.events, ...(deps.now ? { now: deps.now } : {}) });
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  /** A bus event; returns the item raised or resolved, if any. */
  onEvent(event: { type: string; data?: unknown }): InboxItem | null {
    if (event.type === 'run.ended') {
      const data = event.data as { run?: Run; oom_retry?: OomRetryNote } | undefined;
      return this.runEnded(data?.run, data?.oom_retry);
    }
    // A run kept on its limit waits like one that ended there (VM-2328); `run.idle` has no live type of its own.
    const row = event.type === 'activity' ? (event.data as { type?: string; data?: unknown } | undefined) : event;
    // The announced retry could not start after all (VM-2480): the item says so instead.
    if (row?.type === 'run.oom_retry_failed') {
      const data = row.data as { run?: Run; oom_retry?: OomRetryNote } | undefined;
      return this.runEnded(data?.run, data?.oom_retry);
    }
    if (row?.type === 'run.idle') {
      const data = row.data as { run?: Run; limit_kept?: boolean } | undefined;
      const run = data?.limit_kept ? data.run : undefined;
      if (!run?.project_id || !WORK.has(run.mode)) return null;
      return isShortThrottle(keptLimitText(run.reason ?? ''), new Date(this.now())) ? null : this.limitWait(run);
    }
    if (event.type === 'job.finished') return this.jobFinished((event.data as { job?: Job } | undefined)?.job);
    if (event.type !== 'node.status') return null;
    const node = event.data as Partial<Node> & { node_id?: string };
    const id = node.id ?? node.node_id;
    if (!id || !node.status) return null;
    const key = nodeOfflineKey(id);
    if (node.status === 'unreachable') {
      const at = node.last_heartbeat?.at ?? null;
      return this.health.raise({
        key,
        title: `Node ${node.name ?? id} is offline`,
        context:
          `${node.name ?? id} stopped sending heartbeats${at ? ` (last at ${at})` : ''}; its runs wait or move to ` +
          `another node.\n\nFix: check the machine is on and the node service runs (\`docker logs vibem-node\` on ` +
          `it); it reconnects by itself. Remove it with \`vibem node rm ${node.name ?? id}\` if it is gone for good.` +
          '\n\nThis item resolves itself when the node is back.',
        urgency: 'urgent',
        node_id: id,
      }).item;
    }
    return this.health.resolve(key, `${node.name ?? 'the node'} is ${node.status === 'ready' ? 'back' : node.status}`);
  }

  private projectName(projectId: string): string {
    return this.deps.repos.projects?.get(projectId)?.name ?? projectId;
  }

  private runEnded(run: Run | undefined, oomRetry?: OomRetryNote): InboxItem | null {
    if (!run?.project_id || !WORK.has(run.mode)) return null;
    const p = run.project_id;
    if (run.status === 'succeeded') {
      // Each episode ends with a good run; return the first item it resolved (tests), resolve all.
      const done = [
        this.health.resolve(crashLoopKey(p), `run ${run.id} succeeded`),
        this.health.resolve(oomKey(p), `run ${run.id} succeeded`),
        this.limitThrough(run),
      ];
      return done.find((x) => x) ?? null;
    }
    if (run.status !== 'limited' && run.status !== 'queued') this.limitThrough(run);
    // A short throttle (VM-2334) is over in minutes and no usage limit: nothing to tell the owner.
    if (run.status === 'limited')
      return isShortThrottle(run.reason ?? '', new Date(this.now())) ? null : this.limitWait(run);
    if (run.status !== 'failed') return null;
    if (/^oom\b/i.test(run.reason ?? '')) {
      const name = this.projectName(p);
      const limit = oomRetry?.old_limit_mb ?? run.resources?.limits.memory_mb ?? null;
      const earlier =
        run.resources?.limit_source === 'oom_retry'
          ? ` It was already the automatic retry of ${run.resources.oom_retry_of ?? 'a run'} with a raised limit.`
          : '';
      // The automatic retry (task VM-322): started with a raised limit, or why not.
      const retry = !oomRetry
        ? ''
        : oomRetry.retry
          ? `\n\nRetried automatically with ${oomRetry.new_limit_mb} MB (was ${limit} MB) on ${oomRetry.node}; the ` +
            'project setting is unchanged.'
          : `\n\nNot retried automatically: ${oomRetry.reason}.`;
      return this.health.raise({
        key: oomKey(p),
        project_id: p,
        ...(run.node_id ? { node_id: run.node_id } : {}),
        run_id: run.id,
        title: `${name}: a run was killed for using too much memory`,
        context:
          `Run ${run.id} (${run.mode}) exceeded its memory limit${limit !== null ? ` of ${limit} MB` : ''} and the ` +
          `kernel killed it (${run.reason}).${earlier}${retry}\n\n` +
          `Fix when it keeps happening: raise the project's \`resources.limits.memory_mb\` (\`vibem config set -p ` +
          `${this.deps.repos.projects?.get(p)?.slug ?? '<project>'} resources.limits.memory_mb <MB>\`, or \`null\` = up to ` +
          "the node's per-run maximum), or make the work use less memory (fewer test workers, smaller builds).\n\n" +
          'This item resolves itself when a run of the project succeeds.',
      }).item;
    }
    return this.crashLoop(run);
  }

  private crashLoop(run: Run): InboxItem | null {
    const runs = this.deps.repos.runs;
    if (!runs) return null;
    const since = new Date(this.now() - CRASH_LOOP_WINDOW_MS).toISOString();
    const ended = runs
      .list({ project_id: run.project_id, limit: 50 })
      .filter((r) => WORK.has(r.mode) && r.ended_at && r.ended_at >= since && r.status !== 'stopped')
      .sort((a, b) => (a.ended_at! < b.ended_at! ? 1 : a.ended_at! > b.ended_at! ? -1 : 0))
      .slice(0, CRASH_LOOP_RUNS);
    if (ended.length < CRASH_LOOP_RUNS || !ended.every((r) => r.status === 'failed')) return null;
    const name = this.projectName(run.project_id);
    return this.health.raise({
      key: crashLoopKey(run.project_id),
      project_id: run.project_id,
      title: `Runs of ${name} keep failing`,
      context:
        `The last ${CRASH_LOOP_RUNS} work runs of ${name} failed within ${CRASH_LOOP_WINDOW_MS / 60_000} min:\n` +
        ended.map((r) => `- ${r.id} (${r.mode}): ${(r.reason ?? 'no reason').slice(0, 300)}`).join('\n') +
        '\n\nFix: open the runs and their logs (or "Diagnose with controller" on one of them); a broken setup, ' +
        'missing credential or a task that cannot be done are the usual causes. Pause the project meanwhile if the ' +
        'runs cost limits.\n\nThis item resolves itself when a run of the project succeeds.',
    }).item;
  }

  private limitWait(run: Run): InboxItem | null {
    const p = run.project_id!;
    // The `ask` policy already asks the owner with a `limit` item: no second item about the same wait.
    const asked = this.deps.repos.inbox
      .list({ project_id: p, status: 'open', type: 'limit' })
      .some((i) => i.context.includes(`vibem-limit:${run.provider}:`));
    if (asked) return null;
    const key = limitWaitKey(run.provider);
    // Also the one the owner acknowledged: who still waits decides when its quiet time ends (VM-2372).
    const open = this.health.episode(key);
    const waiting = waitingOf(open);
    if (open && waiting.includes(p)) return open;
    const context = this.limitWaitContext(run.provider, [...waiting, p], run.id);
    if (open) return this.health.refresh(key, context);
    return this.health.raise({
      key,
      title: `Runs wait for ${run.provider} usage limits`,
      context,
      urgency: 'low',
    }).item;
  }

  /**
   * A run of the provider that was not limited: its project leaves the provider's wait item, which resolves when no
   * project is left (VM-1672). Returns the resolved item, else null.
   */
  private limitThrough(run: Run): InboxItem | null {
    const p = run.project_id!;
    const note = `a ${run.provider} run got through`;
    const legacy = this.health.resolve(legacyLimitWaitKey(p, run.provider), note);
    const key = limitWaitKey(run.provider);
    const waiting = waitingOf(this.health.episode(key));
    if (!waiting.includes(p)) return legacy;
    const left = waiting.filter((x) => x !== p);
    if (!left.length) return this.health.resolve(key, note) ?? legacy;
    this.health.refresh(key, this.limitWaitContext(run.provider, left, run.id, `${this.projectName(p)} got through`));
    return legacy;
  }

  /** The wait item's text: each waiting project with the earliest reset of the accounts it may use. */
  private limitWaitContext(provider: Run['provider'], projects: string[], runId: string, latest?: string): string {
    const accounts = (this.deps.repos.accounts?.list({ provider }) ?? []).filter(
      (a) => a.state === 'limited' && a.limited_until && Date.parse(a.limited_until) > this.now(),
    );
    const lines = projects.map((p) => {
      const reset = accounts
        .filter((a) => a.allowed_projects.length === 0 || a.allowed_projects.includes(p))
        .map((a) => a.limited_until!)
        .sort()[0];
      return `- ${this.projectName(p)}: ${reset ? `until the earliest reset at ${reset}` : 'until the reset'}`;
    });
    return (
      `Every ${provider} account these projects may use hit its usage limit; their runs wait ` +
      `(policy \`limits.on_limit\`; latest: ${latest ?? `run ${runId}`}):\n${lines.join('\n')}` +
      '\n\nNothing to do unless the wait is too long: add an account, or set `limits.on_limit: fallback` to use ' +
      'the fallback provider meanwhile.\n\nA project leaves this list when its next run of that provider gets ' +
      'through; the item resolves itself when none is left.' +
      `\n\n<!-- vibem-limit-wait ${projects.join(' ')} -->`
    );
  }

  private jobFinished(job: Job | undefined): InboxItem | null {
    if (!job || (job.status !== 'failed' && job.status !== 'succeeded')) return null;
    const key = jobLoopKey(job.kind, job.project_id);
    const scriptExit = isScriptExit(job);
    if (job.status === 'succeeded' || scriptExit) {
      this.jobStreaks.delete(key);
      return this.health.resolve(key, `job ${job.id} ${scriptExit ? 'ran its script' : 'succeeded'}`);
    }
    const now = this.now();
    const streak = [...(this.jobStreaks.get(key) ?? []), now].filter((t) => now - t <= CRASH_LOOP_WINDOW_MS);
    this.jobStreaks.set(key, streak.slice(-CRASH_LOOP_JOBS));
    if (streak.length < CRASH_LOOP_JOBS) return null;
    const where = job.project_id ? ` of ${this.projectName(job.project_id)}` : '';
    return this.health.raise({
      key,
      project_id: job.project_id,
      ...(job.node_id ? { node_id: job.node_id } : {}),
      title: `${job.kind} jobs${where} keep failing`,
      context:
        `${CRASH_LOOP_JOBS} ${job.kind} jobs${where} failed in a row within ${CRASH_LOOP_WINDOW_MS / 60_000} min. ` +
        `Last error (job ${job.id}): ${(job.error ?? 'no error recorded').slice(0, 1500)}\n\nFix: open the job ` +
        `log (\`vibem job show ${job.id}\`) or "Diagnose with controller" on the job.\n\nThis item resolves itself ` +
        `when a ${job.kind} job succeeds.`,
    }).item;
  }
}
