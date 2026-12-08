/**
 * CI failures on a merge branch become bug tasks (SPEC §17.13, tasks VM-14, VM-1356): one open task per repo, branch
 * and check (`CI failed: <check> on <branch> (<repo>)`, type bug, priority 1, label `ci`); a later failure of the same
 * check is a note on it. Webhook deliveries (`webhooks/git.ts`) and the provider sync's polling of the branch head's
 * checks (`provider-sync.ts`, for masters webhooks cannot reach) share these rules, so either path finds the task the
 * other filed. The poller also closes the task once the check passes again on the branch.
 */
import type { JsonObject, Repo, Task } from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import type { EventBus } from '../events/index.js';
import type { TaskActor, TaskService } from '../tasks/service.js';

/** What a CI failure is about. */
export interface CiFailure {
  branch: string;
  sha: string;
  /** Check name (status context, workflow job name). */
  context: string;
  url: string | null;
  description: string;
}

/** Title of the task of a CI failure on a merge branch (one open task per repo, branch and check). */
export const ciTaskTitle = (f: Pick<CiFailure, 'context' | 'branch'>, repo: string) =>
  `CI failed: ${f.context} on ${f.branch} (${repo})`.slice(0, 200);

/** Statuses of a CI task that is still open (a new failure notes it instead of filing another). */
const OPEN = ['backlog', 'ready', 'in_progress', 'review', 'blocked', 'waiting'] as const;
const SYSTEM: TaskActor = { kind: 'controller', actor: 'system' };
const HANDOFF_MAX = 60_000;

export interface CiTaskDeps {
  repos: Pick<Repositories, 'tasks'>;
  tasks: Pick<TaskService, 'create' | 'handoff'>;
  events?: EventBus | undefined;
}

/** The note line of a failure: check, branch, short sha, reason and link. */
export function ciFailureLine(f: CiFailure): string {
  return (
    `CI check \`${f.context}\` failed on \`${f.branch}\`${f.sha ? ` at ${f.sha.slice(0, 12)}` : ''}` +
    `${f.description ? `: ${f.description}` : ''}${f.url ? ` (${f.url})` : ''}`
  );
}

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

/** Appends a section to a task's handoff (capped). */
export function noteTask(deps: Pick<CiTaskDeps, 'tasks'>, task: Task, section: string): void {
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
        `make the check pass again.`,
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
