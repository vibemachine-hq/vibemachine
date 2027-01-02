/**
 * Scheduler (SPEC §7, task 48): starts runs on its own. Ticks every 15 s and shortly after relevant events (a run
 * ended, tasks or inbox answers changed, a project resumed, config or nodes changed).
 *
 * Each pass:
 *   - off when config `cluster.scheduler` is `off` (or the app was built without a scheduler: tests, `VIBEM_SCHEDULER=0`);
 *   - free slots = `cluster.max_parallel_runs` − active dev/test/merge runs (controllers, chats and design variant runs
 *     do not count);
 *   - candidates = active projects without an active run (one run per project), not cooling down (stall, task 49;
 *     a hook), not held after repeated setup failures (task VM-49; a hook), inside their work windows, whose mode
 *     choice (SPEC §6.2) has work;
 *   - order: projects that used their slice yield (ran ≥ `slice_hours` back to back while others wait), then project
 *     priority (lower first), then least recently run;
 *   - runs kept on a usage limit that could go on now take their turn in the same order, before their project's new
 *     runs (VM-2357);
 *   - each candidate is started through {@link RunService.start} (placement, accounts, per-node `max_runs`); one that
 *     cannot be placed is skipped this pass and reported once per reason, not on every tick.
 *
 * Research and design tasks are dev work (VM-1839): the work slot's dev runs take them. Only design variants (VM-504)
 * keep a slot of their own beside the work slot: per active project (same pause, takeover, cooldown, setup-hold and
 * work-window checks) a dev run starts for each ready variant subtask, with the variant's profile, while fewer than
 * `task_types.design.concurrency` variant runs are active. They do not count against `cluster.max_parallel_runs` and do not
 * make the project busy for its work run.
 */
import { HttpError } from '../errors.js';
import { cycleLine, projectCycles } from '../tasks/cycles.js';
import {
  inWorkWindows,
  isSideMode,
  SIDE_MODES,
  ownerTimeZone,
  resolveConfig,
  type Config,
  type ConfigOverrides,
  type EventEnvelope,
  type Lane,
  type Project,
  type Run,
  type RunStart,
  type PauseState,
  type SchedulerProjectState,
  type SchedulerStatus,
  type SideMode,
  workCycle,
  runProfileKey,
} from '@vibem/shared';
import { isVariantRun, type DesignVariant } from '../tasks/design-variants.js';
import type { Repositories } from '../db/index.js';
import { isKeptWorkRun, type ModeChoice } from '../runs/mode.js';
import type { RunService } from '../runs/service.js';
import { NO_PLACEMENT, placementWaitKey, type WaitStream } from './placement-wait.js';

/** What a paused project waits for (VM-939): only the automatic starts are stopped. */
export const PAUSED_REASON = 'the project is paused: automatic runs stopped; manual runs and active runs continue';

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
/** A run of the work slot: design variant runs have their own (VM-1839, VM-2302). */
const isWorkRun = (r: Run) => WORK_MODES.has(r.mode) && !isVariantRun(r);
/** Unclaimed review tasks per test session before a further parallel one starts (task VM-333). */
export const TASKS_PER_TEST_SESSION = 2;
const ACTIVE_STATUSES = ['queued', 'starting', 'running'] as const;
const TAKEN_OVER_REASON = 'the owner took over a run (release it to continue)';
/** Events after which a pass may find new work or a free slot. */
const TRIGGER =
  /^(run\.ended|task\.|inbox\.(answered|resolved)|project\.(created|resumed|updated)|pause_point\.deleted|config\.changed|service\.recovered|node\.|lane\.|device\.(connected|updated)|test_device\.(online|released|free|created|updated))/;

export interface SchedulerOptions {
  repos: Pick<Repositories, 'projects' | 'runs' | 'config'>;
  runs: Pick<RunService, 'start'>;
  /** Mode choice of SPEC §6.2 for a project (null mode = no work in any mode). */
  selectMode: (project: Project, config: Config) => ModeChoice;
  /**
   * Design variants (VM-504): the ready variant subtasks of a project no run was started for, best first, with their
   * profile (null = the design mode's own); each gets a dev run of its own (VM-1839).
   */
  designVariants?: (project: Project, preview?: boolean) => { task: string; variant: DesignVariant | null }[];
  /** Active runs of the project working on a design variant (VM-1839: dev runs; design runs recorded before). */
  variantRuns?: (project: Project) => number;
  /**
   * Device tasks (VM-2) and GPU tasks (VM-435): the key of the dev task a stream (a lane's ULID, null = the main
   * stream, undefined = a project without lanes) takes next when it requires devices or GPUs, else null. Such a task gets a run of its own (`{task}`), placed
   * on a node with its devices; a run started without it never picks it up (it would not get the devices).
   */
  deviceTask?: (project: Project, lane: string | null, mode?: 'dev' | 'test') => string | null;
  /**
   * Run profiles (VM-1912): the next ready dev task of a stream (a lane's ULID, null = the main stream) whose effective
   * run profile has a key outside `except`, with that key, else null (`tasks/next` with `profile: {except}`). Such a
   * task gets a dev run of its own (`{task}`), started with its profile; runs never mix profiles.
   */
  profileTask?: (
    project: Project,
    lane: string | null,
    except: ReadonlySet<string>,
  ) => { task: string; profile: string } | null;
  /** Until when the account of a run kept on its usage limit is limited (VM-2485), null when it is not (any more). */
  limitedUntil?: (run: Run) => string | null;
  /** Whether any node could take a run now (connected, ready); a pass without one does nothing. */
  hasNodes?: () => boolean;
  /**
   * Parallel lanes (SPEC §17.35, task 475): the project's open lanes and whether a stream (a lane's ULID, null = the
   * main stream) has a dev task now. Without it every project is one stream.
   */
  lanes?: {
    open(projectId: string): Lane[];
    hasDevWork(projectId: string, lane: string | null): boolean;
    /** Why a stream has no dev task now (the `tasks/next` reason, VM-505), shown per stream in the status (VM-184). */
    whyIdle?(projectId: string, lane: string | null): string | null;
  };
  /**
   * Why a new dev run could take no task now (VM-1873, VM-2126): the dev gate of `vibem next` (`devGate`: 409
   * `review_queue_full` at `workflow.max_review_tasks`, `cycle_full` after a closed direct-mode dev phase), else null. While it is set no start path starts a dev run — it would end empty — and the streams
   * show it as their waiting reason. Active runs keep their own tasks.
   */
  cycleFull?: (project: Project) => string | null;
  /**
   * Runs kept on a usage limit (VM-1677) that wait only for a slot (`LimitedSessions.due`, VM-2357): each takes its turn
   * like a start of its project; `resume` answers false when something else holds it (its slot goes to the next).
   */
  kept?: { due(): Run[]; resume(run: Run): Promise<boolean> };
  /** Env hard lock (task 530, `VIBEM_SCHEDULER_LOCK=off`): the variable's name; the scheduler never starts runs. */
  lockedBy?: string | null;
  /** Cooldown end of a project (ms) after stalls (task 49); none when omitted. */
  cooldownUntil?: (project: Project) => number | null;
  /** The error that holds a project's loop after repeated identical setup failures (task VM-49), else null. */
  setupHold?: (project: Project) => string | null;
  /** Why a project's runs are held for missing secrets (task VM-1517), else null. */
  secretsHold?: (project: Project) => string | null;
  /** Why a project's runs wait for an outside service that does not answer (task VM-3123), else null. */
  serviceHold?: (project: Project) => string | null;
  /**
   * Limit pacing (VM-1809): why the project's dev runs are paced — every account they may use is forecast to run out
   * before its window resets (`AccountService.pacing`) — else null. With `limits.pacing` on, one dev run at a time.
   */
  pacing?: (project: Project) => string | null;
  /**
   * Whether merges of the project's ended runs are still in flight: a test session beside dev
   * (`workflow.mode` parallel, tasks VM-183, VM-1608) waits for them, so it starts on a `merge_to` that holds every run ended
   * before it; so does a merge run (task VM-195), whose task the in-flight merge may settle.
   */
  merging?: (projectId: string) => boolean;
  /**
   * Review tasks a further test session could take now (task VM-333: in `review`, held by no active run). With
   * `workflow.max_merge_test_runs` > 1 a further session starts only while at least {@link TASKS_PER_TEST_SESSION} per
   * session wait; without it no further session starts.
   */
  testBacklog?: (projectId: string) => number;
  /** Pending pause points and the one that paused the project (task VM-175), shown in the status. */
  pauseState?: (project: Project) => PauseState | null;
  now?: () => number;
  tickMs?: number;
  eventDelayMs?: number;
  minGapMs?: number;
  log?: (msg: string, data?: Record<string, unknown>) => void;
  /**
   * A project whose runs could not start for {@link stuckAfterMs} for a reason the owner must fix (task VM-117):
   * `raise` once (an inbox item), `resolve` when one of its runs starts again.
   */
  stuck?: { raise(project: Project, reason: string, since: number): void; resolve(project: Project): void };
  /** Default 10 minutes. */
  stuckAfterMs?: number;
  /**
   * Side modes that cannot start (task VM-770): a side mode with ready work whose runs were refused for a reason the
   * owner must fix for {@link stuckAfterMs} — `raise` once per episode; `resolve` when one of its runs starts or no
   * ready task of it is left.
   */
  sideStuck?: {
    raise(project: Project, mode: SideMode, reason: string, since: number): void;
    resolve(project: Project, mode: SideMode, why: string): void;
  };
  /**
   * Ready dev tasks of a stream (a lane's ULID, null = the main stream, undefined = the whole project) held back only by
   * ready subtasks, with each subtask's mode (task VM-770, `TaskService.blockedParents`).
   */
  blockedParents?: (
    project: Project,
    lane?: string | null,
  ) => { parent: string; subtasks: { key: string; mode: string }[] }[];
  /** Why no node could run a mode at all, e.g. "no node allows design runs"; null when one could (task VM-770). */
  modeNowhere?: (mode: string) => string | null;
  /**
   * Stuck placement (task VM-948): ready work of a mode/lane that no node took for `cluster.placement_wait_minutes`,
   * for a reason the VM-117/VM-770 items do not cover — `raise` once per episode with the last refusal; `resolve`
   * when a run of it starts or it no longer waits for a node; `sweep` once after start resolves items of episodes
   * that ended while the master was down (every open one whose key is not in `live`).
   */
  placementWait?: {
    raise(project: Project, stream: WaitStream, reason: string, since: number, forceNode: string | null): void;
    resolve(project: Project, stream: WaitStream, why: string): void;
    sweep?(live: ReadonlySet<string>): void;
  };
}

