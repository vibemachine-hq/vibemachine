/**
 * Stored work cycles (task VM-1607, proposal VM-1592 §4.5): a numbered batch of tasks that dev runs take and one test
 * pass verifies. Cycles opened since VM-1786 have no size (0): they close when a test pass starts.
 *
 * ```
 * filling ──(size reached / closed early)──▶ full ──(a test pass starts)──▶ testing ──(the pass ends)──▶ done
 * ```
 *
 * - **Join:** a dev task joins the filling cycle when a dev run starts it (`tasks.cycle_seq`); the first start opens
 *   cycle 1. Merge, design and research tasks take no room and join none.
 * - **Leave:** while the cycle is filling, a task that goes back to ready, blocked, waiting or backlog (or is
 *   cancelled) leaves it; a rejected task (review → ready) leaves its cycle in any state and joins a later one when a
 *   dev run takes it again.
 * - **Full:** at `size` tasks; or closed early (`closed_by`: `max_hours`, `no_dev_work`, `pause`) when a test pass
 *   starts for it or the owner pauses after this cycle.
 * - **Testing → done:** when a test pass starts the oldest full cycle tests; when the pass ends the cycle is done and
 *   its tasks still in review (unmerged, not reached) move on to the filling cycle.
 *
 * The room gate (`review-gate.ts`) still counts dev work in progress or review by state; this record names the batches
 * for the cycle view, pause after this cycle and the metrics.
 */
import type { Config, ConfigOverrides, Cycle, CycleView, Project, ProjectCycles, Run, Task } from '@vibem/shared';
import { resolveConfig } from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import { cycleState } from './review-gate.js';

/** Task types that take no dev room and join no cycle (they ride along with a test pass). */
const NO_CYCLE_TYPES: ReadonlySet<Task['type']> = new Set(['merge', 'design', 'research']);
/** Statuses that take a task out of a filling cycle. */
const LEAVES: ReadonlySet<string> = new Set(['ready', 'blocked', 'waiting', 'backlog', 'cancelled']);
/** Statuses that hold a slot of a cycle. */
const HOLDS: ReadonlySet<string> = new Set(['in_progress', 'review', 'verified', 'done']);

type CycleRepos = Pick<Repositories, 'tasks' | 'projects'> &
  Partial<Pick<Repositories, 'config' | 'cycles' | 'runs' | 'inbox' | 'cycleStats'>>;

const ACTIVE_RUN = ['queued', 'starting', 'running', 'idle'] as const;

/** The project's `cycle` settings (defaults when its config does not resolve). */
export function cycleSettings(repos: CycleRepos, project: Pick<Project, 'config_overrides'>): Config['cycle'] {
  try {
    return resolveConfig({
      global: (repos.config?.get()?.data ?? {}) as ConfigOverrides,
      project: project.config_overrides as ConfigOverrides,
    }).config.cycle;
  } catch {
    return { max_hours: 4 };
  }
}

/** The project's filling cycle, opened when there is none. */
export function fillingCycle(repos: CycleRepos, projectId: string): Cycle | null {
  if (!repos.cycles) return null;
  const open = repos.cycles.list(projectId, ['filling'])[0];
  if (open) return open;
  if (!repos.projects.get(projectId)) return null;
  // No size since VM-1786: the cycle closes when a test pass starts.
  return repos.cycles.open(projectId, 0);
}

/** Tasks of cycle `seq` that hold a slot. */
function members(repos: CycleRepos, projectId: string, seq: number): Task[] {
  return repos.tasks.ofCycle(projectId, seq);
}

/**
 * A task moved from `from` to its current status (`task`); `devStart`: a dev run started it. Called in the same
 * transaction as the move. Returns the task as stored after the cycle bookkeeping.
 */
