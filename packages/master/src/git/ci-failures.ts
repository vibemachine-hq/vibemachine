/**
 * CI failures on a merge branch become bug tasks (SPEC §17.13, tasks VM-14, VM-1356): one open task per repo, branch
 * and check (`CI failed: <check> on <branch> (<repo>)`, type bug, priority 1, label `ci`); a later failure of the same
 * check is a note on it. Webhook deliveries (`webhooks/git.ts`) and the provider sync's polling of the branch head's
 * checks (`provider-sync.ts`, for masters webhooks cannot reach) share these rules, so either path finds the task the
 * other filed. The poller also closes the task once the check passes again on the branch.
 *
 * Closed CI tasks (VM-1402): a failure at a commit a cancelled or done CI task of that check already names is the same
 * failure delivered again (a webhook retry, the next poll) and files nothing; when that task was cancelled by a run as a
 * duplicate of a task that is still open, later failures of the check are notes on that task instead. A failure at a
 * new commit files a task as before.
 *
 * One task per workflow run (VM-1897): a failure names its run (GitHub Actions: the job's `run_id`, the run's id, or
 * the `/actions/runs/<id>` of its URL). An open task that already names the run — the task another job of the same
 * run filed, or a bug a controller filed about that run — gets the failure as a note instead of a new task. A new run
 * whose failing tests an older open task already names is folded into that task once its log is read
 * (`ci-log-attach.ts`).
 */
import type { JsonObject, Repo, Task, TaskStatus } from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import type { EventBus } from '../events/index.js';
import { DUPLICATE_NOTICE_PREFIX } from '../tasks/duplicate-notice.js';
import type { TaskActor, TaskService } from '../tasks/service.js';

/** What a CI failure is about. */
export interface CiFailure {
  branch: string;
  sha: string;
  /** Check name (status context, workflow job name). */
  context: string;
  url: string | null;
  description: string;
  /** The workflow run (GitHub Actions run id) when the payload names it; else read from `url`. */
  run?: string | null;
}

/** The workflow run of a failure: its own `run`, else the `/actions/runs/<id>` of its URL (VM-1897). */
export function ciRunOf(f: Pick<CiFailure, 'run' | 'url'>): string | null {
  return f.run || /\/actions\/runs\/(\d+)/.exec(f.url ?? '')?.[1] || null;
}

/** Does the text name this run id (as a whole number: `runs/123`, `run 123`, `#123`)? */
export function namesRun(text: string, run: string): boolean {
  return run.length >= 4 && new RegExp(`(?<![0-9])${run}(?![0-9])`).test(text);
}

const taskText = (t: Task) => `${t.title}\n${t.description}\n${t.handoff ?? ''}`;

/**
 * The open task that names a failure's workflow run (VM-1897), if any: a CI task of the project first, else any open
 * task (e.g. a bug a controller filed about that run).
 */
export function openRunTask(repos: Pick<Repositories, 'tasks'>, projectId: string, run: string): Task | undefined {
  const open = repos.tasks.list(projectId, { status: [...OPEN] }).filter((t) => namesRun(taskText(t), run));
  // The run's own CI task (its description names the run) before an older one a job of the run was folded into.
  const ci = open.filter((t) => t.labels.includes('ci'));
  return ci.find((t) => namesRun(t.description, run)) ?? ci[0] ?? open[0];
}

/** Title of the task of a CI failure on a merge branch (one open task per repo, branch and check). */
export const ciTaskTitle = (f: Pick<CiFailure, 'context' | 'branch'>, repo: string) =>
  `CI failed: ${f.context} on ${f.branch} (${repo})`.slice(0, 200);

/** Statuses of a CI task that is still open (a new failure notes it instead of filing another). */
const OPEN: readonly TaskStatus[] = ['backlog', 'ready', 'in_progress', 'review', 'blocked', 'waiting'];
const CLOSED: readonly TaskStatus[] = ['cancelled', 'done'];
/** The statuses a run cancels a duplicate from (the duplicate notice's key names it, VM-885). */
const DUPLICATE_FROM: readonly TaskStatus[] = ['backlog', 'ready'];
const SYSTEM: TaskActor = { kind: 'controller', actor: 'system' };
const HANDOFF_MAX = 60_000;

export interface CiTaskDeps {
  /** `inbox`: the duplicate notices, which name the task a cancelled CI task duplicates (VM-1402). */
  repos: Pick<Repositories, 'tasks'> & Partial<Pick<Repositories, 'inbox'>>;
  tasks: Pick<TaskService, 'create' | 'handoff'>;
  events?: EventBus | undefined;
}

/** The note line of a failure: check, branch, short sha, reason and link. */
export function ciFailureLine(f: CiFailure): string {
  const run = ciRunOf(f);
  return (
    `${ciFailureHead(f)}${run ? ` in run ${run}` : ''}` +
    `${f.description ? `: ${f.description}` : ''}${f.url ? ` (${f.url})` : ''}`
  );
}

/** The start of a failure's line: check, branch and commit (the same failure reported twice has the same head). */
const ciFailureHead = (f: CiFailure) =>
  `CI check \`${f.context}\` failed on \`${f.branch}\`${f.sha ? ` at ${f.sha.slice(0, 12)}` : ''}`;

/** The open CI task of a repo, branch and check, if any. */
export function openCiTask(
  repos: Pick<Repositories, 'tasks'>,
  projectId: string,
  repo: Pick<Repo, 'name'>,
  f: Pick<CiFailure, 'context' | 'branch'>,
): Task | undefined {
  const title = ciTaskTitle(f, repo.name);
  return repos.tasks.list(projectId, { status: [...OPEN] }).find((t) => t.title === title);
}

