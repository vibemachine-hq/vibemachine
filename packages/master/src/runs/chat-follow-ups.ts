/**
 * Follow-ups (task VM-1002, SPEC §10): what a `follow_up` chat request waits for — a time, the next match of a cron
 * expression, or an event of the session's project (the global controller: any project) — checked against the stored
 * state, so a follow-up whose event happened while the master was down or the session slept still fires. ChatRequests
 * answers it when the condition holds and delivers the instruction to the session.
 *
 * Events that only count after the follow-up was registered (a push, a merge, a succeeded pipeline run) are read from the event
 * log since then; states (a run ended, a task's status, an answer, a job's end) are read as they are now, so a
 * condition that already holds fires at once.
 */
import {
  type ChatRequestFollowUpSpec,
  type EventEnvelope,
  FOLLOW_UP_MAX_AHEAD_S,
  type FollowUpWhen,
  nextCronTime,
  parseCron,
  type Project,
  PROGRESS_JOB_ENDED,
  PROGRESS_RUN_ENDED,
  type Run,
  type Task,
  type TaskStatus,
} from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import { HttpError } from '../errors.js';
import {
  matchesWorkflow,
  type RerunState,
  WORKFLOW_RUN_EVENT,
  type WorkflowRunEventData,
  workflowRunNote,
} from '../git/ci-workflow-runs.js';

export interface ChatFollowUpDeps {
  repos: Pick<Repositories, 'runs' | 'tasks' | 'inbox' | 'jobs' | 'events' | 'projects'> &
    Partial<Pick<Repositories, 'pipelines' | 'pipelineRuns'>>;
  /**
   * Why a project's CI runs cannot be watched (`ci:` follow-ups, VM-1421: no repo on a provider that reports workflow
   * runs), or null when they can; absent = no project can.
   */
  ciProblem?: (projectId: string) => string | null;
  /** Whether a recorded CI run is being run again on its host (VM-2893); absent = nobody can tell. */
  ciRerun?: (repoId: string, runId: string) => Promise<RerunState | null>;
  now?: () => number;
}

/** Whether the condition holds (`met`), or can no longer hold (`met: false`), with a line saying what happened. */
export interface FollowUpOutcome {
  met: boolean;
  note: string;
  /** The CI run it rests on, recorded before the follow-up was set: it may be running again (VM-2893). */
  recorded_run?: { repo_id: string; run: string };
}

/** Workflow run events read per query. */
const CI_EVENTS_PAGE = 500;
/** Most `ci:` follow-ups whose read position is kept. */
const CI_SEEN_MAX = 1000;

const RUN_ENDED: ReadonlySet<string> = new Set(PROGRESS_RUN_ENDED);
const JOB_ENDED: ReadonlySet<string> = new Set(PROGRESS_JOB_ENDED);

/** Task statuses at or past each `task_*` condition. */
const REACHED: Record<'task_review' | 'task_verified' | 'task_done', readonly TaskStatus[]> = {
  task_review: ['review', 'verified', 'done'],
  task_verified: ['verified', 'done'],
  task_done: ['done'],
};

/**
 * Stored event types that can make a follow-up's condition hold; other events (logs, heartbeats, the chat requests'
 * own events) do not trigger a check.
 */
export const FOLLOW_UP_TRIGGER_TYPES: ReadonlySet<string> = new Set([
  'run.ended',
  'run.pushed',
  'run.agent_push',
  'run.merged',
  // The per-task merge on review (VM-1603, workflow v2): the task's work reaches merge_to then (VM-1790).
  'task.merged',
  'task.updated',
  'task.done',
  'task.deleted',
  'inbox.answered',
  'inbox.resolved',
  'job.finished',
  'pipeline.succeeded',
  WORKFLOW_RUN_EVENT,
]);

/** The stored type of an event (activity envelopes carry the row). */
export function storedTypeOf(event: Pick<EventEnvelope, 'type' | 'data'>): string {
  if (event.type !== 'activity') return event.type;
  const t = (event.data as { type?: unknown } | undefined)?.type;
  return typeof t === 'string' ? t : 'activity';
}

export class ChatFollowUps {
  private readonly now: () => number;
  /** Per waiting `ci:` follow-up: the seq of the last workflow run event that was not the awaited one. */
  private readonly ciSeen = new Map<string, number>();

  constructor(private readonly deps: ChatFollowUpDeps) {
    this.now = deps.now ?? Date.now;
  }

