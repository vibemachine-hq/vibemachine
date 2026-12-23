/**
 * Progress cards (task VM-1001, SPEC §10): what a `progress` chat request follows — a job or a run of the session's
 * project (the global controller: any) — read for the card (status, progress, elapsed, the last log lines), and its
 * outcome once it ended. ChatRequests answers the card with that outcome when the job or run ends.
 */
import {
  type ChatProgressStatus,
  type ChatRequestProgressAnswer,
  type ChatRequestProgressSpec,
  type EventEnvelope,
  type Job,
  type Project,
  type ProgressRef,
  type Run,
  PROGRESS_JOB_ENDED,
  PROGRESS_LOG_LINES,
  PROGRESS_RUN_ENDED,
  runLogEntryLines,
  SCHEDULED_MODES,
} from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import { HttpError } from '../errors.js';
import { PIPELINE_RUN_JOB } from '../pipelines/executor.js';
import type { RunLogService } from './run-log.js';

export interface ChatProgressDeps {
  repos: Pick<Repositories, 'jobs' | 'runs' | 'projects'>;
  /** A run's system log (its tail on the card); without it a run card shows no lines. */
  runLog?: Pick<RunLogService, 'list'>;
}

const JOB_ENDED: ReadonlySet<string> = new Set(PROGRESS_JOB_ENDED);
const RUN_ENDED: ReadonlySet<string> = new Set(PROGRESS_RUN_ENDED);
const RUN_STOPPABLE: ReadonlySet<string> = new Set(['queued', 'starting', 'running']);

/** The id of the job or run an event says ended (`job.finished`, `run.ended`). */
export function endedRefOf(event: Pick<EventEnvelope, 'type' | 'data'>): ProgressRef | undefined {
  const data = event.data as { job?: { id?: unknown }; run?: { id?: unknown } } | undefined;
  if (event.type === 'job.finished' && typeof data?.job?.id === 'string') return { type: 'job', id: data.job.id };
  if (event.type === 'run.ended' && typeof data?.run?.id === 'string') return { type: 'run', id: data.run.id };
  return undefined;
}

export class ChatProgress {
  constructor(private readonly deps: ChatProgressDeps) {}

  /** At request time: the job or run exists and the session may follow it; fills the default title. */
  checkSpec(spec: ChatRequestProgressSpec, session: Run, project: Project): ChatRequestProgressSpec {
    const target = this.find(spec.ref);
    if (!target) {
      throw HttpError.badRequest(`${spec.ref.type} ${spec.ref.id} not found`, { reason: 'invalid_spec' });
    }
    const ownProject = spec.ref.type === 'job' ? (target as Job).project_id : (target as Run).project_id;
    // The global controller (internal project) follows anything; a project's sessions only their project's work.
    if (!project.internal && ownProject !== session.project_id) {
      throw HttpError.badRequest(`${spec.ref.type} ${spec.ref.id} is not of this project`, {
        reason: 'invalid_spec',
      });
    }
    const label = spec.ref.type === 'job' ? `Job ${(target as Job).kind}` : `Run ${(target as Run).mode}`;
    return { ...spec, title: spec.title ?? label };
  }

  /** What the card shows now. */
  status(ref: ProgressRef): ChatProgressStatus {
    if (ref.type === 'job') {
      const job = this.load(ref) as Job;
      const ended = JOB_ENDED.has(job.status);
      return {
        ref,
        label: job.kind,
        status: job.status,
        ended,
        ok: job.status === 'succeeded',
        percent: job.progress.percent,
        message: job.progress.message || null,
        error: job.error,
        created_at: job.created_at,
        started_at: job.started_at,
        ended_at: job.ended_at,
        log: this.deps.repos.jobs.logTail(job.id, PROGRESS_LOG_LINES).map((l) => l.line),
        can_stop: !ended && !job.cancel_requested,
        can_retry: ended && job.status !== 'succeeded' && job.kind !== PIPELINE_RUN_JOB,
        open_path: `/jobs?job=${job.id}`,
        project: null,
      };
    }
    const run = this.load(ref) as Run;
    const ended = RUN_ENDED.has(run.status);
    const slug = (this.deps.repos.projects.get(run.project_id) as Project | undefined)?.slug ?? null;
    const lines = (this.deps.runLog?.list(run.id) ?? []).flatMap(runLogEntryLines);
    return {
      ref,
      label: run.mode,
      status: run.status,
      ended,
      ok: run.status === 'succeeded',
      percent: null,
      message: null,
      error: ended && run.status !== 'succeeded' ? run.reason : null,
      created_at: run.created_at,
      started_at: run.started_at,
      ended_at: run.ended_at,
      log: lines.slice(-PROGRESS_LOG_LINES),
      can_stop: RUN_STOPPABLE.has(run.status),
      can_retry: ended && run.status !== 'succeeded' && retryableMode(run.mode),
      open_path: slug ? `/projects/${encodeURIComponent(slug)}/runs/${run.id}` : '/activity',
      project: slug,
    };
  }

  /** The outcome once it ended, else undefined. */
  outcome(ref: ProgressRef, retries: number): ChatRequestProgressAnswer | undefined {
    const s = this.status(ref);
    if (!s.ended) return undefined;
    const from = s.started_at ?? s.created_at;
    const duration = s.ended_at ? Math.max(0, Math.round((Date.parse(s.ended_at) - Date.parse(from)) / 1000)) : null;
    return {
      ref,
      status: s.status,
      ok: s.ok,
      error: s.ok ? null : s.error,
      started_at: s.started_at,
      ended_at: s.ended_at,
      duration_s: Number.isFinite(duration) ? duration : null,
      retries,
    };
  }

  /** The API call a Retry makes with the owner's rights: the job again, or a new run like the ended one. */
  retryCall(ref: ProgressRef): { method: 'POST'; path: string; body?: Record<string, unknown> } {
    const s = this.status(ref);
    if (ref.type === 'job' && s.label === PIPELINE_RUN_JOB) {
      throw HttpError.conflict(`job ${ref.id} is a pipeline run: rerun it on its page`, { reason: 'not_retryable' });
    }
    if (!s.can_retry) {
      throw HttpError.conflict(`${ref.type} ${ref.id} is ${s.status}: only one that ended without success retries`, {
        reason: 'not_retryable',
      });
    }
    if (ref.type === 'job') return { method: 'POST', path: `/jobs/${ref.id}/retry` };
    const run = this.load(ref) as Run;
    return {
      method: 'POST',
      path: `/projects/${run.project_id}/runs`,
      body: {
        mode: run.mode,
        ...(run.task_ids[0] ? { task: run.task_ids[0] } : {}),
        ...(run.lane_id ? { lane: run.lane_id } : {}),
      },
    };
  }

  private find(ref: ProgressRef): Job | Run | undefined {
    return ref.type === 'job'
      ? this.deps.repos.jobs.get(ref.id)
      : (this.deps.repos.runs.get(ref.id) as Run | undefined);
  }

  private load(ref: ProgressRef): Job | Run {
    const found = this.find(ref);
    if (!found) throw HttpError.notFound(`${ref.type} ${ref.id} not found`);
    return found;
  }
}

function retryableMode(mode: string): boolean {
  return (SCHEDULED_MODES as readonly string[]).includes(mode);
}
