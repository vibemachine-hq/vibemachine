/**
 * Scheduler (SPEC §7, task 48): starts runs on its own. Ticks every 15 s and shortly after relevant events (a run
 * ended, tasks or inbox answers changed, a project resumed, config or nodes changed).
 *
 * Each pass:
 *   - off when config `cluster.scheduler` is `off` (or the app was built without a scheduler: tests, `VIBEM_SCHEDULER=0`);
 *   - free slots = `cluster.max_parallel_runs` − active dev/test/merge runs (controllers and chats do not count);
 *   - candidates = active projects without an active run (one run per project), not cooling down (stall, task 49;
 *     a hook), inside their work windows, whose mode choice (SPEC §6.2) has work;
 *   - order: projects that used their slice yield (ran ≥ `slice_hours` back to back while others wait), then project
 *     priority (lower first), then least recently run;
 *   - each candidate is started through {@link RunService.start} (placement, accounts, per-node `max_runs`); one that
 *     cannot be placed is skipped this pass and reported once per reason, not on every tick.
 */
import {
  inWorkWindows,
  ownerTimeZone,
  resolveConfig,
  type Config,
  type ConfigOverrides,
  type EventEnvelope,
  type Project,
  type Run,
} from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import type { ModeChoice } from '../runs/mode.js';
import type { RunService } from '../runs/service.js';

export const SCHEDULER_TICK_MS = 15_000;
/** Delay of an event-triggered pass; events arriving meanwhile join it. */
export const SCHEDULER_EVENT_DELAY_MS = 1_000;
/**
 * Least time between the starts of two event-triggered passes: a burst of task changes (an agent filing tasks, an
 * import) must not run the mode choice of every project many times a second.
 */
export const SCHEDULER_MIN_GAP_MS = 5_000;
/** Runs closer than this belong to one stretch of work (slice fairness). */
const STREAK_GAP_MS = 10 * 60_000;
const WORK_MODES = new Set(['dev', 'test', 'merge']);
const ACTIVE_STATUSES = ['queued', 'starting', 'running'] as const;
/** Events after which a pass may find new work or a free slot. */
const TRIGGER =
  /^(run\.ended|task\.|inbox\.(answered|resolved)|project\.(created|resumed|updated)|config\.changed|node\.)/;

export interface SchedulerOptions {
  repos: Pick<Repositories, 'projects' | 'runs' | 'config'>;
  runs: Pick<RunService, 'start'>;
  /** Mode choice of SPEC §6.2 for a project (null mode = no work in any mode). */
  selectMode: (project: Project, config: Config) => ModeChoice;
  /** Whether any node could take a run now (connected, ready); a pass without one does nothing. */
  hasNodes?: () => boolean;
  /** Cooldown end of a project (ms) after stalls (task 49); none when omitted. */
  cooldownUntil?: (project: Project) => number | null;
  now?: () => number;
  tickMs?: number;
  eventDelayMs?: number;
  minGapMs?: number;
  log?: (msg: string, data?: Record<string, unknown>) => void;
}

export interface SchedulerPass {
  /** Why nothing could start, when the pass did not look at projects. */
  skipped?: 'off' | 'busy' | 'full' | 'no_nodes';
  started: { project: string; run: string; mode: string }[];
  /** Candidates that could not start this pass, with the reason. */
  refused: { project: string; reason: string }[];
  /** Projects told to yield (slice used up while others wait). */
  yielded: string[];
}

interface Candidate {
  project: Project;
  lastRunAt: number;
  yields: boolean;
}

export class Scheduler {
  private timer: NodeJS.Timeout | undefined;
  private eventTimer: NodeJS.Timeout | undefined;
  private running: Promise<SchedulerPass> | undefined;
  private again = false;
  private lastPassAt = 0;
  /** Last refusal reported per project, so a stuck project is logged once per reason. */
  private readonly reported = new Map<string, string>();

  constructor(private readonly opts: SchedulerOptions) {}