  /**
   * At request time: what it refers to exists and belongs to the session's project (the global controller: any), a
   * time is at most 30 days ahead, a cron expression is valid (its next match becomes `at`); a task is stored by key.
   */
  checkSpec(spec: ChatRequestFollowUpSpec, session: Run, project: Project): ChatRequestFollowUpSpec {
    const when = this.checkWhen(spec.when, session, project);
    return { ...spec, when };
  }

  /** The latest moment the follow-up can fire by its own condition (a time), else null. */
  firesAt(spec: ChatRequestFollowUpSpec): number | null {
    const w = spec.when;
    return w.on === 'time' || (w.on === 'cron' && w.at) ? Date.parse(w.at!) : null;
  }

  /** Whether the CI run an outcome rests on is being run again, so the follow-up waits for that attempt (VM-2893). */
  async rerun(outcome: FollowUpOutcome): Promise<RerunState | null> {
    const r = outcome.recorded_run;
    return r && this.deps.ciRerun ? this.deps.ciRerun(r.repo_id, r.run) : null;
  }

  /** Whether the condition holds now (or can no longer hold); null while it waits. */
  outcome(spec: ChatRequestFollowUpSpec, createdAt: string, projectId: string): FollowUpOutcome | null {
    const w = spec.when;
    const r = this.deps.repos;
    switch (w.on) {
      case 'time':
      case 'cron': {
        const at = w.at ? Date.parse(w.at) : NaN;
        if (Number.isNaN(at) || this.now() < at) return null;
        return { met: true, note: `it is ${w.at!.slice(0, 16).replace('T', ' ')} UTC` };
      }
      case 'run_ended': {
        const run = r.runs.get(w.run);
        if (!run) return { met: false, note: `run ${w.run} is gone` };
        if (!RUN_ENDED.has(run.status)) return null;
        return { met: true, note: `run ${run.id} (${run.mode}) ended: ${run.status}` };
      }
      case 'run_pushed': {
        const run = r.runs.get(w.run);
        if (!run) return { met: false, note: `run ${w.run} is gone` };
        const push = r.events
          .list({ types: ['run.pushed', 'run.agent_push'], run_id: run.id, since: createdAt, order: 'asc', limit: 50 })
          .find((e) => e.type === 'run.pushed' || (e.data as { result?: unknown } | null)?.result === 'ok');
        if (push) return { met: true, note: `run ${run.id} pushed: ${push.summary ?? 'its branch'}` };
        if (RUN_ENDED.has(run.status))
          return { met: false, note: `run ${run.id} ended (${run.status}) without a push` };
        return null;
      }
      case 'task_review':
      case 'task_verified':
      case 'task_done':
      case 'task_merged': {
        const task = (w.task_id ? r.tasks.get(w.task_id) : undefined) ?? r.tasks.resolve(w.task);
        if (!task) return { met: false, note: `${w.task} is gone` };
        if (w.on === 'task_merged') {
          const merged = this.mergedSince(task, createdAt);
          if (merged) return { met: true, note: merged };
          if (task.status === 'verified' || task.status === 'done') {
            return { met: true, note: `${task.key} is ${task.status} (merged)` };
          }
        } else if (REACHED[w.on].includes(task.status)) {
          return { met: true, note: `${task.key} is ${task.status}` };
        }
        if (task.status === 'cancelled') return { met: false, note: `${task.key} was cancelled` };
        return null;
      }
      case 'inbox_answered': {
        const item = r.inbox.get(w.item);
        if (!item) return { met: false, note: `inbox item ${w.item} is gone` };
        if (item.answer) {
          const shown = [item.answer.option, item.answer.text].filter(Boolean).join(': ');
          return { met: true, note: `inbox item "${item.title}" was answered${shown ? `: ${shown}` : ''}` };
        }
        if (item.status !== 'open')
          return { met: false, note: `inbox item "${item.title}" is ${item.status} unanswered` };
        return null;
      }
      case 'job_finished': {
        const job = r.jobs.get(w.job);
        if (!job) return { met: false, note: `job ${w.job} is gone` };
        if (!JOB_ENDED.has(job.status)) return null;
        return { met: true, note: `job ${job.id} (${job.kind}) ${job.status}${job.error ? `: ${job.error}` : ''}` };
      }
      case 'deployed': {
        // VM-991: a succeeded pipeline run of the project (of `pipeline` when given) counts as deployed.
        if (!r.pipelineRuns || !r.pipelines) return null;
        // The project named (VM-1112; null: global pipelines), else the session's.
        const scope = w.project_id !== undefined ? w.project_id : projectId;
        // By id: a renamed pipeline is still the one named (VM-2376); ones registered before that have only the name.
        const pipelineId = w.pipeline_id ?? (w.pipeline ? r.pipelines.getByName(scope, w.pipeline)?.id : undefined);
        const gone: FollowUpOutcome = { met: false, note: `pipeline ${w.pipeline} is gone` };
        if (w.pipeline && !pipelineId) return gone;
        // Ended after the registration (VM-1298): "tell me when the running deploy is done" counts that deploy.
        const run = r.pipelineRuns.succeededSince(scope, createdAt, pipelineId, 'ended');
        if (run) return { met: true, note: `pipeline ${run.pipeline_name} succeeded (run ${run.id})` };
        return pipelineId && !r.pipelines.get(pipelineId) ? gone : null;
      }
      case 'ci_finished': {
        // VM-1421: the next run of the workflow (on the branch) that completed after the follow-up was set, also one
        // queued or running then (VM-1710: "trigger it, then follow it"). A pinned run (`ci_run`) counts whenever it
        // completed: its event may be older than the follow-up, and the run may be running again since (VM-2893).
        const scope = w.project_id ?? projectId;
        if (!w.ci_run) {
          const hit = this.nextWorkflowRun(w, scope, createdAt);
          return hit ? { met: true, note: workflowRunNote(hit) } : null;
        }
        const pinned = r.events.list({
          type: WORKFLOW_RUN_EVENT,
          project_id: scope,
          host_run_id: w.ci_run,
          order: 'desc',
          limit: CI_EVENTS_PAGE,
        });
        for (const e of pinned) {
          const d = e.data as unknown as WorkflowRunEventData | null;
          if (d?.trusted !== true || !matchesWorkflow(d, w)) continue;
          const older = Date.parse(e.ts) <= Date.parse(createdAt);
          return {
            met: true,
            note: workflowRunNote(d),
            ...(older ? { recorded_run: { repo_id: d.repo_id, run: d.host_run_id } } : {}),
          };
        }
        return null;
      }
    }
  }