export interface SchedulerPass {
  /** Why nothing could start, when the pass did not look at projects. */
  skipped?: 'off' | 'busy' | 'full' | 'no_nodes';
  started: { project: string; run: string; mode: string }[];
  /** Runs kept on a usage limit that went on in this pass (VM-2357). */
  resumed?: { project: string; run: string; mode: string }[];
  /** Candidates that could not start this pass, with the reason. */
  refused: { project: string; reason: string }[];
  /** Projects told to yield (slice used up while others wait). */
  yielded: string[];
}

interface Candidate {
  project: Project;
  /** A kept run that waits for a slot (VM-2357): resumed on this turn, nothing is started. */
  kept?: Run;
  /** The chosen mode, for starts without one. */
  mode: string;
  lastRunAt: number;
  yields: boolean;
  /** Runs to start for the project this pass, in order (one without lanes). */
  starts: PlannedStart[];
  /** Dev streams with work beyond the project's dev runs (VM-2301): each takes the slot of a refused dev start. */
  spares: PlannedStart[];
  /**
   * Profile starts again for a slot a waiting run profile left (VM-1961): `planned` = the starts still standing, `waiting`
   * = profiles refused this pass. Also asked before a profile start that follows another start of the pass (VM-2478).
   * Only where the pass planned profile starts at all.
   */
  replan?: (planned: readonly PlannedStart[], waiting: ReadonlySet<string>) => PlannedStart[];
}

/** One run the pass means to start; `profile` = the run profile a dedicated profile start serves (VM-1912). */
interface PlannedStart {
  body: RunStart;
  lane?: Lane | null;
  profile?: string;
}

/** What a planner decided: the starts, the dev streams left without a slot, and why nothing starts. */
interface Plan {
  starts: PlannedStart[];
  spares?: PlannedStart[];
  idle?: string;
}

export class Scheduler {
  private timer: NodeJS.Timeout | undefined;
  private eventTimer: NodeJS.Timeout | undefined;
  private running: Promise<SchedulerPass> | undefined;
  private again = false;
  private lastPassAt = 0;
  /**
   * Last refusal reported per project (and per side mode), so a stuck project is logged once per reason. For a project
   * it is only the log's memory: the status shows {@link passRefused}.
   */
  private readonly reported = new Map<string, string>();
  /** The distinct refusals of each project's last pass (VM-2301): one that stays is not logged again. */
  private readonly lastRefusals = new Map<string, ReadonlySet<string>>();
  /** Owner-fixable refusals per project (task VM-117): since when, and whether the inbox item was raised. */
  private readonly stuckSince = new Map<string, { since: number; reason: string; raised: boolean }>();
  /** Per project the last work pass refused (VM-2309): why, shown in the status; empty after a pass without a free slot. */
  private passRefused = new Map<string, string>();
  /** Per project: the last pass's refusal per dev stream (lane ULID or `main`), shown in the status (VM-184). */
  private streamRefused = new Map<string, Map<string, string>>();
  /** Streams the current work pass did not get to (no slot left, VM-2309), by item key: their episodes go on. */
  private untried = new Set<string>();
  /** Side modes refused for an owner-fixable reason (VM-770), per `<project id>:<mode>`, like {@link stuckSince}. */
  private readonly sideStuckSince = new Map<string, { since: number; reason: string; raised: boolean }>();
  /** `<project id>:<mode>` checked once since start for a stale side item (raised before a restart, VM-770). */
  private readonly sideChecked = new Set<string>();
  /** Stuck placement episodes (VM-948) by item key; `touched` = refused in the current pass. */
  private readonly waits = new Map<
    string,
    { project: Project; stream: WaitStream; since: number; reason: string; raised: boolean; touched: boolean }
  >();
  private waitsSwept = false;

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

  /** The work pass, then the side slots (after it, so a side run never takes a node the work run needed). */
  private async pass(): Promise<SchedulerPass> {
    const result = await this.workPass();
    if (result.skipped === undefined || result.skipped === 'full') await this.sidePass(result);
    // Once both slots noted their waits (VM-2041: a design variant's episode is the side pass's).
    if (result.skipped === undefined) this.sweepWaits();
    return result;
  }

  /**
   * Projects with a run the owner took over (task 81): their loop pauses until the release, also while that run answers
   * a message (VM-2441: `starting`/`running` then, not `idle`).
   */
  private takenOver(): Set<string> {
    const live = [...ACTIVE_STATUSES, 'idle' as const].flatMap((status) => this.opts.repos.runs.list({ status }));
    return new Set(live.filter((r) => r.takeover).map((r) => r.project_id));
  }

