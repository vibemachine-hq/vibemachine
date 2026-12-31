/**
 * Automatic failure diagnosis (task VM-1022, SPEC §6.4 "Failure diagnosis"). A failed or lost run (not one the owner stopped, not a chat,
 * not one the OOM retry starts again), a failed merge and a merge run's own conflict (a first conflict is routine: it
 * becomes a merge task) become a diagnosis: the facts (run, mode,
 * status, reason, tasks, node, the last steps of the system log, the merge) go to the project controller — to the
 * global controller when the failure is the platform's (a lost run, a failed controller, a placement, dispatch, image
 * or container step) — which classifies it (flaky → retry once, task problem → reopen it with a note, config → propose
 * a fix to the owner, a platform-level cause → report the facts to the owner, else none; VM-1733: no instruction to file
 * VibeMachine bugs, `bug` stays for a controller with its own bug-filing skill) and reports the outcome with `vibem diagnosis done`. The
 * owner gets one notice line per cause: the outcome, or the facts when the controller is not asked.
 *
 * `failures.auto_diagnose`: `act` (default) as above · `notify` the owner gets the facts as a notice, no controller
 * turn · `off` nothing. Repeats of a cause within {@link GROUP_WINDOW_MS} are grouped into the same diagnosis (count,
 * runs; its notice's title shows ×N) and never sent again. At most {@link DIAGNOSES_PER_HOUR} (6) new causes per project
 * go to a controller in an hour; the rest are held: the owner gets their facts.
 */
import {
  DIAGNOSES_PER_HOUR,
  resolveConfig,
  type ActivityEvent,
  type ConfigOverrides,
  type Diagnosis,
  type DiagnosisFacts,
  type DiagnosisKind,
  type DiagnosisOutcomeRequest,
  type DiagnosisTarget,
  type EventEnvelope,
  type InboxItem,
  type Job,
  type JsonObject,
  type Project,
  type Run,
} from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import { HttpError } from '../errors.js';
import type { EventBus } from '../events/bus.js';
import { isScriptExit } from '../jobs/script-exit.js';

/** Repeats of a cause seen within this window join its diagnosis. */
export const GROUP_WINDOW_MS = 24 * 3_600_000;
/** Runs kept per diagnosis. */
const RUN_IDS_MAX = 20;
/** System log entries in the facts. */
const LOG_LINES = 8;
const LINE_MAX = 300;

/** Steps whose failure is the platform's, not the task's (the global controller diagnoses those). */
const PLATFORM_STEPS = new Set(['placement', 'dispatch', 'secrets', 'tools', 'image', 'container']);

export const OUTCOME_LABELS: Record<NonNullable<Diagnosis['outcome']>, string> = {
  retry: 'retried',
  reopen: 'task reopened',
  fix: 'fix proposed',
  report: 'reported to the owner',
  none: 'nothing to do',
  bug: 'bug filed',
};

export interface DiagnosisServiceOptions {
  repos: Pick<
    Repositories,
    'diagnoses' | 'runs' | 'runLog' | 'tasks' | 'projects' | 'config' | 'inbox' | 'nodes' | 'jobs'
  >;
  events?: EventBus;
  /** A notice to the owner (`InboxService.notice`). */
  notice: (projectId: string, text: string, taskIds: string[]) => InboxItem;
  /** Closes a notice nobody needs to read any more (`InboxService.resolve`). */
  closeNotice: (item: InboxItem, actor: string) => void;
  /** The diagnosis as a card for the project controller (`ControllerEvents.open`, VM-3159). */
  sendProject?: (project: Project, text: string, d: Diagnosis) => Promise<unknown>;
  /** The same for the global controller. */
  sendGlobal?: (text: string, d: Diagnosis) => Promise<unknown>;
  now?: () => number;
  onError?: (err: unknown) => void;
}

/** A failure seen on the event stream, before grouping. */
export interface Failure {
  project: Project;
  kind: DiagnosisKind;
  facts: DiagnosisFacts;
  target: DiagnosisTarget;
}

export class DiagnosisService {
  private off: (() => void) | undefined;

  constructor(private readonly opts: DiagnosisServiceOptions) {}

  private get repos() {
    return this.opts.repos;
  }

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  start(): void {
    if (this.off || !this.opts.events) return;
    this.off = this.opts.events.subscribe((e) => {
      try {
        const failure = this.failureOf(e);
        if (failure) this.open(failure);
      } catch (err) {
        this.opts.onError?.(err);
      }
    });
  }

