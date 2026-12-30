/**
 * Document-only tasks close at review without a test run (VM-2736, SPEC §4.3): a research task
 * (`task_types.research.test_verification` off, the default) or a task that asks for it (`test_verification: false`),
 * once every run that worked on it is known to have changed nothing but documents (`task_types.research.write_paths`)
 * and its work is on the merge branch. Whatever is not known — a lost run, a failed push, changed paths nobody could
 * list, a run from before this record — means a normal test run.
 *
 * What a run changed is kept on the run (`stamps.doc_changes`): one entry per merge on review, one per exit of its
 * session. The activity log is pruned, so it cannot answer this.
 */
import type { Config, EventEnvelope, Run, Task } from '@vibem/shared';
import { pathInGlobs } from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import { eventOf } from '../push/service.js';
import { projectConfigOf } from '../runs/side-modes.js';
import type { TaskActor, TaskService } from './service.js';
import { mergeNamesRun, mergeTaskRepo, unmergedDependency } from './test-scope.js';

/** Starts the note of a task closed without a test run; the activity summary repeats such a note. */
export const DOCUMENTS_ONLY_PREFIX = 'No test run: ';

/** The master and the node cut longer path lists (500 on review, 2000 at the run end): a full list may miss some. */
const REVIEW_PATHS_MAX = 500;
const EXIT_PATHS_MAX = 2000;
const ENTRIES_MAX = 200;

const ACTIVE: ReadonlySet<Run['status']> = new Set(['queued', 'starting', 'running', 'idle']);
const SYSTEM: TaskActor = { kind: 'controller', actor: 'system' };

type Repos = Pick<Repositories, 'runs' | 'tasks' | 'config' | 'projects'>;

/** Adds what a run changed (per repo the paths, null = they could not be listed) to `stamps.doc_changes`. */
export function recordDocChange(
  repos: Pick<Repositories, 'runs' | 'config' | 'projects'>,
  runId: string,
  change: {
    at: string;
    changed: Readonly<Record<string, readonly string[] | null>>;
    unknown?: boolean;
    final?: boolean;
  },
): void {
  const run = repos.runs.get(runId) as Run | undefined;
  if (!run) return;
  const allowed = projectConfigOf(repos, run.project_id).task_types.research.write_paths;
  const max = change.final ? EXIT_PATHS_MAX : REVIEW_PATHS_MAX;
  const lists = Object.entries(change.changed);
  const outside = lists.flatMap(([repo, paths]) =>
    (paths ?? []).filter((p) => !pathInGlobs(p, allowed)).map((p) => `${repo}:${p}`),
  );
  const unknown = change.unknown || lists.some(([, paths]) => paths === null || paths.length >= max);
  const entry = {
    at: change.at,
    outside: outside.slice(0, 5),
    ...(unknown ? { unknown: true } : {}),
    ...(change.final ? { final: true } : {}),
  };
  repos.runs.update(runId, { stamps: { doc_changes: [...(run.stamps.doc_changes ?? []), entry].slice(-ENTRIES_MAX) } });
}

/** Why the task may close without a test run when its runs changed only documents; null = it always gets one. */
export function documentReviewReason(
  task: Pick<Task, 'type' | 'test_verification' | 'verification' | 'owner_check'>,
  config: Pick<Config, 'task_types'>,
): string | null {
  // Merge work and designs have reviews of their own; extra checks (VM-1746) and a run's part of an owner check
  // (VM-3124) are a test run's.
  if (task.type === 'merge' || task.type === 'design' || task.verification?.trim() || task.owner_check) return null;
  if (task.test_verification === false) return 'the task asks for none when only documents changed';
  if (task.test_verification === true || task.type !== 'research') return null;
  return config.task_types.research.test_verification
    ? null
    : 'research tasks need none when only documents changed (task_types.research.test_verification)';
}

/** Whether everything an active run pushed is on the merge branch through this task's review (VM-1603). */
function reviewLanded(task: Task, run: Run): boolean {
  const merged = Object.entries(task.merged ?? {}).filter(([, m]) => m.run_id === run.id);
  if (!merged.length) return false;
  return Object.entries(run.pushed ?? {}).every(([repo, tip]) =>
    merged.some(([name, m]) => name === repo && m.sha === tip.sha),
  );
}