  private async workPass(): Promise<SchedulerPass> {
    const result: SchedulerPass = { started: [], refused: [], yielded: [] };
    // Cheap exits first: a pass runs after every task/inbox event, so it must not even resolve the config when it
    // cannot start anything (task 310).
    if (this.opts.lockedBy) return { ...result, skipped: 'off' };
    if (this.opts.hasNodes && !this.opts.hasNodes()) return { ...result, skipped: 'no_nodes' };
    const global = this.globalConfig();
    if (global.cluster.scheduler === 'off') return { ...result, skipped: 'off' };
    const { repos } = this.opts;
    const active = ACTIVE_STATUSES.flatMap((status) => repos.runs.list({ status })).filter((r) => isWorkRun(r));
    let free = global.cluster.max_parallel_runs - active.length;
    const now = this.now;
    // The status shows only what this pass refuses: an older reason may be gone by now (VM-2309).
    this.passRefused = new Map();
    this.streamRefused = new Map();
    this.untried = new Set();
    if (free <= 0) {
      // Slots are taken: projects running past their slice yield (they finish the current run; their next run waits
      // behind the waiting projects, see the ordering below).
      return { ...result, skipped: 'full', yielded: this.yielding(active, now) };
    }
    // First: it also settles which kept runs count as active again below (`stamps.limit_aside`, VM-2328).
    const due = this.opts.kept?.due() ?? [];
    const activeOf = new Map<string, Run[]>();
    const idle = repos.runs.list({ status: 'idle' });
    // A run kept on a usage limit (VM-1677) is the project's active run for its own rules (one stream, direct phases,
    // max_dev_runs, lanes; VM-2035) but holds no cluster slot while it waits; it takes its turn for one below (VM-2357).
    // A pipeline agent step's run (VM-1190) takes a cluster slot but is no run of the project's loop (VM-2036): no task,
    // no stream, no test phase.
    for (const r of [...active, ...idle.filter((r) => isKeptWorkRun(r) && !isVariantRun(r))]) {
      if (r.pipeline_step) continue;
      activeOf.set(r.project_id, [...(activeOf.get(r.project_id) ?? []), r]);
    }
    const takenOver = this.takenOver();

    const candidates: Candidate[] = [];
    for (const project of repos.projects.list()) {
      // Workshops are chat-first: the loop never starts runs for them (SPEC §17.34, task 328).
      if (project.status !== 'active' || project.kind === 'workshop' || takenOver.has(project.id)) continue;
      const running = activeOf.get(project.id) ?? [];
      const lanes = this.opts.lanes?.open(project.id) ?? [];
      const config = this.projectConfig(project);
      const concurrent = workCycle(config).testsBeside;
      const testing = running.some((r) => r.mode === 'test');
      // Test sessions run exclusively by default (SPEC §17.35): beside one only further test sessions start
      // (`workflow.max_merge_test_runs`, task VM-333).
      const testsOnly = !concurrent && testing;
      // One stream: busy — unless automatic parallelism (VM-1644) lets more dev runs join the active ones.
      const auto = workCycle(config).auto;
      const allDev = running.every((r) => r.mode === 'dev');
      if (!concurrent && !testing && lanes.length === 0 && running.length > 0 && !(auto && allDev)) continue;
      const cooldown = this.opts.cooldownUntil?.(project) ?? null;
      if (cooldown !== null && cooldown > now) continue;
      if (this.opts.setupHold?.(project)) continue;
      if (this.opts.secretsHold?.(project)) continue;
      if (this.opts.serviceHold?.(project)) continue;
      const tz = ownerTimeZone(config.schedule.timezone);
      if (!inWorkWindows(now, config.schedule.work_windows, tz)) continue;
      if (testsOnly) {
        const more = this.moreTestSessions(project, config, running, 0);
        if (more === 0) continue;
        const runs = repos.runs.list({ project_id: project.id }).filter(isWorkRun);
        candidates.push({
          project,
          mode: 'test',
          lastRunAt: lastRunAt(runs),
          yields: streakMs(runs, now) >= config.cluster.slice_hours * 3_600_000,
          starts: this.testStarts(more, lanes),
          spares: [],
        });
        continue;
      }
      const choice = this.opts.selectMode(project, config);
      const mode = choice.mode;
      if (mode === null) continue;
      let starts: PlannedStart[] = [{ body: {} }];
      let spares: PlannedStart[] = [];
      if (concurrent) {
        const planned = this.parallelStarts(project, config, choice, lanes, running);
        starts = planned.starts;
        spares = planned.spares ?? [];
        if (planned.idle) this.refuse(result, project, planned.idle);
      } else if (choice.phase) {
        // workflow.mode direct (VM-1785): the phase decides; dev, merge and test never overlap.
        const planned = this.directStarts(project, choice, lanes, running, workCycle(config).devRuns);
        starts = planned.starts;
        spares = planned.spares ?? [];
        if (planned.idle) this.refuse(result, project, planned.idle);
      } else if (lanes.length > 0 || auto) {
        const planned = this.laneStarts(project, config, choice, lanes, running);
        starts = planned.starts;
        spares = planned.spares ?? [];
        if (planned.idle) this.refuse(result, project, planned.idle);
      }
      // A merge run waits while merges of ended runs are in flight (VM-195): the one that just ended may have merged the
      // branch, which settles its merge task — another merge run would find nothing to do.
      // A test session waits too (VM-1141): started before the ended dev run's branch is in merge_to, it would check
      // out the old merge_to and reject the work it was meant to verify.
      // Every merge/test start counts, also the "verify instead" fallback of a dev choice (VM-2038).
      const mergeOrTest = (st: Candidate['starts'][number]) => {
        const m = st.body.mode ?? mode;
        return m === 'merge' || m === 'test';
      };
      if (starts.some(mergeOrTest) && this.opts.merging?.(project.id)) {
        starts = starts.filter((st) => !mergeOrTest(st));
      }
      // A test session starting now may bring parallel ones (task VM-333) when enough review tasks wait for them.
      if (!concurrent && mode === 'test' && starts.length > 0) {
        starts = [...starts, ...this.testStarts(this.moreTestSessions(project, config, running, 1), lanes)];
      }
      // The work cycle gate (VM-1873): no dev run starts that `vibem next` would answer `cycle_full`.
      if (starts.some((st) => (st.body.mode ?? mode) === 'dev')) {
        const gate = this.cycleGate(project);
        if (gate) {
          starts = starts.filter((st) => (st.body.mode ?? mode) !== 'dev');
          spares = [];
          if (starts.length === 0) this.refuse(result, project, gate);
        }
      }
      // Run profiles (VM-1912): a ready task whose profile no active dev run has gets a dev run of its own, within the
      // project's dev runs — dev chosen (or workflow.mode parallel), never beside a merge/test phase in direct mode nor
      // beside a planned test session outside parallel mode (VM-2038: the "verify instead" fallback runs alone).
      const profiles =
        !!this.opts.profileTask &&
        (mode === 'dev' || concurrent) &&
        !(choice.phase && running.some((r) => r.mode !== 'dev')) &&
        !(!concurrent && starts.some(mergeOrTest)) &&
        !this.cycleGate(project);
      if (profiles) {
        if (!concurrent && !choice.phase && lanes.length === 0 && !auto && mode === 'dev') {
          // One stream (legacy single-run loop): a plain start only when plain work is left.
          if (this.opts.lanes && !this.opts.lanes.hasDevWork(project.id, null)) starts = [];
        }
        starts = [...starts, ...this.profileStarts(project, config, mode, lanes, running, starts)];
      }
      // Limit pacing (VM-1809): near an account window's limit only one dev run at a time.
      if (config.limits.pacing && this.opts.pacing && starts.some((st) => (st.body.mode ?? mode) === 'dev')) {
        const paced = this.opts.pacing(project);
        if (paced) {
          let room = Math.max(0, 1 - running.filter((r) => r.mode === 'dev').length);
          const held: PlannedStart[] = [];
          starts = starts.filter((st) => {
            if ((st.body.mode ?? mode) !== 'dev' || room-- > 0) return true;
            held.push(st);
            return false;
          });
          spares = [...held, ...spares];
          if (held.length > 0) this.refuse(result, project, `${paced}: one dev run at a time`);
        }
      }
      if (starts.length === 0) continue;
      if (this.opts.deviceTask) {
        // One run per hardware task: parallel test sessions of a pass must not all start for the same one.
        const taken = new Set<string>();
        const assign = (st: PlannedStart) => {
          const out = this.withDeviceTask(project, mode, st);
          if (out === st || !out.body.task) return st;
          if (taken.has(out.body.task)) return st;
          taken.add(out.body.task);
          return out;
        };
        starts = starts.map(assign);
        spares = spares.map(assign);
      }
      const runs = repos.runs.list({ project_id: project.id }).filter(isWorkRun);
      candidates.push({
        project,
        mode,
        lastRunAt: lastRunAt(runs),
        yields: streakMs(runs, now) >= config.cluster.slice_hours * 3_600_000,
        starts,
        spares,
        ...(profiles
          ? {
              replan: (planned: readonly PlannedStart[], waiting: ReadonlySet<string>) =>
                this.profileStarts(project, config, mode, lanes, running, planned, waiting),
            }
          : {}),
      });
    }
    for (const kept of due) {
      const project = repos.projects.get(kept.project_id);
      if (!project) continue;
      const runs = repos.runs.list({ project_id: project.id }).filter(isWorkRun);
      candidates.push({
        project,
        kept,
        mode: kept.mode,
        lastRunAt: lastRunAt(runs),
        yields: streakMs(runs, now) >= this.projectConfig(project).cluster.slice_hours * 3_600_000,
        starts: [],
        spares: [],
      });
    }
    if (candidates.length === 0) {
      this.settleWaits(false);
      return result;
    }
    // A project that used its slice goes last only when someone else is waiting.
    const others = candidates.filter((c) => !c.yields).length > 0;
    candidates.sort(
      (a, b) =>
        Number(others && a.yields) - Number(others && b.yields) ||
        a.project.priority - b.project.priority ||
        a.lastRunAt - b.lastRunAt ||
        a.project.id.localeCompare(b.project.id) ||
        Number(!a.kept) - Number(!b.kept),
    );
    for (const c of candidates) {
      if (c.kept) {
        // A design variant's run takes no cluster slot (VM-2302).
        const slots = isVariantRun(c.kept) ? 0 : 1;
        if (free < slots || !(await this.opts.kept!.resume(c.kept))) continue;
        free -= slots;
        (result.resumed ??= []).push({ project: c.project.slug, run: c.kept.id, mode: c.mode });
        continue;
      }
      const waiting = new Set<string>();
      const refusedStarts = new Set<PlannedStart>();
      const reasons = new Set<string>();
      let started = false;
      let ownerStuck = false;
      /** Refused placements of this pass by what they were for (VM-2301): an equal start would be refused the same. */
      const refusedFor = new Map<string, { err: unknown; limit: boolean }>();
      const isDev = (st: PlannedStart) => (st.body.mode ?? c.mode) === 'dev';
      /** A lane's or the main stream's dev start, for the status: only where the project names streams. */
      const noteStream = (st: PlannedStart, reason: string) => {
        const refused = this.streamRefused.get(c.project.id) ?? new Map<string, string>();
        refused.set(st.lane?.id ?? 'main', reason);
        this.streamRefused.set(c.project.id, refused);
      };
      /** The slot of a refused dev start goes to the next stream that could be placed differently. */
      const useSpare = (st: PlannedStart) => {
        if (!isDev(st)) return;
        const lanesTaken = new Set(
          c.starts.filter((x) => isDev(x) && x.lane && !refusedStarts.has(x)).map((x) => x.lane!.id),
        );
        const at = c.spares.findIndex(
          (x) => !refusedFor.has(placementOf(c.mode, x)) && !(x.lane && lanesTaken.has(x.lane.id)),
        );
        if (at >= 0) c.starts.push(...c.spares.splice(at, 1));
      };
      // Replacements are appended while the loop runs (VM-1961, VM-2301): the array iterator visits them too.
      const tried = new Set<PlannedStart>();
      for (const st of c.starts) {
        if (free <= 0) break;
        tried.add(st);
        const stream = streamOf(c.mode, st);
        const laneStream = st.lane !== undefined && (st.body.mode ?? 'dev') === 'dev';
        const same = refusedFor.get(placementOf(c.mode, st));
        if (same) {
          refusedStarts.add(st);
          if (laneStream) noteStream(st, same.err instanceof Error ? same.err.message : String(same.err));
          this.noteWait(c.project, stream, same.err, same.limit);
          useSpare(st);
          continue;
        }
        // Planned before the pass's other runs had their tasks (VM-2478): one linked to or overlapping theirs waits, and
        // the slot goes to the next profile task that may run beside them.
        if (started && st.profile && !st.lane && c.replan) {
          const now = c.replan(
            c.starts.filter((x) => x !== st && !refusedStarts.has(x)),
            waiting,
          );
          if (!now.some((x) => x.body.task === st.body.task)) {
            refusedStarts.add(st);
            if (now[0]) c.starts.push(now[0]);
            else useSpare(st);
            continue;
          }
        }
        let failed = false;
        try {
          const run = await this.opts.runs.start(c.project, st.body, 'scheduler', {
            nodeCaps: true,
            ...(st.lane !== undefined ? { lane: st.lane } : {}),
          });
          if (run.status === 'failed') {
            failed = true;
            throw new Error(run.reason ?? 'run failed to start');
          }
          free -= 1;
          started = true;
          this.waitEnded(c.project, streamOf(run.mode, st), `a ${run.mode} run started`);
          result.started.push({ project: c.project.slug, run: run.id, mode: run.mode });
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          refusedStarts.add(st);
          // A lane stream refused for a node's run limit while the project runs elsewhere would wait silently for
          // ever: the owner raises the limit or closes the lane (VM-184).
          if (laneStream) noteStream(st, reason);
          const limit = laneStream && RUN_LIMIT.test(reason);
          if (!reasons.has(reason)) {
            result.refused.push({ project: c.project.slug, reason });
            if (!ownerStuck && (limit || ownerFixable(reason))) {
              ownerStuck = true;
              this.noteStuck(c.project, reason);
            }
            if (reasons.size === 0) {
              this.reported.set(c.project.id, reason);
              this.passRefused.set(c.project.id, reason);
            }
            if (!this.lastRefusals.get(c.project.id)?.has(reason)) {
              this.opts.log?.('scheduler could not start a run', { project: c.project.slug, reason });
            }
            reasons.add(reason);
          }
          // A task waiting for its run profile's account (VM-1911) holds back only itself: the other starts go on, and
          // the slot it would have taken goes to another profile's ready task in this pass (VM-1961).
          if ((err as { details?: { reason?: unknown } }).details?.reason === 'run_profile_wait') {
            if (st.profile) waiting.add(st.profile);
            const next =
              c
                .replan?.(
                  c.starts.filter((x) => !refusedStarts.has(x)),
                  waiting,
                )
                .slice(0, 1) ?? [];
            if (next.length) c.starts.push(...next);
            else useSpare(st);
            continue;
          }
          this.noteWait(c.project, stream, err, limit);
          // A run that was created and failed at once, or an unexpected error: the project's turn ends, so that a
          // broken node does not collect a failed run per stream in every pass.
          if (failed || !(NO_PLACEMENT.test(reason) || err instanceof HttpError)) break;
          // What a start needs depends on its mode, the node a lane names, its model and task (VM-2301): starts that
          // share them all wait too, the others go on.
          refusedFor.set(placementOf(c.mode, st), { err, limit });
          useSpare(st);
        }
      }
      // No slot left, or the turn ended early: what was not tried may still wait for a node (VM-2309). With slots left, a
      // spare waits for one of the project's dev runs instead.
      for (const st of free <= 0 ? [...c.starts, ...c.spares] : c.starts) {
        if (!tried.has(st)) this.untried.add(placementWaitKey(c.project.id, streamOf(c.mode, st)));
      }
      // The owner's item stays while a stream is refused for a reason only they can fix, also beside started runs.
      if (!ownerStuck && (started || reasons.size)) this.unstuck(c.project, started);
      if (started && !reasons.size) {
        this.reported.delete(c.project.id);
        this.passRefused.delete(c.project.id);
      }
      if (reasons.size) this.lastRefusals.set(c.project.id, reasons);
      else this.lastRefusals.delete(c.project.id);
    }
    this.settleWaits(false);
    return result;
  }

  /**
   * A refusal of a stream's run (VM-948): a placement refusal (`no node can take the run`) that the VM-117/VM-770
   * items do not report opens or continues its episode; past `cluster.placement_wait_minutes` the item is raised.
   */
  private noteWait(project: Project, stream: WaitStream, err: unknown, coveredByStuck = false): void {
    const message = err instanceof Error ? err.message : String(err);
    if (!NO_PLACEMENT.test(message) || ownerFixable(message) || coveredByStuck) return;
    const key = placementWaitKey(project.id, stream);
    const now = this.now;
    const cur = this.waits.get(key) ?? { project, stream, since: now, reason: message, raised: false, touched: true };
    cur.reason = message;
    cur.touched = true;
    cur.project = project;
    this.waits.set(key, cur);
    const after = this.projectConfig(project).cluster.placement_wait_minutes * 60_000;
    if (cur.raised || now - cur.since < after) return;
    cur.raised = true;
    const details = (err as { details?: { force_node?: unknown } }).details;
    const forceNode = typeof details?.force_node === 'string' ? details.force_node : null;
    try {
      this.opts.placementWait?.raise(project, stream, message, cur.since, forceNode);
    } catch (e) {
      this.opts.log?.('raising the placement-wait item failed', { project: project.slug, error: String(e) });
    }
  }