  stop(): void {
    this.off?.();
    this.off = undefined;
  }

  private config(project: Project) {
    return resolveConfig({
      global: (this.repos.config.get()?.data ?? {}) as ConfigOverrides,
      project: project.config_overrides as ConfigOverrides,
    }).config.failures;
  }

  /** The failure an event reports, or null (stored events arrive as `activity` envelopes carrying the row). */
  failureOf(e: EventEnvelope): Failure | null {
    const row = (e.type === 'activity' ? e.data : e) as unknown as Partial<ActivityEvent> & { data?: JsonObject };
    const type = row.type;
    // `run.oom_retry_failed`: the retry that `run.ended` announced could not start (VM-2480).
    if (type === 'run.ended' || type === 'run.oom_retry_failed')
      return this.runFailure(row.data as { run?: Run; oom_retry?: { retry?: boolean } });
    if (type === 'run.merge_conflict' || type === 'run.merge_failed') {
      return this.mergeFailure(type, row.project_id ?? null, row.run_id ?? null, row.data as MergeData);
    }
    if (type === 'job.finished') return this.jobFailure((row.data as { job?: Job } | undefined)?.job);
    return null;
  }

  /**
   * A job that ended failed while the job of its kind and owner before it failed the same way (task VM-1122): one
   * failure is left to the job's own retries and the owner; a second in a row is a pattern. A success in between
   * resets it; cancelled jobs do not count. A project's job goes to its controller, any other (global, node, internal
   * project) to the global controller under the internal project. A test-machine script's own non-zero exit is an
   * answer to its run, not a failure (VM-2336).
   */
  private jobFailure(job: Job | undefined): Failure | null {
    if (!job || job.status !== 'failed' || isScriptExit(job)) return null;
    const previous = this.repos.jobs.previousEnded(job);
    if (!previous || previous.status !== 'failed') return null;
    const reason = clip(job.error ?? 'no error recorded');
    const sameCause = (j: Job) => normalizedReason(clip(j.error ?? 'no error recorded')) === normalizedReason(reason);
    if (!sameCause(previous)) return null;
    const own = job.project_id ? (this.repos.projects.get(job.project_id) as Project | undefined) : undefined;
    if (own?.status === 'deleted') return null;
    const project =
      own && !own.internal ? own : (this.repos.projects.list().find((p) => p.internal) as Project | undefined);
    if (!project) return null;
    const node = job.node_id ? (this.repos.nodes.get(job.node_id)?.name ?? job.node_id) : null;
    return {
      project,
      kind: 'job_failed',
      target: project.internal ? 'global' : 'project',
      facts: {
        run_id: null,
        mode: null,
        status: job.status,
        reason,
        task_keys: [],
        node,
        log: this.repos.jobs.logTail(job.id, LOG_LINES).map((l) => clip(l.line)),
        merge: null,
        job: { id: job.id, kind: job.kind, exit_code: exitCodeOf(job), previous_id: previous.id },
      },
    };
  }

  private runFailure(data: { run?: Run; oom_retry?: { retry?: boolean } } | undefined): Failure | null {
    const run = data?.run;
    // `stopped` is the owner's (or a controller's) stop, `limited` a usage limit: neither is a failure to diagnose.
    if (!run || (run.status !== 'failed' && run.status !== 'lost')) return null;
    // Chats are the owner's own sessions; a run the OOM retry starts again is being handled (VM-322).
    if (run.mode === 'chat' || data?.oom_retry?.retry) return null;
    const project = this.repos.projects.get(run.project_id) as Project | undefined;
    if (!project || project.status === 'deleted') return null;
    const log = this.repos.runLog.list(run.id);
    const failedStep = [...log].reverse().find((l) => l.state === 'failed');
    const lines = log.slice(-LOG_LINES).map((l) => clip(`${l.step} ${l.state}${l.detail ? `: ${l.detail}` : ''}`));
    if (failedStep && !log.slice(-LOG_LINES).includes(failedStep)) {
      lines.unshift(clip(`${failedStep.step} failed${failedStep.detail ? `: ${failedStep.detail}` : ''}`));
    }
    const platform =
      run.status === 'lost' ||
      run.mode === 'controller' ||
      project.internal === true ||
      (failedStep !== undefined && PLATFORM_STEPS.has(failedStep.step));
    const taskKeys = (run.task_ids ?? [])
      .map((id) => this.repos.tasks.get(id)?.key)
      .filter((k): k is string => Boolean(k));
    return {
      project,
      kind: 'run_failed',
      target: platform ? 'global' : 'project',
      facts: {
        run_id: run.id,
        mode: run.mode,
        status: run.status,
        reason: clip(run.reason ?? 'no reason recorded'),
        task_keys: taskKeys,
        node: run.node_id ? (this.repos.nodes.get(run.node_id)?.name ?? run.node_id) : null,
        log: lines,
        merge: null,
      },
    };
  }