/** Does the task's text name a failure at this commit (`at <sha12>`, the failure line)? */
const namesSha = (t: Task, sha: string) => Boolean(sha) && `${t.description}\n${t.handoff ?? ''}`.includes(`at ${sha}`);

/** The task a run cancelled `task` as a duplicate of (its duplicate notice, VM-885), if any. */
function duplicateOriginal(repos: CiTaskDeps['repos'], task: Task): Task | undefined {
  if (!repos.inbox || task.status !== 'cancelled') return undefined;
  for (const from of DUPLICATE_FROM) {
    const notice = repos.inbox.byDedupKey(`${DUPLICATE_NOTICE_PREFIX}${from}:${task.id}`);
    const id = notice?.task_ids.find((t) => t !== task.id);
    if (id) return repos.tasks.get(id);
  }
  return undefined;
}

/** Appends a section to a task's handoff (capped). */
export function noteTask(deps: { tasks: Pick<TaskService, 'handoff'> }, task: Task, section: string): void {
  const handoff = task.handoff?.trim() ? `${task.handoff.trim()}\n\n${section}` : section;
  deps.tasks.handoff(task, handoff.slice(-HANDOFF_MAX), SYSTEM);
}

/**
 * A failure on a merge branch: files the bug task, or notes the open one (`task_noted`). With `once` (the poller) a
 * failure at a commit the open task already names is `seen` and changes nothing, so every pass does not note it again.
 */
export function fileCiFailure(
  deps: CiTaskDeps,
  repo: Repo,
  f: CiFailure,
  source: string,
  opts: { once?: boolean } = {},
): { action: 'task_created' | 'task_noted' | 'seen'; task: Task } {
  const line = ciFailureLine(f);
  // Another job of the same workflow run, or a task someone filed about that run (VM-1897): one task per run.
  const run = ciRunOf(f);
  const ofRun = run ? openRunTask(deps.repos, repo.project_id, run) : undefined;
  if (ofRun) {
    // The same job's failure again (a webhook retry, the next poll, the run's own event after its job's).
    if (taskText(ofRun).includes(ciFailureHead(f))) return { action: 'seen', task: ofRun };
    const ci = ofRun.labels.includes('ci');
    noteTask(
      deps,
      ofRun,
      `## ${ci ? 'Another job of the same CI run failed' : `CI run ${run} failed (no task filed: this task names the run)`}\n- ${line}`,
    );
    publishCiFailed(deps, repo, f, [ofRun.id], `CI ${f.context} failed in run ${run} on ${f.branch} (${ofRun.key})`);
    return { action: 'task_noted', task: ofRun };
  }
  const open = openCiTask(deps.repos, repo.project_id, repo, f);
  if (open) {
    const sha = f.sha.slice(0, 12);
    if (opts.once && sha && `${open.description}\n${open.handoff ?? ''}`.includes(`at ${sha}`)) {
      return { action: 'seen', task: open };
    }
    noteTask(deps, open, `## CI failed again\n- ${line}`);
    publishCiFailed(deps, repo, f, [open.id], `CI ${f.context} failed again on ${f.branch} (${open.key})`);
    return { action: 'task_noted', task: open };
  }
  // Closed CI tasks of this check, newest first (VM-1402).
  const title = ciTaskTitle(f, repo.name);
  const closed = deps.repos.tasks.list(repo.project_id, { status: [...CLOSED] }).filter((t) => t.title === title);
  const sha = f.sha.slice(0, 12);
  for (const t of closed) {
    const original = duplicateOriginal(deps.repos, t);
    if (!original || !OPEN.includes(original.status)) continue;
    // Cancelled as a duplicate of a task that is still open: that task gets the failure (once per commit).
    if (namesSha(original, sha)) return { action: 'seen', task: original };
    noteTask(deps, original, `## CI failed again (${t.key} was cancelled as a duplicate of this task)\n- ${line}`);
    publishCiFailed(deps, repo, f, [original.id], `CI ${f.context} failed again on ${f.branch} (${original.key})`);
    return { action: 'task_noted', task: original };
  }
  const filed = closed.find((t) => namesSha(t, sha));
  // The same failure again after its task was closed: nothing new.
  if (filed) return { action: 'seen', task: filed };
  const task = deps.tasks.create(
    repo.project_id,
    {
      title: ciTaskTitle(f, repo.name),
      type: 'bug',
      priority: 1,
      labels: ['ci'],
      source,
      description:
        `${line}\n\nRepo \`${repo.name}\`, branch \`${f.branch}\`. Find the cause from the CI log, fix it and ` +
        `make the check pass again.${run ? ' Other failed jobs of the same run are added to this task.' : ''}`,
      acceptance: [`the \`${f.context}\` check passes on \`${f.branch}\``],
    },
    SYSTEM,
  );
  publishCiFailed(deps, repo, f, [task.id], `CI ${f.context} failed on ${f.branch}: ${task.key}`);
  return { action: 'task_created', task };
}

/** `git.ci_failed` for the activity feed and notifications. */
export function publishCiFailed(
  deps: Pick<CiTaskDeps, 'events'>,
  repo: Pick<Repo, 'name' | 'project_id'>,
  f: CiFailure,
  taskIds: string[],
  summary: string,
): void {
  deps.events?.publish({
    type: 'git.ci_failed',
    actor: 'system',
    project_id: repo.project_id,
    summary: `${summary} (${repo.name})`,
    ...(taskIds[0] ? { task_id: taskIds[0] } : {}),
    data: {
      repo: repo.name,
      branch: f.branch,
      sha: f.sha,
      context: f.context,
      url: f.url,
      task_ids: taskIds,
    } as JsonObject,
  });
}