  /** The owner applied a fix of the item (VM-948): a stream still stuck starts a new episode and raises again. */
  forgetWait(key: string): void {
    this.waits.delete(key);
  }

  /** A run of the stream started (VM-948): its episode ends; the item resolves (also one raised before a restart). */
  private waitEnded(project: Project, stream: WaitStream, why: string): void {
    const key = placementWaitKey(project.id, stream);
    this.waits.delete(key);
    try {
      this.opts.placementWait?.resolve(project, stream, why);
    } catch (e) {
      this.opts.log?.('resolving the placement-wait item failed', { project: project.slug, error: String(e) });
    }
  }

  /**
   * End of a pass (VM-948): episodes of the pass's slot (work or side modes) that were not refused in it end — their
   * work is gone, it waits for something else than a node now, or a run of it is active; a raised item resolves. Those
   * of streams the pass did not try because the slots ran out go on (VM-2309).
   */
  private settleWaits(side: boolean): void {
    for (const [key, w] of this.waits) {
      if (isSideMode(w.stream.mode) !== side) continue;
      if (w.touched) {
        w.touched = false;
        continue;
      }
      if (!side && this.untried.has(key)) continue;
      this.waits.delete(key);
      if (w.raised) this.waitEnded(w.project, w.stream, 'the work no longer waits for a node');
    }
  }

  /**
   * Once after start, after a full pass of both slots (VM-948, VM-2041): items whose episode ended while the master was
   * down resolve; those of every stream still waiting (work and side) stay. A pass that left streams untried cannot tell
   * (VM-2309): a later one sweeps.
   */
  private sweepWaits(): void {
    if (this.waitsSwept || this.untried.size > 0 || !this.opts.placementWait?.sweep) return;
    this.waitsSwept = true;
    try {
      this.opts.placementWait.sweep(new Set(this.waits.keys()));
    } catch (e) {
      this.opts.log?.('sweeping placement-wait items failed', { error: String(e) });
    }
  }

  /**
   * A dev start for its stream's next task when it requires devices (VM-2) or GPUs (VM-435); a test start for a review
   * task that requires them and can get them now (VM-502: a test session started without it never gets the hardware);
   * else unchanged.
   */
  private withDeviceTask(project: Project, mode: string, st: Candidate['starts'][number]): Candidate['starts'][number] {
    const m = st.body.mode ?? mode;
    if ((m !== 'dev' && m !== 'test') || st.body.task) return st;
    // A start without a lane (a project without lanes) is the main stream too (VM-2024): `null` keeps the main-stream
    // filters of `tasks/next` (VM-1644's parallel overlap guard, run profiles) on the device question.
    const key = this.opts.deviceTask!(project, st.lane?.id ?? null, m);
    return key ? { ...st, body: { ...st.body, task: key } } : st;
  }

  /** The design variant slot (VM-504, VM-1839): a dev run per ready variant of every project; see the class comment. */
  private async sidePass(result: SchedulerPass): Promise<void> {
    if (!this.opts.designVariants) return;
    const { repos } = this.opts;
    const now = this.now;
    const takenOver = this.takenOver();
    for (const project of repos.projects.list()) {
      if (project.status !== 'active' || project.kind === 'workshop' || takenOver.has(project.id)) continue;
      const config = this.projectConfig(project);
      const cooldown = this.opts.cooldownUntil?.(project) ?? null;
      if (cooldown !== null && cooldown > now) continue;
      if (this.opts.setupHold?.(project)) continue;
      if (this.opts.secretsHold?.(project)) continue;
      if (this.opts.serviceHold?.(project)) continue;
      if (!inWorkWindows(now, config.schedule.work_windows, ownerTimeZone(config.schedule.timezone))) continue;
      // A run per variant subtask, with the variant's profile, while slots allow — in parallel with enough
      // `concurrency`, else one after another.
      const variants = this.opts.designVariants(project);
      let running = variants.length ? (this.opts.variantRuns?.(project) ?? 0) : 0;
      for (const v of variants) {
        if (running >= config.task_types.design.concurrency) break;
        // A refused variant (e.g. its account is limited) waits; the others still start.
        if (await this.startSide(result, project, 'design', { mode: 'dev', task: v.task }, v.variant)) running++;
      }
      if (!variants.length) this.sideUnstuck(project, 'design', 'no design variant is left to start', false);
    }
    this.settleWaits(true);
  }

  /** Starts one side run; a refusal is reported once per reason. Whether it started. */
  private async startSide(
    result: SchedulerPass,
    project: Project,
    mode: SideMode,
    body: { mode: 'dev'; task: string },
    variant: DesignVariant | null,
  ): Promise<boolean> {
    try {
      const run = await this.opts.runs.start(project, body, 'scheduler', {
        nodeCaps: true,
        ...(variant ? { variant } : {}),
      });
      if (run.status === 'failed') throw new Error(run.reason ?? 'run failed to start');
      result.started.push({ project: project.slug, run: run.id, mode: run.mode });
      this.reported.delete(`${project.id}:${mode}`);
      this.sideUnstuck(project, mode, `a ${mode} variant run started`, true);
      this.waitEnded(project, { mode }, `a ${mode} variant run started`);
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const reason = `${mode} variant run for ${body.task}: ${message}`;
      result.refused.push({ project: project.slug, reason });
      this.noteWait(project, { mode }, err);
      const key = `${project.id}:${mode}`;
      if (ownerFixable(message)) {
        const now = this.now;
        const cur = this.sideStuckSince.get(key) ?? { since: now, reason, raised: false };
        cur.reason = reason;
        this.sideStuckSince.set(key, cur);
        if (!cur.raised && now - cur.since >= (this.opts.stuckAfterMs ?? STUCK_AFTER_MS)) {
          cur.raised = true;
          try {
            this.opts.sideStuck?.raise(project, mode, reason, cur.since);
          } catch (e) {
            this.opts.log?.('raising the side-mode placement item failed', { project: project.slug, error: String(e) });
          }
        }
      } else this.sideStuckSince.delete(key);
      if (this.reported.get(key) !== reason) {
        this.reported.set(key, reason);
        this.opts.log?.('scheduler could not start a side run', { project: project.slug, mode, reason });
      }
      return false;
    }
  }

  /**
   * A side mode's episode ends (VM-770): forget it; its item resolves on a start always (also one raised before a
   * restart), when its work is gone only for a known episode or once after start.
   */
  private sideUnstuck(project: Project, mode: SideMode, why: string, always: boolean): void {
    const key = `${project.id}:${mode}`;
    const known = this.sideStuckSince.delete(key);
    const first = !this.sideChecked.has(key);
    this.sideChecked.add(key);
    if (!always && !known && !first) return;
    try {
      this.opts.sideStuck?.resolve(project, mode, why);
    } catch (err) {
      this.opts.log?.('resolving the side-mode placement item failed', { project: project.slug, error: String(err) });
    }
  }

  /**
   * Why a mode of the project cannot run now (VM-770): no node allows it at all, else the last owner-fixable refusal
   * of its side slot or (dev) of the work slot; null when nothing says so.
   */
  private modeBlocked(project: Project, mode: string): string | null {
    // Design variants run as dev runs (VM-1839).
    const nowhere = this.opts.modeNowhere?.(isSideMode(mode) ? 'dev' : mode) ?? null;
    if (nowhere) return nowhere;
    if (isSideMode(mode)) {
      const refused = this.reported.get(`${project.id}:${mode}`);
      if (refused && ownerFixable(refused)) {
        return refused.replace(new RegExp(`^${mode} (?:variant )?run(?: for \\S+)?: `), '');
      }
      return null;
    }
    const stuck = this.stuckSince.get(project.id);
    return mode === 'dev' && stuck ? stuck.reason : null;
  }

  /**
   * "VM-425 waits for VM-712 (design), and no node allows design runs" (VM-770): the stream's parents whose ready
   * subtasks run in a mode that cannot run; null when none.
   */
  private blockedText(project: Project, lane?: string | null): string | null {
    const parts: string[] = [];
    for (const { parent, subtasks } of this.opts.blockedParents?.(project, lane) ?? []) {
      for (const sub of subtasks) {
        const why = this.modeBlocked(project, sub.mode);
        if (why) parts.push(`${parent} waits for ${sub.key} (${sub.mode}), and ${why}`);
      }
    }
    if (!parts.length) return null;
    return parts.slice(0, 3).join('; ') + (parts.length > 3 ? `; ${parts.length - 3} more` : '');
  }

  /** Design variants of the project that cannot start (VM-770), e.g. "design: no node allows dev runs". */
  private sideBlocked(project: Project): string[] {
    if (!this.opts.designVariants?.(project, true).length) return [];
    const why = this.modeBlocked(project, 'design');
    return why ? [`ready design variants cannot start: ${why}`] : [];
  }