  private mergeFailure(
    type: 'run.merge_conflict' | 'run.merge_failed',
    projectId: string | null,
    runId: string | null,
    data: MergeData | undefined,
  ): Failure | null {
    if (!projectId || !data?.result || data.terminal_id) return null;
    const project = this.repos.projects.get(projectId) as Project | undefined;
    if (!project || project.status === 'deleted') return null;
    const r = data.result;
    const reason =
      type === 'run.merge_conflict'
        ? `${data.branch} conflicts with ${data.base}`
        : `${data.branch} could not be merged into ${data.base}: ${r.message ?? r.status}`;
    const run = runId ? (this.repos.runs.get(runId) as Run | undefined) : undefined;
    // A first conflict is routine: the platform files a merge task and a merge run resolves it. Only a merge run's own
    // conflict (the merge task did not resolve it) is a problem to diagnose.
    if (type === 'run.merge_conflict' && run?.mode !== 'merge') return null;
    return {
      project,
      kind: type === 'run.merge_conflict' ? 'merge_conflict' : 'merge_failed',
      target: project.internal ? 'global' : 'project',
      facts: {
        run_id: runId,
        mode: run?.mode ?? null,
        status: r.status ?? (type === 'run.merge_conflict' ? 'conflict' : 'error'),
        reason: clip(reason),
        task_keys: (run?.task_ids ?? [])
          .map((id) => this.repos.tasks.get(id)?.key)
          .filter((k): k is string => Boolean(k)),
        node: null,
        log: [],
        merge: { branch: data.branch ?? '', repo: data.repo ?? '', base: data.base ?? '', task: data.task ?? null },
      },
    };
  }

  /** Groups the failure into its cause's diagnosis, or opens one (sent to a controller, or held for the owner). */
  open(f: Failure): Diagnosis | null {
    const cfg = this.config(f.project);
    if (cfg.auto_diagnose === 'off') return null;
    const now = this.now();
    const cause = causeOf(f);
    const title = titleOf(f);
    const existing = this.repos.diagnoses.latestOfCause(
      f.project.id,
      cause,
      new Date(now - GROUP_WINDOW_MS).toISOString(),
    );
    if (existing) return this.group(existing, f, now);

    const sentLastHour = this.repos.diagnoses
      .list(f.project.id, { since: new Date(now - 3_600_000).toISOString(), limit: 500 })
      .filter((d) => d.status !== 'held').length;
    const controller = f.target === 'global' ? this.opts.sendGlobal : this.opts.sendProject;
    // The global controller's own failure is never sent to it (it would diagnose itself in a loop): the owner gets it.
    const selfFailure = isSelfFailure(f, f.project);
    const why =
      cfg.auto_diagnose === 'notify'
        ? null
        : selfFailure
          ? 'the Controller itself failed'
          : !controller
            ? 'no controller to diagnose it'
            : sentLastHour >= DIAGNOSES_PER_HOUR
              ? `${sentLastHour} failures already went to the controller this hour (at most ${DIAGNOSES_PER_HOUR})`
              : undefined;
    const held = why !== undefined;
    let d = this.repos.diagnoses.create({
      at: new Date(now).toISOString(),
      project_id: f.project.id,
      kind: f.kind,
      cause,
      title,
      facts: f.facts,
      target: f.target,
      status: held ? 'held' : 'sent',
      count: 1,
      run_ids: f.facts.run_id ? [f.facts.run_id] : [],
      outcome: null,
      note: null,
      ref: null,
      notice_id: null,
    });
    if (held) {
      const notice = this.opts.notice(f.project.id, heldNotice(d, why), this.taskIds(f.project.id, f.facts));
      d = this.repos.diagnoses.update(d.id, { notice_id: notice.id }) ?? d;
    } else {
      const text = requestMessage(d, f.project);
      const sent = f.target === 'global' ? this.opts.sendGlobal!(text, d) : this.opts.sendProject!(f.project, text, d);
      void sent.catch((err: unknown) => this.opts.onError?.(err));
    }
    this.publish('diagnosis.opened', d, `failure ${held ? 'noted' : 'sent for diagnosis'}: ${d.title}`);
    return d;
  }