export function cycleMoved(repos: CycleRepos, task: Task, from: string, devStart: boolean): Task {
  if (!repos.cycles || from === task.status || NO_CYCLE_TYPES.has(task.type)) return task;
  const current = task.cycle_seq ? repos.cycles.get(task.project_id, task.cycle_seq) : undefined;
  // Rejected (review → ready): leaves its cycle in any state.
  const rejected = from === 'review' && task.status === 'ready';
  if (current && (rejected || (current.state === 'filling' && LEAVES.has(task.status)))) {
    return repos.tasks.update(task.id, { cycle_seq: null } as never) ?? task;
  }
  if (!devStart || task.status !== 'in_progress' || (current && current.state !== 'done')) return task;
  const cycle = fillingCycle(repos, task.project_id);
  if (!cycle) return task;
  const joined = repos.tasks.update(task.id, { cycle_seq: cycle.seq } as never) ?? task;
  const held = members(repos, task.project_id, cycle.seq).filter((t) => HOLDS.has(t.status)).length;
  if (cycle.size > 0 && held >= cycle.size)
    repos.cycles.update(cycle.id, { state: 'full', full_at: repos.cycles.now() });
  return joined;
}

/**
 * Closes the filling cycle before its size (`closed_by`: `max_hours`, `no_dev_work`, `pause`): it is full now and
 * the next dev start opens a new one. Nothing when it holds no task. Returns the closed cycle.
 */
export function closeFilling(repos: CycleRepos, projectId: string, closedBy: string): Cycle | null {
  const filling = repos.cycles?.list(projectId, ['filling'])[0];
  if (!filling || !repos.cycles) return null;
  if (!members(repos, projectId, filling.seq).some((t) => HOLDS.has(t.status))) return null;
  return repos.cycles.update(filling.id, { state: 'full', full_at: repos.cycles.now(), closed_by: closedBy }) ?? null;
}

/**
 * A test pass started: the oldest full cycle tests; without one the filling cycle closes early (`closedBy`) when it
 * has tasks in review. Nothing while a cycle is testing already (parallel sessions share it).
 */
export function testPassStarted(repos: CycleRepos, projectId: string, closedBy = 'early'): Cycle | null {
  if (!repos.cycles) return null;
  const testing = repos.cycles.list(projectId, ['testing'])[0];
  if (testing) return testing;
  let full = repos.cycles.list(projectId, ['full'])[0];
  if (!full) {
    const filling = repos.cycles.list(projectId, ['filling'])[0];
    if (!filling || !members(repos, projectId, filling.seq).some((t) => t.status === 'review')) return null;
    full = closeFilling(repos, projectId, closedBy) ?? undefined;
  }
  if (!full) return null;
  return repos.cycles.update(full.id, { state: 'testing', test_started_at: repos.cycles.now() }) ?? null;
}

/**
 * A test pass ended (its last session): the testing cycle is done; its tasks still in review (unmerged, or not
 * reached) move on to the filling cycle, its tasks a dev run still works on too.
 */
export function testPassEnded(repos: CycleRepos, projectId: string): Cycle | null {
  const testing = repos.cycles?.list(projectId, ['testing'])[0];
  if (!testing || !repos.cycles) return null;
  const left = members(repos, projectId, testing.seq).filter(
    (t) => t.status === 'review' || t.status === 'in_progress',
  );
  if (left.length) {
    const next = fillingCycle(repos, projectId);
    for (const t of left) repos.tasks.update(t.id, { cycle_seq: next?.seq ?? null } as never);
  }
  return repos.cycles.update(testing.id, { state: 'done', done_at: repos.cycles.now() }) ?? null;
}

function view(repos: CycleRepos, cycle: Cycle | undefined): CycleView | null {
  if (!cycle) return null;
  // Counted in the database: the scheduler asks on every pass and status (VM-3081).
  const counts = repos.tasks.cycleCounts(cycle.project_id, cycle.seq);
  const count = (...s: string[]) => counts.reduce((sum, c) => (s.includes(c.status) ? sum + c.n : sum), 0);
  return {
    ...cycle,
    tasks: {
      in_progress: count('in_progress'),
      review: count('review'),
      verified: count('verified', 'done'),
      total: count(...HOLDS),
    },
  };
}

