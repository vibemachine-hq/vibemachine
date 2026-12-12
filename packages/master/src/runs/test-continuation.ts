/**
 * Test runs verify the whole review queue (task VM-511). Sonnet test runs kept ending after one verified task while
 * many waited, so a test run that writes its summary while `vibem next` would still give it a task, time is left and
 * `cycle.size` (VM-1606; `prompt_builder.test.max_tasks` before) is not reached gets one continuation nudge: the summary is stored, and the answer
 * (printed by `vibem summary`) tells it how many tasks still wait. Once per run (`run.continue_nudge` event).
 */
import { resolveConfig, type ConfigOverrides, type Run } from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import type { EventBus } from '../events/index.js';
import type { TaskService } from '../tasks/service.js';
import { runDeadline } from '../tasks/deadline.js';

export const CONTINUE_NUDGE_EVENT = 'run.continue_nudge';
const ACTIVE = new Set<Run['status']>(['starting', 'running']);

export interface TestContinuationDeps {
  repos: Pick<Repositories, 'projects' | 'config' | 'events'>;
  tasks: Pick<TaskService, 'testBacklog'>;
  events?: Pick<EventBus, 'publish'>;
}

export interface TestContinuation {
  /** Tasks `vibem next` can still give the run. */
  waiting: number;
  /** What the run is told (printed by `vibem summary`). */
  message: string;
}

/** The task ids a run verified or rejected (`task.updated` events with its actor), by run id (task VM-511). */
export function settledByRuns(
  repos: Pick<Repositories, 'events'>,
  projectId: string | undefined,
  since: string,
): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const e of repos.events.list({
    ...(projectId ? { project_id: projectId } : {}),
    type: 'task.updated',
    actor: 'run',
    since,
  })) {
    const data = e.data as { task?: { id?: string }; action?: string };
    if (!data.task?.id || (data.action !== 'verify' && data.action !== 'reject')) continue;
    const runId = e.actor.slice('run:'.length);
    let set = out.get(runId);
    if (!set) out.set(runId, (set = new Set()));
    set.add(data.task.id);
  }
  return out;
}

/** Tasks a run verified or rejected so far. */
export function settledByRun(repos: Pick<Repositories, 'events'>, run: Run): number {
  return settledByRuns(repos, run.project_id, run.created_at).get(run.id)?.size ?? 0;
}

/**
 * The nudge for a test run that writes its summary (task VM-511), or null: not a running test run, nudged before,
 * near its deadline (`min_minutes_for_new_task`), `cycle.size` settled, or nothing left for it. Records the nudge.
 */
export function testContinuation(
  deps: TestContinuationDeps,
  run: Run,
  now: number = Date.now(),
): TestContinuation | null {
  if (run.mode !== 'test' || !ACTIVE.has(run.status)) return null;
  const { repos } = deps;
  if (repos.events.list({ project_id: run.project_id, type: CONTINUE_NUDGE_EVENT, run_id: run.id, limit: 1 }).length) {
    return null;
  }
  const project = repos.projects.get(run.project_id);
  if (!project) return null;
  let maxTasks: number;
  try {
    maxTasks = resolveConfig({
      global: (repos.config.get()?.data ?? {}) as ConfigOverrides,
      project: project.config_overrides as ConfigOverrides,
    }).config.cycle.size;
  } catch {
    return null;
  }
  const deadline = runDeadline(repos, project, run);
  if (deadline) {
    const left = Math.floor((deadline.at - now) / 60_000);
    if (left < Math.max(1, deadline.min_minutes_for_new_task)) return null;
  }
  const settled = settledByRun(repos, run);
  if (settled >= maxTasks) return null;
  const waiting = deps.tasks.testBacklog(project.id, run.id);
  if (waiting === 0) return null;
  const tasks = `${waiting} task${waiting === 1 ? '' : 's'}`;
  const message =
    `Not done yet: ${tasks} still wait${waiting === 1 ? 's' : ''} in review and time is left (you settled ${settled} ` +
    `of at most ${maxTasks}). Continue with \`vibem next\`: verify or reject each task it gives you, then call ` +
    '`vibem next` again. End only when it has no task, the cycle size is reached or it answers ' +
    '`too_late_in_run`; then write the summary again and say which of these ended the run.';
  const event = {
    type: CONTINUE_NUDGE_EVENT,
    actor: 'system',
    project_id: run.project_id,
    run_id: run.id,
    summary: `test run tried to end with ${tasks} waiting in review; nudged to continue with vibem next`,
    data: { waiting, settled, max_tasks: maxTasks },
  };
  if (deps.events) deps.events.publish(event);
  else repos.events.append(event);
  return { waiting, message };
}