  /**
   * Why runs start or not (task 530, `GET /scheduler`): the global state and, per project the loop serves, whether a
   * run is active, would start on the next pass, or why it waits. Read-only: the same checks as a pass, no start.
   */
  status(): SchedulerStatus {
    const global = this.globalConfig();
    const setting = global.cluster.scheduler;
    const hasNodes = this.opts.hasNodes ? this.opts.hasNodes() : true;
    const off = this.opts.lockedBy
      ? `locked off by the environment (${this.opts.lockedBy})`
      : setting === 'off'
        ? 'the scheduler is off — runs start only manually'
        : null;
    const { repos } = this.opts;
    const active = ACTIVE_STATUSES.flatMap((status) => repos.runs.list({ status })).filter((r) => isWorkRun(r));
    // Kept on a usage limit: no slot, but the project's active runs for its own rules, as in workPass (VM-2485).
    const keptRuns = repos.runs
      .list({ status: 'idle' })
      .filter((r) => isKeptWorkRun(r) && !isVariantRun(r) && !r.pipeline_step);
    const takenOver = this.takenOver();
    const now = this.now;
    const full = active.length >= global.cluster.max_parallel_runs;
    const projects: SchedulerStatus['projects'] = [];
    for (const project of repos.projects.list()) {
      if (project.internal || project.kind === 'workshop' || ['archived', 'deleted', 'done'].includes(project.status)) {
        continue;
      }
      const pause = this.opts.pauseState?.(project) ?? null;
      // A draining project (pause after cycle, VM-945) says so: no new tasks, it pauses when the cycle ends.
      const drain =
        pause?.draining && project.status === 'active'
          ? ` — draining (pause after cycle): no new tasks; pauses when ${
              pause.draining.waiting.length
                ? `these end: ${pause.draining.waiting.slice(0, 5).join('; ')}`
                : 'the cycle ends'
            }`
          : '';
      // The work cycles (VM-1607), one line.
      const cycle = cycleLine(projectCycles(this.opts.repos as never, project.id));
      const entry = (state: SchedulerProjectState, reason: string) =>
        projects.push({
          project_id: project.id,
          slug: project.slug,
          state,
          reason: reason + drain,
          ...(pause ? { pause } : {}),
          ...(cycle ? { cycle } : {}),
        });
      const running = active.filter((r) => r.project_id === project.id);
      const kept = keptRuns.filter((r) => r.project_id === project.id);
      const own = [...running, ...kept];
      const keptText = kept.map((r) => this.keptLine(r)).join('; ');
      const keptNote = keptText && `; ${keptText}`;
      if (running.length > 0) {
        const tests = running.filter((r) => r.mode === 'test').length;
        const beside =
          tests > 0 && running.some((r) => r.mode !== 'test') && workCycle(this.projectConfig(project)).testsBeside;
        // What runs, grouped per mode (VM-423): the state already says "running", so the reason does not repeat
        // it, and two runs of one mode read "2 dev runs", not "dev run, dev run". Parallel test sessions (task
        // VM-333) read as one group: "2 test sessions, dev run".
        const perMode = new Map<string, number>();
        for (const r of running) perMode.set(r.mode, (perMode.get(r.mode) ?? 0) + 1);
        const parts = [...perMode].map(([mode, n]) =>
          n === 1 ? `${mode} run` : mode === 'test' ? `${n} test sessions` : `${n} ${mode} runs`,
        );
        const testAt = parts.findIndex((p) => p.endsWith('test sessions'));
        if (testAt > 0) parts.unshift(...parts.splice(testAt, 1));
        // A paused project's runs go on (VM-939): the line says so, since nothing else starts by itself. The same while
        // the owner has a run (VM-2441).
        const held = project.status === 'paused' ? PAUSED_REASON : takenOver.has(project.id) ? TAKEN_OVER_REASON : null;
        entry(
          'running',
          parts.join(', ') +
            (beside ? ' — test running beside dev (workflow.mode parallel)' : '') +
            keptNote +
            (held ? ` — ${held}` : ''),
        );
        if (tests > 0) projects[projects.length - 1]!.test_sessions = tests;
        if (!held) this.addWaits(projects[projects.length - 1]!, project, own, { off, hasNodes, full });
        continue;
      }
      if (project.status === 'paused') {
        entry(
          'waiting',
          pause?.paused_by
            ? `the project is paused — pause point reached: ${pause.paused_by}: automatic runs stopped; manual runs and ` +
                'active runs continue (resume to continue)'
            : PAUSED_REASON,
        );
        continue;
      }
      if (takenOver.has(project.id)) {
        // Its kept runs wait for the release too, whatever their limit says (VM-2952).
        entry('waiting', TAKEN_OVER_REASON + keptNote);
        continue;
      }
      if (off) {
        entry('waiting', off);
        continue;
      }
      if (!hasNodes) {
        entry('waiting', 'no node is connected');
        continue;
      }
      const config = this.projectConfig(project);
      const cooldown = this.opts.cooldownUntil?.(project) ?? null;
      if (cooldown !== null && cooldown > now) {
        entry('waiting', `cooling down until ${new Date(cooldown).toISOString()} (stalls or budget)`);
        continue;
      }
      const needs = this.opts.secretsHold?.(project) ?? this.opts.serviceHold?.(project);
      if (needs) {
        entry('waiting', needs);
        continue;
      }
      const held = this.opts.setupHold?.(project);
      if (held) {
        entry(
          'waiting',
          `waiting after setup failure: ${held.slice(0, 300)} — fix it, then answer the inbox item or resume the project`,
        );
        continue;
      }
      if (!inWorkWindows(now, config.schedule.work_windows, ownerTimeZone(config.schedule.timezone))) {
        entry('waiting', 'outside its work windows');
        continue;
      }
      const choice = this.opts.selectMode(project, config);
      if (choice.mode === null) {
        // Not "no work" when work waits on a mode no node can run (VM-770).
        const blocked = [this.blockedText(project), ...this.sideBlocked(project)].filter((b): b is string => !!b);
        // Dev work held by a full review queue (VM-2126) waits, it is not idle.
        const gate = choice.inputs?.dev_work ? this.cycleGate(project) : null;
        if (blocked.length) entry('waiting', blocked.join('; ') + keptNote);
        else if (gate) entry('waiting', gate + keptNote);
        else if (keptText) entry('waiting', keptText);
        else entry('idle', choice.reason);
        this.addStreams(projects[projects.length - 1]!, project, config, choice, own, full);
        continue;
      }
      // Dev chosen while the work cycle is full (VM-1873): no dev run starts until the test pass frees it.
      const gate = choice.mode === 'dev' ? this.cycleGate(project) : null;
      if (gate) {
        entry('waiting', gate + keptNote);
        this.addStreams(projects[projects.length - 1]!, project, config, choice, own, full);
        continue;
      }
      // A kept run holds the project's stream or its last dev run: no pass starts anything beside it (VM-2485).
      if (keptText && !this.startsBeside(project, config, choice, own)) {
        const waits = this.waitsOf(project, config, choice, own);
        entry('waiting', [keptText, ...waits].join('; '));
        if (waits.length) projects[projects.length - 1]!.waits = waits;
        this.addStreams(projects[projects.length - 1]!, project, config, choice, own, full);
        continue;
      }
      // The free slot first: while the cluster is full no pass tries the project, so a refusal may be out of date.
      const refused = this.passRefused.get(project.id);
      const stuck = this.stuckSince.get(project.id);
      if (full) entry('waiting', `${choice.mode} run waits for a free slot (max_parallel_runs)${keptNote}`);
      else if (refused) {
        entry('waiting', `${choice.mode} run cannot start: ${refused}${keptNote}`);
        if (stuck) {
          projects[projects.length - 1]!.cannot_start = {
            reason: stuck.reason,
            since: new Date(stuck.since).toISOString(),
          };
        }
      } else {
        const waits = this.waitsOf(project, config, choice, own);
        if (waits.some((w) => w.startsWith(`${choice.mode} waits:`))) entry('waiting', waits.join('; ') + keptNote);
        else entry('ready', `${choice.mode} run starts on the next pass (${choice.reason})${keptNote}`);
        if (waits.length) projects[projects.length - 1]!.waits = waits;
      }
      this.addStreams(projects[projects.length - 1]!, project, config, choice, own, full);
    }
    // The side slots (VM-224): their own state beside the work slot's.
    const byId = new Map(repos.projects.list().map((p) => [p.id, p]));
    const sideActive = ACTIVE_STATUSES.flatMap((status) => repos.runs.list({ status })).filter((r) =>
      isSideMode(r.mode),
    );
    for (const entry of projects) {
      const project = byId.get(entry.project_id);
      const side = project ? this.sideStatus(project, sideActive, { off, hasNodes, takenOver }) : [];
      if (side.length) entry.side = side;
    }
    return {
      enabled: off === null,
      setting,
      locked_by: this.opts.lockedBy ?? null,
      reason: off ?? (hasNodes ? null : 'no node is connected'),
      projects,
    };
  }

  /** A run kept on its usage limit, for the status: `dev run 3KQ9ZX waits for its usage limit until …` (VM-2485). */
  private keptLine(run: Run): string {
    const until = this.opts.limitedUntil?.(run) ?? null;
    return `${runRef(run)} ${until ? `waits for its usage limit until ${until}` : 'waits to resume after its usage limit'}`;
  }

  /** Whether the next pass would start anything beside the project's `running` runs: {@link workPass}'s rules. */
  private startsBeside(project: Project, config: Config, choice: ModeChoice, running: readonly Run[]): boolean {
    const lanes = this.opts.lanes?.open(project.id) ?? [];
    const { testsBeside: concurrent, auto } = workCycle(config);
    if (!concurrent) {
      if (running.some((r) => r.mode === 'test')) return this.moreTestSessions(project, config, running, 0) > 0;
      if (lanes.length === 0 && !(auto && running.every((r) => r.mode === 'dev'))) return false;
    }
    const plan = concurrent
      ? this.parallelStarts(project, config, choice, lanes, running)
      : choice.phase
        ? this.directStarts(project, choice, lanes, running, workCycle(config).devRuns)
        : this.laneStarts(project, config, choice, lanes, running);
    if (plan.starts.length > 0) return true;
    const profiles =
      !!this.opts.profileTask &&
      (choice.mode === 'dev' || concurrent) &&
      !(choice.phase && running.some((r) => r.mode !== 'dev')) &&
      !this.cycleGate(project);
    return profiles && this.profileStarts(project, config, choice.mode!, lanes, running, []).length > 0;
  }

  /** The wait reasons of a project with active runs (VM-506): appended to its reason and listed in `waits`. */
  private addWaits(
    entry: SchedulerStatus['projects'][number],
    project: Project,
    running: readonly Run[],
    ctx: { off: string | null; hasNodes: boolean; full: boolean },
  ): void {
    if (project.status !== 'active' || ctx.off || !ctx.hasNodes) return;
    const config = this.projectConfig(project);
    const choice = this.opts.selectMode(project, config);
    this.addStreams(entry, project, config, choice, running, ctx.full);
    if (choice.mode === null) return;
    const waits = this.waitsOf(project, config, choice, running);
    if (waits.length === 0) return;
    entry.reason += `; ${waits.join('; ')}`;
    entry.waits = waits;
  }

