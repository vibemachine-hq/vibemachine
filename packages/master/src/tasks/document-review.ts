/**
 * Document-only tasks close at review without a test run (VM-2736, SPEC §4.3): a research or test task
 * (`task_types.<type>.test_verification` off, the default; VM-3175) or a task that asks for it (`test_verification: false`),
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
import { activeHolders } from './claims.js';
import type { TaskActor, TaskService } from './service.js';
import { mergeNamesRun, mergeTaskRepo, unmergedDependency } from './test-scope.js';

/** Starts the note of a task closed without a test run; the activity summary repeats such a note. */
export const DOCUMENTS_ONLY_PREFIX = 'No test run: ';

/** The master and the node cut longer path lists (500 on review, 2000 at the run end): a full list may miss some. */
const REVIEW_PATHS_MAX = 500;
const EXIT_PATHS_MAX = 2000;
const ENTRIES_MAX = 200;

const ACTIVE: ReadonlySet<Run['status']> = new Set(['queued', 'starting', 'running', 'idle']);
/** Fields that decide whether a test run is needed: a change of one in review applies at once (VM-3175). */
const DECIDING = new Set(['test_verification', 'type', 'verification']);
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
  if (task.test_verification === true || (task.type !== 'research' && task.type !== 'test')) return null;
  return config.task_types[task.type].test_verification
    ? null
    : `${task.type} tasks need none when only documents changed (task_types.${task.type}.test_verification)`;
}

/** Why a task that asks for no test run (`test_verification: false`) gets one whatever its runs changed. */
function alwaysTested(task: Task): string | null {
  if (task.test_verification !== false) return null;
  if (task.type === 'merge') return 'a merge task always gets one';
  if (task.type === 'design') return 'a design waits for its own review';
  if (task.verification?.trim()) return 'the task has extra checks (verification)';
  return task.owner_check ? "a test run does the run's part of its owner check" : null;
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
 * How many runs worked on the task when all of them changed only documents and their work is merged; else what is not
 * (yet) so, or not known.
 */
export function documentRuns(repos: Repos, task: Task): number | string {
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
    const outside = [...new Set(own.flatMap((c) => c.outside))];
    if (outside.length) return `run ${run.id} changed more than documents: ${outside.slice(0, 5).join(', ')}`;
    if (own.some((c) => c.unknown)) return `what run ${run.id} changed is not fully known`;
    if (active) {
      if (!reviewLanded(task, run)) return `run ${run.id} has not ended and its work is not merged yet`;
    } else {
      if (!changes.some((c) => c.final)) return `what run ${run.id} changed is not known (no report of its end)`;
      if (run.stamps.merge_pending?.length || !runLanded(repos, run))
        return `the work of run ${run.id} is not merged yet`;
    }
    worked++;
  }
  return worked || 'no run is known to have worked on it';
}

/** Closes document-only tasks in review, driven by the events that can make them ready to close. */
export class DocumentReviews {
  constructor(private readonly opts: { repos: Repos; tasks: Pick<TaskService, 'act' | 'openSubtasks'> }) {}

  onEvent(envelope: EventEnvelope): void {
    const event = eventOf(envelope);
    const data = event.data as { task?: Task; run?: Run; to?: string; fields?: string[] };
    if (event.type === 'run.ended' && data.run) this.afterRun(data.run.id);
    if (event.type !== 'task.updated' || !data.task) return;
    if (data.to === 'review') this.close(data.task.id);
    else if (data.fields?.some((f) => DECIDING.has(f))) {
      this.close(data.task.id, { chosen: data.fields.includes('test_verification') });
    }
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

  /**
   * Closes the task when it is in review and qualifies; returns whether it did. `chosen`: somebody just said it needs no
   * test run, which also counts for one working on it (the task service tells that run to clean up).
   */
  close(taskId: string, opts: { chosen?: boolean } = {}): boolean {
    const task = this.opts.repos.tasks.get(taskId);
    const found = task && this.check(task, opts.chosen);
    if (!found || 'blocker' in found) return false;
    this.opts.tasks.act(task, 'verify', SYSTEM, `${DOCUMENTS_ONLY_PREFIX}${found.note}`);
    return true;
  }

  /**
   * Why a task in review that needs no test run for documents alone still waits for one (VM-3175); null when it is not
   * in review, or always gets a test run anyway.
   */
  blocker(task: Task): string | null {
    const found = this.check(task);
    return found && 'blocker' in found ? found.blocker : null;
  }

  /** The closing note, or what keeps the task in review; null = nobody asked for it to close by itself. */
  private check(task: Task, chosen = false): { note: string } | { blocker: string } | null {
    if (task.status !== 'review') return null;
    const { repos, tasks } = this.opts;
    const config = projectConfigOf(repos, task.project_id);
    const why = documentReviewReason(task, config);
    if (!why) {
      const blocker = alwaysTested(task);
      return blocker ? { blocker } : null;
    }
    const open = tasks.openSubtasks(task);
    if (open.length) return { blocker: `it has open subtasks: ${open.map((t) => t.key).join(', ')}` };
    const unmerged = unmergedDependency(repos, task, new Map());
    if (unmerged) return { blocker: unmerged };
    const runs = documentRuns(repos, task);
    if (typeof runs === 'string') return { blocker: runs };
    // A test run already works on it: it answers.
    const testing = chosen ? undefined : activeHolders(repos, task).find((r) => r.mode === 'test');
    if (testing) return { blocker: `test run ${testing.id} (${testing.status}) has it already` };
    const paths = config.task_types.research.write_paths.join(', ');
    return {
      note: `${runs === 1 ? 'its run' : `its ${runs} runs`} changed only documents (${paths}); ${why}.`,
    };
  }
}