  /**
   * The first recorded run of the workflow that completed since `createdAt`. Webhooks record the runs of every workflow,
   * so the log is read page by page to its end (VM-2884); the next check goes on after the last event this one saw.
   */
  private nextWorkflowRun(
    w: Extract<FollowUpWhen, { on: 'ci_finished' }>,
    projectId: string,
    createdAt: string,
  ): WorkflowRunEventData | undefined {
    const since = Date.parse(createdAt);
    // Follow-ups with the same key wait for the same run, so they may share the position.
    const key = JSON.stringify([projectId, createdAt, w.workflow, w.branch ?? null]);
    let seen = this.ciSeen.get(key);
    this.ciSeen.delete(key);
    for (;;) {
      const page = this.deps.repos.events.list({
        type: WORKFLOW_RUN_EVENT,
        project_id: projectId,
        since: createdAt,
        ...(seen !== undefined ? { after_seq: seen } : {}),
        order: 'asc',
        limit: CI_EVENTS_PAGE,
      });
      for (const e of page) {
        const d = e.data as unknown as WorkflowRunEventData | null;
        // Not past the hit: until the follow-up is answered, a check finds it again.
        if (d?.trusted === true && matchesWorkflow(d, w) && !(Date.parse(d.completed_at) < since)) {
          if (seen !== undefined) this.rememberCiSeen(key, seen);
          return d;
        }
        seen = e.seq;
      }
      if (page.length < CI_EVENTS_PAGE) break;
    }
    if (seen !== undefined) this.rememberCiSeen(key, seen);
    return undefined;
  }

  /** Drops the longest unused position when full (an answered or expired follow-up's); a lost one is only read again. */
  private rememberCiSeen(key: string, seq: number): void {
    this.ciSeen.set(key, seq);
    if (this.ciSeen.size > CI_SEEN_MAX) this.ciSeen.delete(this.ciSeen.keys().next().value!);
  }

  /**
   * A merge of the task into its merge branch after `since`: the per-task merge on review (`task.merged`, VM-1603;
   * VM-1790) or a run-end merge of a run of the task (`run.merged`).
   */
  private mergedSince(task: Task, since: string): string | null {
    const own = this.deps.repos.events.list({
      type: 'task.merged',
      task_id: task.id,
      since,
      order: 'asc',
      limit: 1,
    })[0];
    if (own) return `${task.key} is merged: ${own.summary ?? 'on review'}`;
    for (const e of this.deps.repos.events.list({
      type: 'run.merged',
      project_id: task.project_id,
      since,
      order: 'asc',
      limit: 500,
    })) {
      if (!e.run_id) continue;
      const run = this.deps.repos.runs.get(e.run_id);
      if (run?.task_ids.includes(task.id)) return `${task.key} is merged: ${e.summary ?? `run ${run.id}`}`;
    }
    return null;
  }

