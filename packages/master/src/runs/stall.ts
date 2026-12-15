/**
 * Progress and stall detection (SPEC §6.4, task 49).
 *
 * Progress of a run = it recorded commits, or it changed tasks (status, handoff, new tasks) or wrote memory — events
 * whose actor is the run itself (`run:<id>`); its own run summary, the task start the master makes for it at dispatch
 * (VM-1883) and what the master writes after the run (generated summaries and handoffs, task 54) do not count. `run.progress` is set when the run ends.
 *
 * A project stalls when its last `stall.limit` runs that ended on their own (succeeded/failed; stopped and limited runs
 * say nothing about the agent) all made no progress — counting only runs since the previous stall or setup hold. Runs that failed in
 * setup (never started, task VM-49) count too: they made no progress either.
 * Then the master publishes `project.stalled {until, item_id, runs}` and opens one `blocked` inbox item with a cheap
 * diagnosis (the runs' summaries, no model call). The scheduler skips the project until `until`, or until the owner
 * answers or resolves the item (any answer except `wait`). A project has one open stall item (VM-2051): a new stall
 * resolves the items of earlier ones still open, so the open card is always the pause the scheduler applies.
 */
import {
  resolveConfig,
  type ConfigOverrides,
  type InboxCreate,
  type InboxItem,
  type JsonObject,
  type Project,
  type Run,
} from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import type { EventBus } from '../events/index.js';
import { runSummaryText } from './summary.js';
import { utcTime } from './limit-drift.js';
import { SETUP_HOLD_EVENT } from './setup-hold.js';

const WORK_MODES = new Set(['dev', 'test', 'merge']);
/** Ended statuses that say something about the agent's progress. */
const COUNTED = new Set(['succeeded', 'failed']);
export const STALL_EVENT = 'project.stalled';

export interface StallMonitorOptions {
  repos: Pick<Repositories, 'runs' | 'projects' | 'config' | 'events' | 'memory' | 'inbox'>;
  events?: EventBus;
  /** Creates the inbox item (InboxService.create as the system); set once the inbox exists. */
  createItem?: (input: InboxCreate) => InboxItem;
  now?: () => number;
}

/**
 * The run's own summary (`vibem summary`, memory kind `run_summary`) is the report every run writes, not progress —
 * counting it would keep a stuck agent that dutifully reports from ever stalling (task 56).
 */
function isOwnSummary(data: unknown): boolean {
  const d = data as { kind?: unknown; memory?: { kind?: unknown } } | null;
  return d?.kind === 'run_summary' || d?.memory?.kind === 'run_summary';
}

/**
 * The master starts a merge run's task and a dev run's first task when it dispatches the run (VM-195, VM-1606), in the
 * run's name so the run holds it. That is the master's step, not the agent's: a run that only got its task started
 * made no progress (VM-1883).
 */
function isDispatchStart(data: unknown): boolean {
  return (data as { at_dispatch?: unknown } | null)?.at_dispatch === true;
}

export class StallMonitor {
  constructor(private readonly opts: StallMonitorOptions) {}

  private get now(): number {
    return (this.opts.now ?? Date.now)();
  }

  /** Whether the ended run made progress; stored on the run. */
  recordProgress(ended: Run): boolean {
    const run = (this.opts.repos.runs.get(ended.id) as Run | undefined) ?? ended;
    if (!run.started_at) return false;
    const actor = `run:${run.id}`;
    // Since the run was made, not its last start: a session kept on a usage limit and resumed (VM-1677) gets a new
    // `started_at` per segment, yet it is the same run and what it did before the limit counts (VM-1805). Only the
    // run's own events count, and it acts only once started.
    const acted =
      (run.commits ?? []).length > 0 ||
      this.opts.repos.events
        .list({ project_id: run.project_id, types: ['task', 'memory'], actor, since: run.created_at, limit: 5000 })
        .some(
          (e) => e.actor === actor && e.type !== 'memory.exported' && !isOwnSummary(e.data) && !isDispatchStart(e.data),
        );
    if (acted !== run.progress) this.opts.repos.runs.update(run.id, { progress: acted } as never);
    return acted;
  }

  /** The last stall of the project: when its cooldown ends and the item that reports it. */
  private lastStall(projectId: string): { at: string; until: number; itemId: string | null } | null {
    const e = this.opts.repos.events.list({ project_id: projectId, type: STALL_EVENT, limit: 1 })[0];
    if (!e) return null;
    const data = e.data as { until?: string; item_id?: string | null };
    return { at: e.ts, until: Date.parse(data.until ?? e.ts), itemId: data.item_id ?? null };
  }

  /** End of the project's stall cooldown (ms), or null when it may run. */
  cooldownUntil(project: Pick<Project, 'id'>): number | null {
    const stall = this.lastStall(project.id);
    if (!stall || stall.until <= this.now) return null;
    if (stall.itemId) {
      const item = this.opts.repos.inbox.get(stall.itemId);
      // The owner reacted: any answer but "wait", or a dismissal, ends the cooldown.
      if (item && (item.status === 'resolved' || (item.answer && item.answer.option !== 'wait'))) return null;
    }
    return stall.until;
  }