  /** A repeat of a known cause: counted on its diagnosis (and its notice's title), never sent again. */
  private group(d: Diagnosis, f: Failure, now: number): Diagnosis {
    const runIds = f.facts.run_id && !d.run_ids.includes(f.facts.run_id) ? [...d.run_ids, f.facts.run_id] : d.run_ids;
    const updated =
      this.repos.diagnoses.update(d.id, {
        count: d.count + 1,
        run_ids: runIds.slice(-RUN_IDS_MAX),
        last_seen_at: new Date(now).toISOString(),
      }) ?? d;
    if (updated.notice_id) {
      const item = this.repos.inbox.get(updated.notice_id);
      if (item && item.status === 'open') {
        this.repos.inbox.update(item.id, { title: withCount(item.title, updated.count) });
      }
    }
    return updated;
  }

  list(projectId: string, filter: { status?: Diagnosis['status']; limit?: number } = {}): Diagnosis[] {
    return this.repos.diagnoses.list(projectId, filter);
  }

  get(id: string): Diagnosis {
    const d = this.repos.diagnoses.get(id);
    if (!d) throw HttpError.notFound('diagnosis not found');
    return d;
  }

  /**
   * The owner sends a held diagnosis to its controller (VM-2828), past the hourly limit and `notify`. Its notice ("not
   * sent to a controller") closes; the outcome comes back as a new one.
   */
  async send(id: string, actor: string): Promise<Diagnosis> {
    const d = this.get(id);
    if (d.status !== 'held') throw HttpError.conflict(`the diagnosis is ${d.status}, not held`, { reason: 'not_held' });
    const project = this.repos.projects.get(d.project_id) as Project | undefined;
    if (!project || project.status === 'deleted') throw HttpError.notFound('project not found');
    if (isSelfFailure(d, project)) {
      throw HttpError.conflict('the Controller itself failed: it cannot diagnose its own failure', {
        reason: 'controller_failed',
      });
    }
    const { sendProject, sendGlobal } = this.opts;
    const deliver =
      d.target === 'global'
        ? sendGlobal && ((text: string) => sendGlobal(text, d))
        : sendProject && ((text: string) => sendProject(project, text, d));
    if (!deliver) throw HttpError.conflict('there is no controller to send it to', { reason: 'no_controller' });
    // Marked first, so a second click meanwhile does not send it twice; a refused message puts it back.
    const sent = this.repos.diagnoses.update(d.id, { status: 'sent' }) ?? d;
    try {
      await deliver(requestMessage(sent, project));
    } catch (err) {
      if (this.repos.diagnoses.get(d.id)?.status === 'sent') this.repos.diagnoses.update(d.id, { status: 'held' });
      throw err;
    }
    const now = this.repos.diagnoses.get(d.id) ?? sent;
    // An outcome reported meanwhile is in that notice: then it stays for the owner to read.
    if (now.status === 'sent') this.closeOpenNotice(d, actor);
    this.publish('diagnosis.opened', now, `failure sent for diagnosis by ${actor}: ${now.title}`);
    return now;
  }

  /** Closes the diagnosis' notice when it is still open; whether there was one. */
  private closeOpenNotice(d: Diagnosis, actor: string): boolean {
    const item = d.notice_id ? this.repos.inbox.get(d.notice_id) : undefined;
    if (item?.status !== 'open') return false;
    this.opts.closeNotice(item, actor);
    return true;
  }