  private checkWhen(w: FollowUpWhen, session: Run, project: Project): FollowUpWhen {
    const r = this.deps.repos;
    const mine = (projectId: string | null | undefined) =>
      project.internal === true || projectId === session.project_id;
    const bad = (msg: string) => HttpError.badRequest(msg, { reason: 'invalid_spec' });
    const latest = this.now() + FOLLOW_UP_MAX_AHEAD_S * 1000;
    switch (w.on) {
      case 'time':
        if (Date.parse(w.at) > latest) throw bad('a follow-up waits at most 30 days');
        return w;
      case 'cron': {
        const tz = w.tz ?? 'UTC';
        let next: number | null;
        try {
          parseCron(w.cron);
          next = nextCronTime(w.cron, this.now(), tz);
        } catch (err) {
          throw bad(`cron ${w.cron}${w.tz ? ` (${w.tz})` : ''}: ${(err as Error).message}`);
        }
        if (next === null || next > latest) throw bad(`cron ${w.cron} has no match in the next 30 days`);
        return { ...w, at: new Date(next).toISOString() };
      }
      case 'run_pushed':
      case 'run_ended': {
        const run = r.runs.get(w.run);
        if (!run || !mine(run.project_id)) throw bad(`run ${w.run} is not a run of this project`);
        return w;
      }
      case 'task_review':
      case 'task_merged':
      case 'task_verified':
      case 'task_done': {
        const task = r.tasks.resolve(w.task);
        if (!task || !mine(task.project_id)) throw bad(`${w.task} is not a task of this project`);
        return { on: w.on, task: task.key, task_id: task.id };
      }
      case 'inbox_answered': {
        const item = r.inbox.get(w.item);
        if (!item || !mine(item.project_id)) throw bad(`inbox item ${w.item} is not an item of this project`);
        return w;
      }
      case 'job_finished': {
        const job = r.jobs.get(w.job);
        if (!job || !mine(job.project_id)) throw bad(`job ${w.job} is not a job of this project`);
        return w;
      }
      case 'deployed': {
        if (!r.pipelines) throw HttpError.conflict('this master has no pipelines', { reason: 'not_supported' });
        // VM-1112: a named project (the global controller: any; others: their own), else the session's; the global
        // controller's own (internal) project has no pipelines, so without one it waits for the global pipelines.
        let scope: string | null = session.project_id;
        let named = 'this project';
        if (w.project) {
          const target = r.projects.resolve(w.project);
          if (!target || !mine(target.id)) throw bad(`project ${w.project} is not this session's project`);
          scope = target.id;
          named = `project ${target.slug}`;
        } else if (project.internal === true) {
          scope = null;
          named = 'the global pipelines';
        }
        const pipeline = w.pipeline ? r.pipelines.getByName(scope, w.pipeline) : undefined;
        if (w.pipeline && !pipeline) throw bad(`no pipeline ${w.pipeline} in ${named}`);
        // What the master sets is never taken from the caller.
        const { pipeline_id: _pipeline, project_id: _project, ...asked } = w;
        return {
          ...asked,
          ...(pipeline ? { pipeline_id: pipeline.id } : {}),
          ...(scope === session.project_id && !w.project ? {} : { project_id: scope }),
        };
      }
      case 'ci_finished': {
        // VM-1421: a named project (the global controller: any; others: their own), else the session's; the global
        // controller's own project has no repos, so it must name one.
        let target = project;
        if (w.project) {
          const named = r.projects.resolve(w.project);
          if (!named || !mine(named.id)) throw bad(`project ${w.project} is not this session's project`);
          target = named;
        } else if (project.internal === true) {
          throw bad(`name the project whose CI to watch: ci:${w.workflow}${w.branch ? `@${w.branch}` : ''}#<project>`);
        }
        const problem = this.deps.ciProblem
          ? this.deps.ciProblem(target.id)
          : 'this master does not watch CI workflow runs';
        if (problem) throw bad(`cannot wait for ${w.workflow} in project ${target.slug}: ${problem}`);
        const workflow = w.workflow.trim();
        if (!workflow) throw bad('ci: needs a workflow name');
        return {
          on: 'ci_finished',
          workflow,
          ...(w.branch ? { branch: w.branch } : {}),
          ...(w.ci_run ? { ci_run: w.ci_run } : {}),
          ...(target.id !== session.project_id ? { project: target.slug, project_id: target.id } : {}),
        };
      }
    }
  }
}