  /**
   * Per stream of a project with open lanes (VM-184): each lane and the main stream — its dev run running, or why it
   * does not start (paused, no dev task and why, the last pass's refusal, `workflow.max_dev_runs`, a free slot, a test
   * session running alone, a due test or a pending merge), else that it starts on the next pass. Mirrors laneStarts /
   * directStarts / parallelStarts.
   */
  private addStreams(
    entry: SchedulerStatus['projects'][number],
    project: Project,
    config: Config,
    choice: ModeChoice,
    running: readonly Run[],
    full: boolean,
  ): void {
    const lanes = this.opts.lanes?.open(project.id) ?? [];
    // Automatic parallelism (VM-1644): the main stream is the auto stream, shown also without lanes.
    const auto = workCycle(config).auto;
    if ((lanes.length === 0 && !auto) || !this.opts.lanes) return;
    const concurrent = workCycle(config).testsBeside;
    const devRuns = running.filter((r) => r.mode === 'dev');
    const testing = running.some((r) => r.mode === 'test');
    const refused = this.streamRefused.get(project.id);
    const gate = this.cycleGate(project);
    const streams: NonNullable<SchedulerStatus['projects'][number]['streams']> = [];
    for (const lane of [...lanes, null]) {
      const id = lane?.id ?? null;
      const push = (state: SchedulerProjectState, reason: string) =>
        streams.push({ stream: lane?.key ?? (auto ? 'auto' : 'main'), lane_id: id, state, reason });
      const own = running.filter((r) => r.lane_id === id && (r.mode === 'dev' || (id === null && r.mode === 'merge')));
      for (const r of own) {
        if (r.status === 'idle') push('waiting', this.keptLine(r));
        else push('running', runRef(r));
      }
      if (own.length > 0) {
        // The auto stream (VM-1644) may add runs beside its running ones: say whether the next one starts.
        if (id !== null || !auto) continue;
        const main = own.filter((r) => r.mode === 'dev');
        if (!concurrent && own.some((r) => r.mode === 'merge')) {
          push('waiting', 'a merge run is active: no further auto run');
        } else if (devRuns.length >= workCycle(config).devRuns) {
          push('waiting', `workflow.max_dev_runs reached (${devRuns.length} dev runs)`);
        } else if (main.some((r) => r.task_ids.length === 0)) {
          push('waiting', 'a queued auto run picks its task first');
        } else if (gate) {
          push('waiting', gate);
        } else if (!this.opts.lanes!.hasDevWork(project.id, null)) {
          push('idle', this.opts.lanes!.whyIdle?.(project.id, null) ?? 'no dev task can run beside the running ones');
        } else if (full) push('waiting', 'waits for a free slot (max_parallel_runs)');
        else push('ready', 'another auto run starts on the next pass');
        continue;
      }
      if (lane?.paused) {
        push('waiting', `paused: ${lane.paused.reason}`);
        continue;
      }
      if (!this.opts.lanes!.hasDevWork(project.id, id)) {
        const blocked = this.blockedText(project, id);
        if (blocked) push('waiting', blocked);
        else push('idle', this.opts.lanes!.whyIdle?.(project.id, id) ?? 'no dev task');
        continue;
      }
      const why = refused?.get(id ?? 'main');
      if (gate) push('waiting', gate);
      else if (why && !full) push('waiting', `cannot start: ${why}`);
      else if (choice.phase && choice.mode !== 'dev') push('waiting', choice.reason);
      else if (!concurrent && testing) push('waiting', 'a test session runs alone (workflow.mode direct)');
      else if (choice.mode === 'test' && !concurrent) {
        push('waiting', `a test is due (${choice.reason}): dev waits until it ran`);
      } else if (choice.mode === 'merge' && id === null && !concurrent) {
        push('waiting', 'a merge task is pending: the merge run goes first on the main stream');
      } else if (devRuns.length >= workCycle(config).devRuns) {
        push('waiting', `workflow.max_dev_runs reached (${devRuns.length} dev runs)`);
      } else if (full) push('waiting', 'waits for a free slot (max_parallel_runs)');
      else push('ready', 'dev run starts on the next pass');
    }
    entry.streams = streams;
  }

  private waitsOf(project: Project, config: Config, choice: ModeChoice, running: readonly Run[]): string[] {
    return waitReasons({
      choice,
      running,
      lanes: this.opts.lanes?.open(project.id).length ?? 0,
      concurrent: workCycle(config).testsBeside,
      merging: this.opts.merging?.(project.id) ?? false,
      maxMergeTest: workCycle(config).testSessions,
    });
  }

  /** Per enabled side mode of a project: active, starting on the next pass, nothing to do, or why it waits (VM-224). */
  private sideStatus(
    project: Project,
    active: readonly Run[],
    ctx: { off: string | null; hasNodes: boolean; takenOver: ReadonlySet<string> },
  ): NonNullable<SchedulerStatus['projects'][number]['side']> {
    const config = this.projectConfig(project);
    const out: NonNullable<SchedulerStatus['projects'][number]['side']> = [];
    // Research and design work is the work slot's (VM-1839); recorded research/design runs still show here.
    for (const mode of SIDE_MODES) {
      const legacy = active.filter((r) => r.project_id === project.id && r.mode === mode).length;
      const variants = mode === 'design';
      const runs = legacy + (variants ? (this.opts.variantRuns?.(project) ?? 0) : 0);
      const pending = variants && (this.opts.designVariants?.(project, true).length ?? 0) > 0;
      if (runs === 0 && !pending) continue;
      // Legacy research runs had a concurrency of their own; design variant runs have `task_types.design.concurrency`.
      const max = mode === 'design' ? config.task_types.design.concurrency : 1;
      const nowhere = this.opts.modeNowhere?.('dev') ?? null;
      const types: readonly string[] = [mode];
      const slot = (state: SchedulerProjectState, reason: string) =>
        out.push({
          mode,
          state,
          reason,
          runs,
          ...(nowhere ? { nowhere: { reason: nowhere, types: [...types] } } : {}),
        });
      const why = this.sideWaits(project, config, ctx);
      const what = mode === 'design' && legacy === 0 ? 'design variant run' : `${mode} run`;
      if (runs > 0) slot('running', `${runs} ${what}${runs === 1 ? '' : 's'} (at most ${max})`);
      else if (why) slot('waiting', why);
      else {
        const refused = this.reported.get(`${project.id}:${mode}`);
        if (refused) slot('waiting', refused);
        else slot('ready', 'design variant run starts on the next pass');
      }
    }
    return out;
  }

  /** Why no side run of the project can start now (the side pass's checks), else null. */
  private sideWaits(
    project: Project,
    config: Config,
    ctx: { off: string | null; hasNodes: boolean; takenOver: ReadonlySet<string> },
  ): string | null {
    if (project.status === 'paused') return PAUSED_REASON;
    if (ctx.takenOver.has(project.id)) return TAKEN_OVER_REASON;
    if (ctx.off) return ctx.off;
    if (!ctx.hasNodes) return 'no node is connected';
    if (!this.opts.designVariants) return 'design variants are not scheduled on this master';
    const cooldown = this.opts.cooldownUntil?.(project) ?? null;
    if (cooldown !== null && cooldown > this.now) {
      return `cooling down until ${new Date(cooldown).toISOString()} (stalls or budget)`;
    }
    const held = this.opts.setupHold?.(project);
    if (held) return `waiting after setup failure: ${held.slice(0, 300)}`;
    const needs = this.opts.secretsHold?.(project) ?? this.opts.serviceHold?.(project);
    if (needs) return needs;
    if (!inWorkWindows(this.now, config.schedule.work_windows, ownerTimeZone(config.schedule.timezone))) {
      return 'outside its work windows';
    }
    return null;
  }

  /** Records why a project could not start (logged once per distinct reason). */
  private refuse(result: SchedulerPass, project: Project, reason: string): void {
    result.refused.push({ project: project.slug, reason });
    if (ownerFixable(reason)) this.noteStuck(project, reason);
    else this.unstuck(project, false);
    this.passRefused.set(project.id, reason);
    if (this.reported.get(project.id) !== reason) {
      this.reported.set(project.id, reason);
      this.opts.log?.('scheduler could not start a run', { project: project.slug, reason });
    }
  }

  /** A refusal only the owner can fix (VM-117): opens or continues the project's episode; past the delay its item. */
  private noteStuck(project: Project, reason: string): void {
    const now = this.now;
    const cur = this.stuckSince.get(project.id) ?? { since: now, reason, raised: false };
    cur.reason = reason;
    this.stuckSince.set(project.id, cur);
    if (cur.raised || now - cur.since < (this.opts.stuckAfterMs ?? STUCK_AFTER_MS)) return;
    cur.raised = true;
    try {
      this.opts.stuck?.raise(project, reason, cur.since);
    } catch (err) {
      this.opts.log?.('raising the stuck-placement item failed', { project: project.slug, error: String(err) });
    }
  }

  /** A run started (or the reason is no longer the owner's to fix): forget the episode; a start resolves its item. */
  private unstuck(project: Project, resolve = true): void {
    this.stuckSince.delete(project.id);
    // On a start, also items raised before a master restart (the episode is not in memory any more).
    if (resolve) {
      try {
        this.opts.stuck?.resolve(project);
      } catch (err) {
        this.opts.log?.('resolving the stuck-placement item failed', { project: project.slug, error: String(err) });
      }
    }
  }

  /**
   * Starts for a project with open lanes (SPEC §17.35, task 475): a test session only when no other run of the project
   * is active (it then runs alone); a merge run beside dev runs, also a busy main stream's (VM-506); dev runs on every free stream (unpaused lanes, then
   * the main stream) with dev work, together at most `workflow.max_dev_runs` dev runs of the project.
   * When dev was chosen but its work only waits in streams that cannot start (paused lanes) and nothing of the project
   * runs, the project would sit idle (task 478): a test session runs instead when there is something to verify, else `idle`
   * says why nothing starts.
   */
  private laneStarts(
    project: Project,
    config: Config,
    choice: ModeChoice,
    lanes: readonly Lane[],
    running: readonly Run[],
  ): Plan {
    const mode = choice.mode;
    // Without open lanes (automatic parallelism, VM-1644) starts name no lane.
    const laneOpt = (lane: Lane | null) => (lanes.length > 0 ? { lane } : {});
    if (mode === 'test') return { starts: running.length === 0 ? [{ body: {}, ...laneOpt(null) }] : [] };
    const starts: Candidate['starts'] = [];
    // A merge run works on its own branch: it starts beside dev runs, also a main-stream one (VM-506), and serializes
    // only against another merge run and test sessions.
    if (mode === 'merge' && mergeBlocker(running) === null) starts.push({ body: {}, ...laneOpt(null) });
    const devRuns = running.filter((r) => r.mode === 'dev');
    const room = workCycle(config).devRuns - devRuns.length;
    const busyLanes = new Set(running.map((r) => r.lane_id).filter((id): id is string => id !== null));
    const gate = this.cycleGate(project);
    const hasWork = (lane: string | null) =>
      !gate &&
      (this.opts.lanes ? this.opts.lanes.hasDevWork(project.id, lane) : (choice.inputs?.dev_work ?? mode === 'dev'));
    const dev: PlannedStart[] = [];
    for (const lane of room > 0 ? lanes : []) {
      if (lane.paused || busyLanes.has(lane.id) || !hasWork(lane.id)) continue;
      dev.push({ body: { mode: 'dev' }, lane });
    }
    if (mode === 'dev' && room > 0 && this.mainCanStart(config, devRuns, running, hasWork)) {
      dev.push({ body: {}, ...laneOpt(null) });
    }
    const spares = dev.splice(Math.max(0, room));
    starts.push(...dev);
    if (starts.length > 0 || running.length > 0 || mode !== 'dev') return { starts, spares };
    // Something to verify (tasks in review, dev runs since the last test) — not merely ready `any`-mode tasks, which
    // could be the paused lane's own work.
    const verify = canVerify(choice);
    if (verify) return { starts: [{ body: { mode: 'test' }, lane: null }] };
    if (gate) return { starts, idle: gate };
    const paused = lanes.filter((l) => l.paused && hasWork(l.id));
    return {
      starts,
      idle: paused.length
        ? `dev work waits in paused lanes: ${paused.map((l) => `${l.key} (${l.paused!.reason})`).join(', ')}`
        : 'no stream can start its dev work',
    };
  }