  /**
   * The outcome: recorded, and one notice line for the owner (a held one's notice gets it too). The owner's own outcome
   * (VM-2828) needs no notice: the open one takes the line and closes.
   */
  report(id: string, input: DiagnosisOutcomeRequest, actor: string): Diagnosis {
    const d = this.get(id);
    const at = new Date(this.now()).toISOString();
    const ref = this.refKey(input.ref);
    let updated =
      this.repos.diagnoses.update(d.id, {
        status: 'done',
        outcome: input.outcome,
        note: input.note.trim(),
        ref,
        done_at: at,
      }) ?? d;
    const line = outcomeLine(updated);
    const previous = updated.notice_id ? this.repos.inbox.get(updated.notice_id) : undefined;
    if (previous && previous.status === 'open') {
      this.repos.inbox.update(previous.id, { title: line.split('\n')[0]!, context: line });
      if (actor === 'owner') this.closeOpenNotice(updated, actor);
    } else if (actor !== 'owner') {
      const notice = this.opts.notice(d.project_id, line, this.taskIds(d.project_id, d.facts, ref));
      updated = this.repos.diagnoses.update(d.id, { notice_id: notice.id }) ?? updated;
    }
    this.publish('diagnosis.done', updated, `failure diagnosed by ${actor}: ${updated.title}`);
    return updated;
  }

  /** The key of the task an outcome names (of any project: a bug may be filed elsewhere); 400 when there is none (VM-2930). */
  private refKey(ref: string | undefined): string | null {
    const given = ref?.trim();
    if (!given) return null;
    const task = this.repos.tasks.resolve(given);
    if (!task) {
      throw HttpError.badRequest(`There is no task ${given}: name an existing task or leave it out.`, { field: 'ref' });
    }
    return task.key;
  }

  private taskIds(projectId: string, facts: DiagnosisFacts, ref: string | null = null): string[] {
    return [...facts.task_keys, ...(ref ? [ref] : [])]
      .map((k) => this.repos.tasks.resolve(k))
      .filter((t) => t !== undefined && t.project_id === projectId)
      .map((t) => t!.key);
  }

  private publish(type: 'diagnosis.opened' | 'diagnosis.done', d: Diagnosis, summary: string): void {
    this.opts.events?.publish({
      type,
      actor: 'system',
      project_id: d.project_id,
      ...(d.facts.run_id ? { run_id: d.facts.run_id } : {}),
      summary,
      data: {
        diagnosis: { id: d.id, kind: d.kind, status: d.status, outcome: d.outcome, title: d.title, count: d.count },
      } as never,
    });
  }
}

/** A failure of the global controller itself: it never diagnoses those. */
function isSelfFailure(f: Pick<Failure, 'target' | 'facts'>, project: Project): boolean {
  return f.target === 'global' && project.internal === true && f.facts.mode === 'controller';
}

interface MergeData {
  branch?: string;
  repo?: string;
  base?: string;
  task?: string | null;
  terminal_id?: string;
  result?: { status?: string; message?: string };
}

const clip = (text: string, max = LINE_MAX) => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);

/**
 * The grouping key: the kind, the mode (runs) or repo (merges), and the reason with what differs between repeats of
 * one cause stripped (ULIDs, hashes, task keys, numbers, paths of runs).
 */
export function causeOf(f: Pick<Failure, 'kind' | 'facts'>): string {
  const reason = normalizedReason(f.facts.reason);
  const where =
    f.kind === 'run_failed'
      ? (f.facts.mode ?? '')
      : f.kind === 'job_failed'
        ? (f.facts.job?.kind ?? '')
        : (f.facts.merge?.repo ?? '');
  return `${f.kind}:${where}:${reason}`;
}

/** A failure reason with what differs between repeats of one cause stripped. */
function normalizedReason(reason: string): string {
  return reason
    .toLowerCase()
    .replace(/\b[0-9a-hjkmnp-tv-z]{26}\b/g, '<id>')
    .replace(/\bvibem\/(?:run|chat)-[^\s:]+/g, '<branch>')
    .replace(/\b[0-9a-f]{7,64}\b/g, '<sha>')
    .replace(/\b[a-z][a-z0-9]*-\d+\b/g, '<key>')
    .replace(/\d+(?:\.\d+)?/g, '#')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
}

/** The exit code a failed job reports: `result.exit_code`, else `exit code N` / `exited with N` in its error. */
function exitCodeOf(job: Job): number | null {
  const code = job.result?.['exit_code'];
  if (typeof code === 'number' && Number.isInteger(code)) return code;
  const m = /\bexit(?:ed)?(?: with)?(?: code)?[: ]+(-?\d+)\b/i.exec(job.error ?? '');
  return m ? Number(m[1]) : null;
}