/** Whether every repo an ended run committed to reached its merge branch: at its end, or through a merge task. */
function runLanded(repos: Repos, run: Run): boolean {
  const landed = new Set(run.stamps.landed_repos ?? []);
  const open = [...new Set((run.commits ?? []).map((c) => c.repo))].filter((r) => !landed.has(r));
  if (!open.length) return true;
  const merges = repos.tasks
    .list(run.project_id, { status: ['verified', 'done'] })
    .filter((t) => t.type === 'merge' && mergeNamesRun(t, run));
  return open.every((repo) => merges.some((t) => mergeTaskRepo(t.title) === repo));
}

/**
 * How many runs worked on the task when all of them changed only documents and their work is merged; null = not (yet)
 * so, or not known.
 */
export function documentRuns(repos: Repos, task: Task): number | null {
  const runs = (repos.runs.list({ project_id: task.project_id, task_id: task.id }) as Run[]).filter(
    (r) => r.mode !== 'test',
  );
  let worked = 0;
  for (const run of runs) {
    const active = ACTIVE.has(run.status);
    if (!active && !run.started_at) continue; // never got to work
    const changes = run.stamps.doc_changes ?? [];
    // What the run merged for other tasks before this one was started is not this task's work.
    const own = changes.filter((c) => c.final || !task.started_at || c.at >= task.started_at);
    if (own.some((c) => c.unknown || c.outside.length > 0)) return null;
    if (active) {
      if (!reviewLanded(task, run)) return null;
    } else {
      if (!changes.some((c) => c.final) || run.stamps.merge_pending?.length || !runLanded(repos, run)) return null;
    }
    worked++;
  }
  return worked || null;
}

/** Closes document-only tasks in review, driven by the events that can make them ready to close. */
export class DocumentReviews {
  constructor(private readonly opts: { repos: Repos; tasks: Pick<TaskService, 'act' | 'openSubtasks'> }) {}

  onEvent(envelope: EventEnvelope): void {
    const event = eventOf(envelope);
    const data = event.data as { task?: Task; run?: Run; to?: string };
    if (event.type === 'run.ended' && data.run) this.afterRun(data.run.id);
    if (event.type !== 'task.updated' || !data.task) return;
    if (data.to === 'review') this.close(data.task.id);
    // A merge task that brought a conflicting branch in: the tasks that waited for it.
    if (data.task.type === 'merge' && (data.to === 'done' || data.to === 'verified')) {
      const merge = data.task.id;
      for (const t of this.opts.repos.tasks.list(data.task.project_id, { status: 'review' })) {
        if (t.depends_on.includes(merge)) this.close(t.id);
      }
    }
  }

  /** The run ended, or its merge ran. */
  afterRun(runId: string): void {
    for (const id of this.opts.repos.runs.get(runId)?.task_ids ?? []) this.close(id);
  }

  /** Closes the task when it is in review and qualifies; returns whether it did. */
  close(taskId: string): boolean {
    const { repos, tasks } = this.opts;
    const task = repos.tasks.get(taskId);
    if (!task || task.status !== 'review') return false;
    const config = projectConfigOf(repos, task.project_id);
    const why = documentReviewReason(task, config);
    if (!why || tasks.openSubtasks(task).length || unmergedDependency(repos, task, new Map())) return false;
    // A test run already works on it: it answers.
    const active = (['queued', 'starting', 'running', 'idle'] as const).flatMap((status) =>
      repos.runs.list({ project_id: task.project_id, task_id: task.id, mode: 'test', status }),
    );
    if (active.length) return false;
    const runs = documentRuns(repos, task);
    if (runs === null) return false;
    const paths = config.task_types.research.write_paths.join(', ');
    tasks.act(
      task,
      'verify',
      SYSTEM,
      `${DOCUMENTS_ONLY_PREFIX}${runs === 1 ? 'its run' : `its ${runs} runs`} changed only documents (${paths}); ${why}.`,
    );
    return true;
  }
}