  /**
   * Starts for a project in `workflow.mode` direct (VM-1785, SPEC §6.2): the choice carries the phase. A merge or test
   * phase starts its run only when nothing of the project is active (further test sessions join a running one in the
   * scheduler's tests-only path); a dev phase starts dev runs on every free stream with dev work (unpaused lanes, then
   * the main stream, one dev run each), together at most `workflow.max_dev_runs`, and only beside other dev runs.
   */
  private directStarts(
    project: Project,
    choice: ModeChoice,
    lanes: readonly Lane[],
    running: readonly Run[],
    maxDevRuns: number,
  ): Plan {
    const mode = choice.mode;
    const laneOpt = (lane: Lane | null) => (lanes.length > 0 ? { lane } : {});
    if (mode === null) return { starts: [] };
    if (mode !== 'dev') return { starts: running.length === 0 ? [{ body: { mode }, ...laneOpt(null) }] : [] };
    if (running.some((r) => r.mode !== 'dev')) return { starts: [] };
    const devRuns = running.filter((r) => r.mode === 'dev');
    const room = maxDevRuns - devRuns.length;
    const busy = new Set(devRuns.map((r) => r.lane_id));
    const gate = this.cycleGate(project);
    const hasWork = (lane: string | null) =>
      !gate && (this.opts.lanes ? this.opts.lanes.hasDevWork(project.id, lane) : (choice.inputs?.dev_work ?? true));
    const starts: Candidate['starts'] = [];
    const dev: PlannedStart[] = [];
    for (const lane of room > 0 ? lanes : []) {
      if (lane.paused || busy.has(lane.id) || !hasWork(lane.id)) continue;
      dev.push({ body: { mode: 'dev' }, lane });
    }
    if (room > 0 && !busy.has(null) && hasWork(null)) dev.push({ body: { mode: 'dev' }, ...laneOpt(null) });
    const spares = dev.splice(Math.max(0, room));
    starts.push(...dev);
    if (starts.length > 0 || running.length > 0) return { starts, spares };
    // Dev chosen but no stream can start it (paused lanes, task 478): verify instead when there is something to verify.
    if (canVerify(choice)) return { starts: [{ body: { mode: 'test' }, ...laneOpt(null) }] };
    if (gate) return { starts, idle: gate };
    const paused = lanes.filter((l) => l.paused && hasWork(l.id));
    return {
      starts,
      idle: paused.length
        ? `dev work waits in paused lanes: ${paused.map((l) => `${l.key} (${l.paused!.reason})`).join(', ')}`
        : 'no stream can start its dev work',
    };
  }

  /**
   * Starts for a project with `workflow.mode` parallel (VM-1786, SPEC §17.35): no phases — every mode starts as soon as
   * its work is ready, each up to its limit, beside the others.
   * - Merge: up to `workflow.max_merge_test_runs` merge runs; a further one only while every active one holds its
   *   tasks (a merge run claims every ready merge task at dispatch, VM-327, so a second one only takes merge tasks
   *   filed after that) and merge work is left.
   * - Test: a session as soon as a task can be verified or a pre-merge gate waits, more up to
   *   `workflow.max_merge_test_runs` while the review queue feeds them (VM-333).
   * - Dev: lanes, then the main stream (the auto stream), together up to `workflow.max_dev_runs`.
   * Merge and test runs wait only while merges of ended runs are in flight (VM-195, VM-1141: a settled `merge_to`).
   */
  private parallelStarts(
    project: Project,
    config: Config,
    choice: ModeChoice,
    lanes: readonly Lane[],
    running: readonly Run[],
  ): Plan {
    const cycle = workCycle(config);
    const i = choice.inputs;
    const merging = this.opts.merging?.(project.id) ?? false;
    const laneOpt = (lane: Lane | null) => (lanes.length > 0 ? { lane } : {});
    const starts: Candidate['starts'] = [];
    const mergeRuns = running.filter((r) => r.mode === 'merge');
    const mergeWork = i ? i.merge_work : choice.mode === 'merge';
    if (
      mergeWork &&
      !merging &&
      mergeRuns.length < cycle.testSessions &&
      mergeRuns.every((r) => r.task_ids.length > 0)
    ) {
      starts.push({ body: { mode: 'merge' }, ...laneOpt(null) });
    }
    if (!merging) {
      const tests = running.filter((r) => r.mode === 'test').length;
      const testWork = i ? (i.test_work && !i.test_held) || (i.pre_gates ?? 0) > 0 : choice.mode === 'test';
      if (tests === 0 && testWork) {
        starts.push({ body: { mode: 'test' }, ...laneOpt(null) });
        starts.push(...this.testStarts(this.moreTestSessions(project, config, running, 1, true), lanes));
      } else if (tests > 0) {
        starts.push(...this.testStarts(this.moreTestSessions(project, config, running, 0, true), lanes));
      }
    }
    // Dev streams: open lanes, then the main stream; at most `workflow.max_dev_runs` dev runs of the project.
    const devRuns = running.filter((r) => r.mode === 'dev');
    const room = cycle.devRuns - devRuns.length;
    const busyLanes = new Set(devRuns.map((r) => r.lane_id).filter((id): id is string => id !== null));
    const gate = this.cycleGate(project);
    const hasWork = (lane: string | null) =>
      !gate &&
      (this.opts.lanes ? this.opts.lanes.hasDevWork(project.id, lane) : (i?.dev_work ?? choice.mode === 'dev'));
    const dev: PlannedStart[] = [];
    for (const lane of room > 0 ? lanes : []) {
      if (lane.paused || busyLanes.has(lane.id) || !hasWork(lane.id)) continue;
      dev.push({ body: { mode: 'dev' }, lane });
    }
    if (room > 0 && this.mainCanStart(config, devRuns, running, hasWork, true)) {
      dev.push({ body: { mode: 'dev' }, ...laneOpt(null) });
    }
    const spares = dev.splice(Math.max(0, room));
    starts.push(...dev);
    if (starts.length > 0 || running.length > 0 || choice.mode !== 'dev') return { starts, spares };
    if (gate) return { starts, idle: gate };
    const paused = lanes.filter((l) => l.paused && hasWork(l.id));
    return {
      starts,
      idle: paused.length
        ? `dev work waits in paused lanes: ${paused.map((l) => `${l.key} (${l.paused!.reason})`).join(', ')}`
        : 'no stream can start its dev work',
    };
  }

  /**
   * Dedicated dev runs for run profiles (VM-1912): per stream (the main stream, then unpaused lanes that have no run
   * and no start this pass — a lane keeps one run at a time), the ready tasks whose effective profile no active or
   * planned dev run has, one run per profile, within `workflow.max_dev_runs` together with the project's other dev
   * runs. A lane's own profile is its stream's work (the lane run takes it), not a dedicated run's.
   */
  private profileStarts(
    project: Project,
    config: Config,
    mode: string,
    lanes: readonly Lane[],
    running: readonly Run[],
    planned: readonly PlannedStart[],
    waiting: ReadonlySet<string> = new Set(),
  ): PlannedStart[] {
    const devRuns = running.filter((r) => r.mode === 'dev');
    const plannedDev = planned.filter((st) => (st.body.mode ?? mode) === 'dev');
    let room = workCycle(config).devRuns - devRuns.length - plannedDev.length;
    if (room <= 0) return [];
    // Profiles an active run or a planned start serves, and those waiting for their account this pass (VM-1961).
    const served = new Set([
      ...devRuns.map((r) => r.stamps?.run_profile).filter((k): k is string => !!k),
      ...plannedDev.map((st) => st.profile).filter((k): k is string => !!k),
      ...waiting,
    ]);
    const busy = new Set([...devRuns.map((r) => r.lane_id), ...plannedDev.map((st) => st.lane?.id ?? null)]);
    const out: PlannedStart[] = [];
    const streams: (Lane | null)[] = [null, ...lanes.filter((l) => !l.paused && !busy.has(l.id))];
    for (const lane of streams) {
      const own = lane ? runProfileKey(lane.run_profile) : null;
      while (room > 0) {
        const except = new Set(served);
        if (own) except.add(own);
        const found = this.opts.profileTask!(project, lane?.id ?? null, except);
        if (!found) break;
        out.push({
          body: { mode: 'dev', task: found.task },
          ...(lanes.length > 0 ? { lane } : {}),
          profile: found.profile,
        });
        served.add(found.profile);
        room -= 1;
        // A lane keeps one run at a time.
        if (lane) break;
      }
    }
    return out;
  }

  /** {@link SchedulerOptions.cycleFull}: why no new dev run may start now (VM-1873), else null. */
  private cycleGate(project: Project): string | null {
    return this.opts.cycleFull?.(project) ?? null;
  }

  /**
   * Whether a main-stream dev run starts now (VM-1644, proposal VM-1592 §4.2): the first one when the stream has dev
   * work; with `workflow.max_dev_runs` > 1 one more per pass (the auto stream) while no merge run is active (beside one
   * too with `besideMerge`: `workflow.mode` parallel, VM-1786), every active
   * main-stream dev run already holds its task (a queued one picks its task at dispatch: it reserves the next one, so
   * N runs never overshoot) and a task is left that may run beside theirs (`tasks/next` for the main stream applies the
   * dependency and footprint filter).
   */
  private mainCanStart(
    config: Config,
    devRuns: readonly Run[],
    running: readonly Run[],
    hasWork: (lane: string | null) => boolean,
    besideMerge = false,
  ): boolean {
    const main = devRuns.filter((r) => r.lane_id === null);
    if (main.length === 0) return hasWork(null);
    if (!workCycle(config).auto || (!besideMerge && running.some((r) => r.mode === 'merge'))) return false;
    if (main.some((r) => r.task_ids.length === 0)) return false;
    return hasWork(null);
  }

  /**
   * How many further test sessions may start beside the project's `running` ones and `starting` new ones (task VM-333,
   * SPEC §17.35): up to `workflow.max_merge_test_runs` in all, while at least {@link TASKS_PER_TEST_SESSION} unclaimed
   * review tasks wait per session (never an empty test run), never beside a merge run (`besideMerge`: parallel mode,
   * VM-1786) or while a merge of an ended run is in flight.
   */
  private moreTestSessions(
    project: Project,
    config: Config,
    running: readonly Run[],
    starting: number,
    besideMerge = false,
  ): number {
    const max = workCycle(config).testSessions;
    if (max <= 1 || !this.opts.testBacklog) return 0;
    if ((!besideMerge && running.some((r) => r.mode === 'merge')) || this.opts.merging?.(project.id)) return 0;
    const sessions = running.filter((r) => r.mode === 'test').length + starting;
    if (sessions === 0) return 0;
    const target = Math.min(max, Math.floor(this.opts.testBacklog(project.id) / TASKS_PER_TEST_SESSION));
    return Math.max(0, target - sessions);
  }