function titleOf(f: Failure): string {
  const run = f.facts.run_id ? ` ${f.facts.run_id.slice(-6)}` : '';
  if (f.kind === 'run_failed')
    return clip(`${f.facts.mode ?? 'run'} run${run} ${f.facts.status}: ${f.facts.reason}`, 200);
  if (f.kind === 'job_failed')
    return clip(`job ${f.facts.job?.kind ?? ''} failed twice in a row: ${f.facts.reason}`, 200);
  return clip(`merge of run${run}: ${f.facts.reason}`, 200);
}

/** `title (×3)`: the count of grouped failures in a notice title. */
function withCount(title: string, count: number): string {
  const base = title.replace(/ \(×\d+\)$/, '');
  return count > 1 ? `${base} (×${count})` : base;
}

function factLines(d: Diagnosis): string[] {
  const f = d.facts;
  const lines = [
    f.run_id ? `- run: ${f.run_id}${f.mode ? ` (${f.mode})` : ''}${f.node ? ` on node ${f.node}` : ''}` : null,
    f.job
      ? `- job: ${f.job.id} (${f.job.kind})${f.node ? ` on node ${f.node}` : ''}${
          f.job.exit_code !== null ? `, exit code ${f.job.exit_code}` : ''
        }; the job before it${f.job.previous_id ? ` (${f.job.previous_id})` : ''} failed the same way`
      : null,
    `- status: ${f.status}`,
    `- reason: ${f.reason}`,
    f.task_keys.length ? `- tasks: ${f.task_keys.join(', ')}` : null,
    f.merge
      ? `- merge: ${f.merge.branch} (${f.merge.repo}) into ${f.merge.base}${f.merge.task ? `, merge task ${f.merge.task}` : ''}`
      : null,
    f.log.length
      ? `- ${f.job ? 'job log (last lines)' : 'system log (last steps)'}:\n${f.log.map((l) => `    ${l}`).join('\n')}`
      : null,
  ];
  return lines.filter((l): l is string => l !== null);
}

/** The diagnosis request a controller gets. */
export function requestMessage(d: Diagnosis, project: Project): string {
  const where = d.target === 'global' ? `platform-level, project ${project.slug}` : `project ${project.slug}`;
  return [
    `[VibeMachine] Failure diagnosis ${d.id} (${where}): ${d.title}`,
    '',
    ...factLines(d),
    '',
    d.kind === 'job_failed'
      ? 'Diagnose it: read the job (`vibem job show <job>`, `vibem job logs <job>`, the one before it) and classify the cause:'
      : 'Diagnose it: read the run (`vibem run show <run>`, `vibem run log <run>`, its tasks) and classify the cause:',
    '- flaky or transient (a test that passes alone, a lost connection, a busy node) → retry it once;',
    "- the task's own problem (unclear acceptance, wrong approach) → reopen the task with a note;",
    '- configuration (limits, image, credentials, settings) → propose the fix to the owner (an owner action);',
    '- a platform-level cause (VibeMachine itself, the node, the runtime) → report it: the cause and the facts for the owner;',
    '- already handled or nothing to do → none.',
    'Repeats of the same cause within a day are grouped into this diagnosis: do not handle them twice.',
    `Then report it, one line for the owner: \`vibem diagnosis done ${d.id} --outcome retry|reopen|fix|report|none ` +
      '-m "<cause and what you did>" [--ref <task key>]`.',
  ].join('\n');
}

function heldNotice(d: Diagnosis, why: string | null): string {
  const head = `Failure: ${d.title}`;
  const note = why
    ? `Not sent to a controller: ${why}.`
    : 'Not diagnosed automatically (failures.auto_diagnose notify).';
  return [head, '', ...factLines(d), '', note, `Diagnosis ${d.id}.`].join('\n');
}

/** The owner's line for a diagnosed failure. */
export function outcomeLine(d: Diagnosis): string {
  const outcome = d.outcome ? OUTCOME_LABELS[d.outcome] : 'open';
  const ref = d.ref ? ` (${d.ref})` : '';
  return [
    withCount(`Failure diagnosed, ${outcome}${ref}: ${d.title}`, d.count),
    '',
    d.note ?? '',
    '',
    ...factLines(d),
    d.count > 1 ? `Seen ${d.count} times since ${d.created_at.slice(0, 16).replace('T', ' ')} Z.` : '',
    `Diagnosis ${d.id}.`,
  ]
    .filter((l, i, all) => l !== '' || (i > 0 && all[i - 1] !== ''))
    .join('\n');
}