/** `GET /projects/:id/cycle`: the filling cycle and the one a test pass verifies (or the oldest full one waiting). */
export function projectCycles(repos: CycleRepos, projectId: string): ProjectCycles {
  if (!repos.cycles) return { filling: null, testing: null };
  const filling = repos.cycles.list(projectId, ['filling'])[0];
  const testing = repos.cycles.list(projectId, ['testing'])[0] ?? repos.cycles.list(projectId, ['full'])[0];
  return { filling: view(repos, filling), testing: view(repos, testing) };
}

/** One line for prompts, the scheduler and the CLI: `cycle 4 filling 3/10 · cycle 3 testing 6/10`. */
export function cycleLine(c: ProjectCycles): string | null {
  const part = (v: CycleView | null) =>
    v
      ? `cycle ${v.seq} ${v.state} ${v.tasks.total}${v.size > 0 ? `/${v.size}` : ` task${v.tasks.total === 1 ? '' : 's'}`}`
      : null;
  const parts = [part(c.filling), part(c.testing)].filter(Boolean);
  return parts.length ? parts.join(' · ') : null;
}

/** Whether a test session of the project other than `runId` is active. */
function otherTestActive(repos: CycleRepos, projectId: string, runId: string): boolean {
  if (!repos.runs) return false;
  return ACTIVE_RUN.flatMap((status) => repos.runs!.list({ project_id: projectId, mode: 'test', status })).some(
    (r) => r.id !== runId && !r.pipeline_step,
  );
}

/** Test sessions that have started: queued and starting ones have not joined a pass yet (VM-1974). */
const STARTED_RUN = ['running', 'idle'] as const;

/**
 * Whether another test session already holds the project's current pass when `run` starts (VM-1974): one that started
 * before it, whose `run.started` came first (status and start time change with that event, so they arrive in start
 * order). A queued session, or one that started at the same time or later, has not joined any pass yet: counting it
 * kept an abandoned testing cycle alive when two sessions were queued together.
 */
function earlierTestStarted(repos: CycleRepos, run: Run): boolean {
  if (!repos.runs) return false;
  const mine = run.started_at ?? null;
  return STARTED_RUN.flatMap((status) => repos.runs!.list({ project_id: run.project_id, mode: 'test', status })).some(
    (r) =>
      r.id !== run.id &&
      !r.pipeline_step &&
      r.started_at !== null &&
      (mine === null || r.started_at < mine || (r.started_at === mine && r.id < run.id)),
  );
}

/**
 * Test passes from run events (wired in app.ts): a started test session starts the pass (the filling cycle closes
 * early as `max_hours` when its oldest review task waited that long, else `no_dev_work`); the pass ends with the
 * project's last active test session. A testing cycle no active test session holds when a session starts is left over
 * from a pass whose end was missed (VM-1874: a master restart, a lost run): it is done first, so the new session
 * starts a pass of its own instead of joining a pass that never ends. Only sessions that started before it hold that
 * pass (VM-1974): sessions queued with it, or started after it, join the new one.
 */
export function cycleRunEvent(repos: CycleRepos, type: string, run: Run | null | undefined, now: number): void {
  // A pipeline agent step's test run (VM-1190) is no test pass (VM-2036).
  if (!run || run.mode !== 'test' || run.pipeline_step || !repos.cycles) return;
  if (type === 'run.started') {
    // A session kept on a usage limit that resumed (VM-2040) is the same run: its pass goes on.
    const first = run.stamps?.first_started_at;
    if (first && run.started_at && first !== run.started_at) return;
    const project = repos.projects.get(run.project_id);
    if (!project) return;
    if (repos.runs && !earlierTestStarted(repos, run)) testPassEnded(repos, run.project_id);
    const settings = cycleSettings(repos, project);
    const state = cycleState(repos, run.project_id, settings);
    const waited = state.oldest_review_at ? (now - Date.parse(state.oldest_review_at)) / 3_600_000 : 0;
    testPassStarted(repos, run.project_id, waited >= settings.max_hours ? 'max_hours' : 'no_dev_work');
    return;
  }
  if (type !== 'run.ended' || !repos.runs || otherTestActive(repos, run.project_id, run.id)) return;
  testPassEnded(repos, run.project_id);
}