  /** `n` test-session starts (on the main stream when the project has lanes). */
  private testStarts(n: number, lanes: readonly Lane[]): Candidate['starts'] {
    return Array.from({ length: n }, () => ({
      body: { mode: 'test' as const },
      ...(lanes.length > 0 ? { lane: null } : {}),
    }));
  }

  /** Projects with an active run whose stretch of work reached their slice. */
  private yielding(active: readonly Run[], now: number): string[] {
    const out: string[] = [];
    for (const run of active) {
      const project = this.opts.repos.projects.get(run.project_id);
      if (!project) continue;
      const runs = this.opts.repos.runs.list({ project_id: project.id }).filter(isWorkRun);
      if (streakMs(runs, now) >= this.projectConfig(project).cluster.slice_hours * 3_600_000) out.push(project.slug);
    }
    return out;
  }
}

const startOf = (r: Pick<Run, 'started_at' | 'created_at'>) => Date.parse(r.started_at ?? r.created_at);
/** A run kept on a usage limit worked until its keep: waiting uses up no slice (VM-2357). */
const endOf = (r: Pick<Run, 'ended_at'> & Partial<Pick<Run, 'status' | 'stamps'>>, now: number) => {
  const end = r.ended_at ?? (r.status === 'idle' ? r.stamps?.limit_kept_at : null);
  return end ? Date.parse(end) : now;
};

/** Start of the project's most recent run (0 = never ran). */
export function lastRunAt(runs: readonly Pick<Run, 'started_at' | 'created_at'>[]): number {
  return runs.reduce((max, r) => Math.max(max, startOf(r)), 0);
}

/**
 * Length of the project's current stretch of back-to-back runs (gaps under 10 min) up to `now`, parallel runs
 * taken together; 0 when none is active and the last one ended longer ago than that.
 */
export function streakMs(
  runs: readonly (Pick<Run, 'started_at' | 'created_at' | 'ended_at'> & Partial<Pick<Run, 'status' | 'stamps'>>)[],
  now: number,
): number {
  // By latest end, not start: a run still going has no gap, whatever parallel runs came and went since (VM-2310).
  const spans = runs.map((r) => ({ start: startOf(r), end: endOf(r, now) })).sort((a, b) => b.end - a.end);
  let begin = now;
  for (const { start, end } of spans) {
    if (begin - end > STREAK_GAP_MS) break;
    begin = Math.min(begin, start);
  }
  return now - begin;
}

/** A node refused a run for its run limit (placement): `capacity.max_runs` or `max_runs_per_mode` (VM-184). */
const RUN_LIMIT = /run limit \((capacity\.max_runs|max_runs_per_mode)/;

/**
 * What decides whether a start can be placed (VM-2301): starts equal in it are refused alike. Not the lane's preferred
 * node, which refuses nothing (VM-2539).
 */
function placementOf(mode: string, st: PlannedStart): string {
  const m = st.body.mode ?? mode;
  const lane = m === 'dev' ? st.lane : null;
  return JSON.stringify([
    m,
    st.body.node ?? null,
    st.body.task ?? null,
    lane?.model ?? null,
    lane?.run_profile ?? null,
  ]);
}

/** The stream of a start (VM-948): its mode and, for a lane's dev run, the lane. */
function streamOf(mode: string, st: { body: RunStart; lane?: Lane | null }): WaitStream {
  const m = st.body.mode ?? mode;
  return m === 'dev' && st.lane ? { mode: m, lane: { id: st.lane.id, key: st.lane.key } } : { mode: m };
}

/**
 * Something a test run could verify when dev cannot start (tasks in review, dev runs since the last test) — not while
 * every task in review waits for something a test run cannot do (VM-1540: such a run ends at once).
 */
const canVerify = (choice: ModeChoice): boolean =>
  !!choice.inputs && !choice.inputs.test_held && (choice.inputs.review > 0 || choice.inputs.dev_runs_since_test > 0);

const runRef = (r: Pick<Run, 'id' | 'mode'>) => `${r.mode} run ${r.id.slice(-6).toUpperCase()}`;
/** {@link runRef} with what the run does: a kept one (VM-2485) is not running. */
const runState = (r: Pick<Run, 'id' | 'mode' | 'status'>) =>
  `${runRef(r)} ${r.status === 'idle' ? 'kept on its usage limit' : 'running'}`;

/** `dev run A, dev run B running`, each kept run with its own state. */
const activeRefs = (runs: readonly Run[]) =>
  runs.some((r) => r.status === 'idle') ? runs.map(runState).join(', ') : `${runs.map(runRef).join(', ')} running`;

/**
 * The active run a merge run must wait for (VM-506): a test session or another merge run of the project, else null.
 * Dev runs (lanes and the main stream) never hold a merge back: it works on its own branch.
 */
export function mergeBlocker(running: readonly Run[]): Run | null {
  return running.find((r) => r.mode === 'test' || r.mode === 'merge') ?? null;
}

/**
 * Why the chosen mode — and a due test behind a pending merge — waits (VM-506, `GET /scheduler`): lines like
 * "merge waits: test run 3KQ9ZX running" or "test waits: merge pending". Empty when nothing waits. Mirrors the
 * start rules of {@link Scheduler} (laneStarts/directStarts/parallelStarts) without starting anything. In
 * `workflow.mode` parallel (VM-1786) merge and test wait only for merges of ended runs in flight, and a further merge
 * run for the active ones to hold their tasks and for `workflow.max_merge_test_runs`.
 */
export function waitReasons(input: {
  choice: ModeChoice;
  running: readonly Run[];
  lanes: number;
  concurrent: boolean;
  merging: boolean;
  /** `workflow.max_merge_test_runs` (parallel mode); absent = 1. */
  maxMergeTest?: number;
}): string[] {
  const { choice, running, lanes, concurrent, merging } = input;
  const out: string[] = [];
  if (concurrent) return parallelWaits(choice, running, merging, input.maxMergeTest ?? 1);
  const oneStream = !concurrent && lanes === 0 && running.length > 0;
  const testing = running.some((r) => r.mode === 'test');
  const mergeRun = running.find((r) => r.mode === 'merge');
  if (choice.mode === 'merge' && !mergeRun) {
    const blocker = oneStream ? running[0]! : mergeBlocker(running);
    if (blocker) out.push(`merge waits: ${runState(blocker)}${oneStream ? ' (one stream)' : ''}`);
    else if (merging) out.push('merge waits: merges of ended runs are in flight');
    const i = choice.inputs;
    const testDue = i !== undefined && !i.test_held && i.test_work;
    if (testDue && !testing) out.push(`test waits: merge pending (${i.review} tasks in review)`);
  } else if (choice.mode === 'merge' && !testing) {
    // The merge run is active; a due test follows it.
    const i = choice.inputs;
    if (i && !i.test_held && i.test_work) {
      out.push(`test waits: ${runState(mergeRun!)}`);
    }
  } else if (choice.mode === 'test' && !testing) {
    if (mergeRun) out.push(`test waits: ${runState(mergeRun)}`);
    else if (!concurrent && running.length > 0) {
      out.push(`test waits: ${activeRefs(running)} (a test session runs alone)`);
    } else if (merging) out.push('test waits: merges of ended runs are in flight');
  }
  return out;
}

/** {@link waitReasons} in `workflow.mode` parallel (VM-1786): mirrors `parallelStarts`. */
function parallelWaits(choice: ModeChoice, running: readonly Run[], merging: boolean, max: number): string[] {
  const out: string[] = [];
  const i = choice.inputs;
  const mergeRuns = running.filter((r) => r.mode === 'merge');
  const testing = running.some((r) => r.mode === 'test');
  if (i?.merge_work ?? choice.mode === 'merge') {
    const picking = mergeRuns.find((r) => r.task_ids.length === 0);
    if (merging) out.push('merge waits: merges of ended runs are in flight');
    else if (mergeRuns.length >= max) {
      out.push(`merge waits: ${plural(mergeRuns.length, 'merge run')} active (workflow.max_merge_test_runs ${max})`);
    } else if (picking) out.push(`merge waits: ${runRef(picking)} picks its tasks first`);
  }
  const testDue = i ? (i.test_work && !i.test_held) || (i.pre_gates ?? 0) > 0 : choice.mode === 'test';
  if (testDue && !testing && merging) out.push('test waits: merges of ended runs are in flight');
  return out;
}

const plural = (n: number, what: string) => `${n} ${what}${n === 1 ? '' : 's'}`;

/** How long owner-fixable refusals last before the inbox hears of them (task VM-117). */
export const STUCK_AFTER_MS = 10 * 60_000;

const FIXABLE = /per-run max|no usable (\w+ )?account|labels: needs|no \w+ runtime|device|required mount/i;
const NOT_ALLOWED = /not allowed \(node setting|has no Docker \(/i;

/**
 * Refusals only the owner can fix (task VM-117): run limits above a node's per-run max, missing labels/devices/runtime,
 * a required node mount whose source is missing (VM-226), a mode/runtime every node's settings refuse (VM-770) or, for
 * container runs, every node without Docker (VM-2705),
 * no usable account. Busy nodes, full slots and offline nodes (the self-test reports those) are not counted, and
 * neither is a usage-limit wait (VM-446): an account refusal whose accounts are all only limited until a reset
 * (`no usable claude account (claude-a limited until …)`) is waiting, which the low-urgency limit-wait item reports.
 * A logged-out, invalid, exhausted or switched-off account, or one the refusal does not explain, still counts.
 */
export function ownerFixable(reason: string): boolean {
  // One refusal per node (`<node>: <why>`, joined with "; "); the account explanation joins accounts with ", ".
  const parts = reason.split('; ');
  if (parts.some((part) => FIXABLE.test(part) && !limitWaitOnly(part))) return true;
  // A mode or runtime the node settings do not allow (VM-770) only when every node refuses it so: a node that is only
  // busy or limited takes the run later.
  return parts.every((part) => NOT_ALLOWED.test(part));
}

/** `no usable <p> account (<why>)` where every account in the why is `limited until …` (VM-446). */
export function limitWaitOnly(part: string): boolean {
  const m = /no usable (?:\w+ )?account \((.*)\)\s*$/i.exec(part);
  if (!m || /per-run max|labels: needs|no \w+ runtime|device|required mount/i.test(part)) return false;
  // Reasons stored before VM-1728 may lead with the mode's account list (`dev runs use only a, b (limits.accounts.dev): …`).
  const why = m[1]!.replace(/^.*?\(limits\.accounts\.\w+\):\s*/, '');
  const accounts = why.split(', ');
  // Both spellings of the provider window: `100%` since VM-757; reasons stored before say `100 %`.
  return (
    accounts.length > 0 && accounts.every((a) => /^\S+ limited until \S+( \(provider window at 100 ?%\))?$/.test(a))
  );
}
