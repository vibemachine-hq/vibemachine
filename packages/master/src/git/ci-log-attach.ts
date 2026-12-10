/**
 * CI-failure tasks carry the failing job's log (task VM-1382): on `git.ci_failed` (a filed or noted CI task, from the
 * webhook or the provider sync) whose check links a GitHub Actions job, the job's log is read through the project's
 * git provider; its last lines go to the task as an attachment (`ci-log-<job>.txt`) and its highlights (failed tests,
 * summaries, errors) into the task's handoff, both redacted. Once per job: the handoff names the job it carries.
 */
import type { EventEnvelope, Repo, Task } from '@vibem/shared';
import type { ArtifactService } from '../artifacts/service.js';
import type { Repositories } from '../db/index.js';
import type { TaskService } from '../tasks/service.js';
import { noteTask } from './ci-failures.js';
import { actionsJobOf, CI_TAIL_DEFAULT, logHighlights, logTail } from './ci-logs.js';
import { remoteName } from './provider-sync.js';
import type { ProjectGit } from './providers.js';

/** Highlight lines a handoff section carries at most (the attachment has the tail). */
const HANDOFF_HIGHLIGHTS = 60;

export interface CiLogAttachDeps {
  repos: Pick<Repositories, 'repos' | 'tasks'>;
  gitFor: Pick<ProjectGit, 'forProject'>;
  tasks: Pick<TaskService, 'handoff'>;
  artifacts?: Pick<ArtifactService, 'attachToTask'> | undefined;
  /** The master's redactor (vault values and secret shapes). */
  redact?: (text: string) => string;
  log?: (msg: string, data?: Record<string, unknown>) => void;
}

export type CiLogAttachResult =
  'attached' | 'not_actions' | 'no_task' | 'seen' | 'no_repo' | 'unsupported' | 'no_log' | 'failed';

/** The handoff heading that marks a job's log as carried (and keeps it from being read twice). */
export const ciLogHeading = (job: string) => `## CI log of job ${job}`;

export class CiLogAttacher {
  /** Jobs read or being read by this process (a webhook and a poll may report the same failure at once). */
  private readonly jobs = new Set<string>();

  constructor(private readonly deps: CiLogAttachDeps) {}

  /** Event bus listener: `git.ci_failed` (an activity row) starts a read in the background. */
  onEvent(event: Pick<EventEnvelope, 'type' | 'data'>): void {
    // Activity rows without a WS type travel as `activity` with the row as data.
    if (event.type !== 'activity') return;
    const row = event.data as { type?: string; project_id?: string | null; data?: unknown } | null;
    if (row?.type !== 'git.ci_failed' || !row.project_id) return;
    void this.attach({ project_id: row.project_id, data: row.data }).catch((err: unknown) =>
      this.deps.log?.('CI log attachment failed', { err: err instanceof Error ? err.message : String(err) }),
    );
  }

  async attach(event: { project_id: string; data: unknown }): Promise<CiLogAttachResult> {
    const d = (event.data ?? {}) as {
      repo?: string;
      branch?: string;
      sha?: string;
      context?: string;
      url?: string | null;
      task_ids?: string[];
    };
    const job = actionsJobOf(d.url);
    if (!job) return 'not_actions';
    const task = d.task_ids?.[0] ? this.deps.repos.tasks.get(d.task_ids[0]) : undefined;
    if (!task) return 'no_task';
    if (this.jobs.has(job.job) || carries(task, job.job)) return 'seen';
    const repo = this.deps.repos.repos.list(event.project_id).find((r: Repo) => r.name === d.repo);
    const remote = repo ? remoteName(repo) : null;
    if (!repo || !remote) return 'no_repo';
    const git = this.deps.gitFor.forProject(event.project_id);
    if (!git.ciJobLog) return 'unsupported';
    this.jobs.add(job.job);
    let text: string | null;
    try {
      text = await git.ciJobLog(remote, job.job);
    } catch (err) {
      this.jobs.delete(job.job); // a later failure report may try again (e.g. after the App got Actions: Read)
      this.deps.log?.('CI log read failed', { job: job.job, err: err instanceof Error ? err.message : String(err) });
      return 'failed';
    }
    if (text === null) {
      this.jobs.delete(job.job);
      return 'no_log';
    }
    const redact = this.deps.redact ?? ((s: string) => s);
    const { lines, tail } = logTail(text, CI_TAIL_DEFAULT);
    const shown = Math.min(lines, CI_TAIL_DEFAULT);
    const highlights = logHighlights(text).slice(0, HANDOFF_HIGHLIGHTS);
    const name = `ci-log-${job.job}.txt`;
    let attached = false;
    if (this.deps.artifacts) {
      const head =
        `# CI check ${d.context ?? '?'} on ${d.branch ?? '?'}${d.sha ? ` at ${d.sha.slice(0, 12)}` : ''}\n` +
        `# ${d.url}\n# the last ${shown} of ${lines} lines (timestamps and colours removed)\n\n`;
      try {
        await this.deps.artifacts.attachToTask({
          task,
          files: [{ name, mime: 'text/plain', kind: 'file', bytes: Buffer.from(redact(`${head}${tail}\n`)) }],
          actor: 'system',
        });
        attached = true;
      } catch (err) {
        this.deps.log?.('CI log attachment failed', {
          job: job.job,
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }
    // The task as it is now (the handoff may have changed while the log was read).
    const fresh = this.deps.repos.tasks.get(task.id) ?? task;
    const section = [
      ciLogHeading(job.job),
      ...(highlights.length ? ['Highlights:', '```', ...highlights.map(redact), '```'] : ['No highlights found.']),
      attached
        ? `The last ${shown} lines are attached as \`${name}\` (runs on the task find it in their workspace; ` +
          `vibem artifact ls --task ${task.key}).`
        : `Last lines:\n\`\`\`\n${redact(tail.split('\n').slice(-40).join('\n'))}\n\`\`\``,
    ].join('\n');
    noteTask(this.deps, fresh, section);
    return 'attached';
  }
}

/** Does the task already carry this job's log? */
function carries(task: Task, job: string): boolean {
  return `${task.description}\n${task.handoff ?? ''}`.includes(ciLogHeading(job));
}