  private get now(): number {
    return (this.opts.now ?? Date.now)();
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), this.opts.tickMs ?? SCHEDULER_TICK_MS);
    this.timer.unref();
    void this.tick();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.eventTimer) clearTimeout(this.eventTimer);
    this.timer = undefined;
    this.eventTimer = undefined;
  }

  /** Event hook: a relevant event schedules a pass soon (coalesced). */
  onEvent(event: Pick<EventEnvelope, 'type'>): void {
    if (!this.timer || !TRIGGER.test(event.type) || this.eventTimer) return;
    const sinceLast = Date.now() - this.lastPassAt;
    const delay = Math.max(
      this.opts.eventDelayMs ?? SCHEDULER_EVENT_DELAY_MS,
      (this.opts.minGapMs ?? SCHEDULER_MIN_GAP_MS) - sinceLast,
    );
    this.eventTimer = setTimeout(() => {
      this.eventTimer = undefined;
      void this.tick();
    }, delay);
    this.eventTimer.unref();
  }

  /** One pass; a pass requested while one runs is done right after it. */
  async tick(): Promise<SchedulerPass> {
    if (this.running) {
      this.again = true;
      return { skipped: 'busy', started: [], refused: [], yielded: [] };
    }
    this.lastPassAt = Date.now();
    this.running = this.pass();
    try {
      return await this.running;
    } catch (err) {
      this.opts.log?.('scheduler pass failed', { err: err instanceof Error ? err.message : String(err) });
      return { started: [], refused: [], yielded: [] };
    } finally {
      this.running = undefined;
      if (this.again) {
        this.again = false;
        void this.tick();
      }
    }
  }

  private globalConfig(): Config {
    return resolveConfig({ global: (this.opts.repos.config.get()?.data ?? {}) as ConfigOverrides }).config;
  }

  private projectConfig(project: Project): Config {
    return resolveConfig({
      global: (this.opts.repos.config.get()?.data ?? {}) as ConfigOverrides,
      project: project.config_overrides as ConfigOverrides,
    }).config;
  }

  private async pass(): Promise<SchedulerPass> {
    const result: SchedulerPass = { started: [], refused: [], yielded: [] };
    // Cheap exits first: a pass runs after every task/inbox event, so it must not even resolve the config when it
    // cannot start anything (task 310).
    if (this.opts.hasNodes && !this.opts.hasNodes()) return { ...result, skipped: 'no_nodes' };
    const global = this.globalConfig();
    if (global.cluster.scheduler === 'off') return { ...result, skipped: 'off' };
    const { repos } = this.opts;
    const active = ACTIVE_STATUSES.flatMap((status) => repos.runs.list({ status })).filter((r) =>
      WORK_MODES.has(r.mode),
    );
    let free = global.cluster.max_parallel_runs - active.length;
    const now = this.now;
    if (free <= 0) {
      // Slots are taken: projects running past their slice yield (they finish the current run; their next run waits
      // behind the waiting projects, see the ordering below).
      return { ...result, skipped: 'full', yielded: this.yielding(active, now) };
    }
    const busy = new Set(active.map((r) => r.project_id));
    // A run the owner took over (task 81) pauses its project's loop until release, idle or not (no slot counted).
    for (const r of repos.runs.list({ status: 'idle' })) if (r.takeover) busy.add(r.project_id);

    const candidates: Candidate[] = [];
    for (const project of repos.projects.list()) {
      // Workshops are chat-first: the loop never starts runs for them (SPEC §17.34, task 328).
      if (project.status !== 'active' || project.kind === 'workshop' || busy.has(project.id)) continue;
      const config = this.projectConfig(project);
      const cooldown = this.opts.cooldownUntil?.(project) ?? null;
      if (cooldown !== null && cooldown > now) continue;
      const tz = ownerTimeZone(config.schedule.timezone);
      if (!inWorkWindows(now, config.schedule.work_windows, tz)) continue;
      if (this.opts.selectMode(project, config).mode === null) continue;
      const runs = repos.runs.list({ project_id: project.id }).filter((r) => WORK_MODES.has(r.mode));
      candidates.push({
        project,
        lastRunAt: lastRunAt(runs),
        yields: streakMs(runs, now) >= config.cluster.slice_hours * 3_600_000,
      });
    }
    if (candidates.length === 0) return result;
    // A project that used its slice goes last only when someone else is waiting.
    const others = candidates.filter((c) => !c.yields).length > 0;
    candidates.sort(
      (a, b) =>
        Number(others && a.yields) - Number(others && b.yields) ||
        a.project.priority - b.project.priority ||
        a.lastRunAt - b.lastRunAt ||
        a.project.id.localeCompare(b.project.id),
    );
    for (const c of candidates) {
      if (free <= 0) break;
      try {
        const run = await this.opts.runs.start(c.project, {}, 'scheduler', { nodeCaps: true });
        if (run.status === 'failed') throw new Error(run.reason ?? 'run failed to start');
        free -= 1;
        this.reported.delete(c.project.id);
        result.started.push({ project: c.project.slug, run: run.id, mode: run.mode });
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        result.refused.push({ project: c.project.slug, reason });
        if (this.reported.get(c.project.id) !== reason) {
          this.reported.set(c.project.id, reason);
          this.opts.log?.('scheduler could not start a run', { project: c.project.slug, reason });
        }
      }
    }
    return result;
  }

  /** Projects with an active run whose stretch of work reached their slice. */
  private yielding(active: readonly Run[], now: number): string[] {
    const out: string[] = [];
    for (const run of active) {
      const project = this.opts.repos.projects.get(run.project_id);
      if (!project) continue;
      const runs = this.opts.repos.runs.list({ project_id: project.id }).filter((r) => WORK_MODES.has(r.mode));
      if (streakMs(runs, now) >= this.projectConfig(project).cluster.slice_hours * 3_600_000) out.push(project.slug);
    }
    return out;
  }
}

const startOf = (r: Pick<Run, 'started_at' | 'created_at'>) => Date.parse(r.started_at ?? r.created_at);
const endOf = (r: Pick<Run, 'ended_at'>, now: number) => (r.ended_at ? Date.parse(r.ended_at) : now);

/** Start of the project's most recent run (0 = never ran). */
export function lastRunAt(runs: readonly Pick<Run, 'started_at' | 'created_at'>[]): number {
  return runs.reduce((max, r) => Math.max(max, startOf(r)), 0);
}

/**
 * Length of the project's current stretch of back-to-back runs (gaps under 10 min) up to `now`; 0 when its last run
 * ended longer ago than that.
 */
export function streakMs(runs: readonly Pick<Run, 'started_at' | 'created_at' | 'ended_at'>[], now: number): number {
  const sorted = [...runs].sort((a, b) => startOf(b) - startOf(a));
  if (sorted.length === 0 || now - endOf(sorted[0]!, now) > STREAK_GAP_MS) return 0;
  let begin = startOf(sorted[0]!);
  for (const r of sorted.slice(1)) {
    if (begin - endOf(r, now) > STREAK_GAP_MS) break;
    begin = Math.min(begin, startOf(r));
  }
  return now - begin;
}