  /** After a run ended (and its summary exists): opens a stall when the last runs all made no progress. */
  check(ended: Run): { stalled: boolean; until?: string } {
    const { repos } = this.opts;
    const project = repos.projects.get(ended.project_id);
    if (!project || !WORK_MODES.has(ended.mode)) return { stalled: false };
    const config = resolveConfig({
      global: (repos.config.get()?.data ?? {}) as ConfigOverrides,
      project: project.config_overrides as ConfigOverrides,
    }).config;
    const limit = config.stall.limit;
    // Runs a stall or a setup hold (VM-49) already reported do not count again (VM-1806): after the owner's Resume
    // on a setup hold, the held runs must not add up to a stall pause.
    const lastHold = repos.events.list({ project_id: project.id, type: SETUP_HOLD_EVENT, limit: 1 })[0]?.ts;
    const lastStall = this.lastStall(project.id)?.at;
    const since = lastHold && (!lastStall || lastHold > lastStall) ? lastHold : lastStall;
    const at = (r: Pick<Run, 'started_at' | 'created_at'>) => r.started_at ?? r.created_at;
    const counted = repos.runs
      .list({ project_id: project.id })
      .filter(
        (r) =>
          WORK_MODES.has(r.mode) &&
          // A pipeline agent step's run (VM-1190) does only its instruction, never the task loop (VM-2036).
          !r.pipeline_step &&
          COUNTED.has(r.status) &&
          (r.started_at !== null || r.status === 'failed') &&
          (!since || at(r) > since),
      )
      .sort((a, b) => (at(b) < at(a) ? -1 : 1))
      .slice(0, limit) as Run[];
    if (counted.length < limit || counted.some((r) => r.progress)) return { stalled: false };

    const until = new Date(this.now + config.stall.cooldown_minutes * 60_000).toISOString();
    this.closeEarlierItems(project.id);
    const diagnosis = counted.map((r) => `- ${this.diagnose(r)}`).join('\n');
    let item: InboxItem | null;
    try {
      item =
        this.opts.createItem?.({
          type: 'blocked',
          project_id: project.id,
          title: `${project.name}: ${limit} runs without progress`,
          context:
            `The last ${limit} runs made no commits and changed no tasks or memory. The scheduler pauses this project ` +
            // A human time, not ISO (VM-624): `for 60 min (until 13:07 UTC)`.
            `for ${config.stall.cooldown_minutes} min (until ${utcTime(Date.parse(until), this.now)}; config ` +
            `stall.cooldown_minutes); answering resumes it now.\n\n${diagnosis}`.slice(0, 20_000),
          options: [
            { key: 'resume', label: 'Resume now' },
            { key: 'wait', label: 'Keep the cooldown' },
          ],
          blocking: false,
          urgency: 'normal',
        }) ?? null;
    } catch {
      item = null;
    }
    this.opts.events?.publish({
      type: STALL_EVENT,
      actor: 'system',
      project_id: project.id,
      summary: `${project.name} stalled: ${limit} runs without progress; cooldown until ${until}`,
      data: { until, item_id: item?.id ?? null, runs: counted.map((r) => r.id) } as unknown as JsonObject,
    });
    return { stalled: true, until };
  }

  /**
   * Resolves the open items of the project's earlier stalls (VM-2051): only the newest stall's item ends the pause
   * (`cooldownUntil`), so an older card left open would offer a Resume that does nothing.
   */
  private closeEarlierItems(projectId: string): void {
    const { repos } = this.opts;
    const ids = new Set(
      repos.events
        .list({ project_id: projectId, type: STALL_EVENT, limit: 100 })
        .map((e) => (e.data as { item_id?: string | null }).item_id)
        .filter((id): id is string => typeof id === 'string'),
    );
    for (const id of ids) {
      const item = repos.inbox.get(id);
      if (!item || item.status !== 'open') continue;
      const closed = repos.inbox.update(id, {
        status: 'resolved',
        context: `${item.context}\n\nNo longer needed: replaced by a newer stall pause.`.slice(0, 65_536),
      });
      this.opts.events?.publish({
        type: 'inbox.resolved',
        actor: 'system',
        project_id: projectId,
        summary: `${item.title} (replaced by a newer stall pause)`,
        data: (closed ?? item) as unknown as JsonObject,
      });
    }
  }

  /** One line per run: mode, outcome, tasks and the start of its summary (the agent's or the generated one). */
  private diagnose(run: Run): string {
    const summary = runSummaryText(this.opts.repos, run)
      ?.replace(/_Generated by VibeMachine: the run wrote no summary\._/, '')
      .replace(/\s+/g, ' ')
      .trim();
    const head = `${run.id} (${run.mode}, ${run.status}${run.reason ? `: ${run.reason}` : ''})`;
    return summary ? `${head}: ${summary.slice(0, 400)}${summary.length > 400 ? '…' : ''}` : `${head}: no summary`;
  }
}
