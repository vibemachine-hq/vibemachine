/**
 * Deferred follow-ups (task VM-887, SPEC §4.3 "Follow-ups", VM-803 T-followups): "do X when Y merges, is deployed or
 * an inbox item is answered". A follow-up is a task in `backlog` (never offered to a run) plus a trigger row; nobody is
 * asked about it before the trigger holds. Then a `dev` follow-up becomes `ready` and a `controller` one goes to the
 * project controller as a message (queued for its usage limit like any controller message). Event `followup.fired`.
 *
 * Triggers:
 * - `merged:<KEY>` — the task is `done`: a task reaches done only after a test run verified its work on the merge
 *   branch (VM-529), so its merge commit is on `merge_to`.
 * - `deployed:<KEY>[@<pipeline>]` — merged, and a pipeline run that started after the task was done succeeded: of
 *   `<pipeline>`, or of any pipeline of the project without one (VM-991: pipelines replace environments). `@master`
 *   (unless the project has a pipeline called `master`) is the platform itself: the running master was built after the
 *   task was done.
 * - `answered:<inbox id>` — the item has an answer (answered, auto-resolved or resolved with one); the answer is added
 *   to the follow-up as a task note.
 *
 * Checked when a follow-up is created (a trigger that already holds fires at once), on every event of its project
 * (after the commit) and by a periodic sweep (a master restart with a new build, missed events).
 *
 * Cancelled (VM-1792/1793, event `followup.cancelled`) when it can no longer be acted on: its own task was cancelled,
 * done or deleted (the owner dropped the work, or someone did it), or its trigger can never hold — the trigger task
 * was cancelled or deleted, the inbox item is gone or closed without an answer. In the second case its task stays in
 * the backlog with a note saying so.
 */
import {
  FOLLOWUP_WHEN_PATTERN,
  type Followup,
  type FollowupCreate,
  type FollowupCreated,
  type FollowupKind,
  type InboxItem,
  type Project,
  type Task,
} from '@vibem/shared';
import type { MasterDatabase, Repositories } from '../db/index.js';
import { HttpError } from '../errors.js';
import type { EventBus } from '../events/bus.js';
import type { TaskActor, TaskService } from './service.js';

export interface FollowupServiceOptions {
  db: Pick<MasterDatabase, 'transaction'> & {
    repos: Pick<Repositories, 'followups' | 'tasks' | 'inbox' | 'projects'> &
      Partial<Pick<Repositories, 'pipelines' | 'pipelineRuns'>>;
  };
  tasks: TaskService;
  events?: EventBus;
  /** The running master's build time (`build-info.json`); null from sources. `deployed:<KEY>@master` waits for it. */
  masterBuiltAt?: () => string | null;
  /** A message to the project controller (`RunService.controllerSend`); without it controller follow-ups only fire. */
  sendController?: (project: Project, text: string) => Promise<unknown>;
  onError?: (err: unknown) => void;
  sweepMs?: number;
}

/** The master's own build as a deploy target (`deployed:<KEY>@master`). */
export const MASTER_ENV = 'master';

const SYSTEM: TaskActor = { kind: 'controller', actor: 'system' };

export class FollowupService {
  private timer: ReturnType<typeof setInterval> | undefined;
  private off: (() => void) | undefined;

  constructor(private readonly opts: FollowupServiceOptions) {}

  private get repos() {
    return this.opts.db.repos;
  }

  /** Listens to the project's events and sweeps every `sweepMs` (default 5 min). */
  start(): void {
    if (this.timer) return;
    this.off = this.opts.events?.subscribe((e) => {
      // Stored events arrive as `activity` envelopes carrying the row; WebSocket types as themselves.
      const row = (e.type === 'activity' ? e.data : e) as { type?: string; project_id?: string | null };
      const projectId = row.project_id;
      if (!projectId || row.type === 'followup.fired' || row.type === 'followup.cancelled') return;
      if (!this.repos.followups.list({ project_id: projectId, status: 'waiting' }).length) return;
      this.guard(() => this.check(projectId));
    });
    this.guard(() => this.check());
    this.timer = setInterval(() => this.guard(() => this.check()), this.opts.sweepMs ?? 300_000);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.off?.();
    this.off = undefined;
  }

  private guard(fn: () => unknown): void {
    try {
      fn();
    } catch (err) {
      this.opts.onError?.(err);
    }
  }

  /** `vibem followup` (`POST /projects/:id/followups`): the backlog task and its trigger; fires at once if it holds. */
  create(projectId: string, input: FollowupCreate, who: TaskActor): FollowupCreated {
    const m = FOLLOWUP_WHEN_PATTERN.exec(input.when.trim());
    if (!m)
      throw new HttpError(
        400,
        'validation_failed',
        `--when ${input.when}: expected merged:<KEY>, deployed:<KEY>[@<pipeline>] or answered:<inbox id>`,
        { field: 'when' },
      );
    const kind = m[1] as FollowupKind;
    const ref = m[2]!;
    const env = m[3] ?? null;
    if (env && kind !== 'deployed') {
      throw new HttpError(400, 'validation_failed', `--when ${input.when}: @<pipeline> only with deployed:`, {
        field: 'when',
      });
    }
    let refId: string;
    let refLabel: string;
    if (kind === 'answered') {
      const item = this.repos.inbox.get(ref.toUpperCase()) ?? this.repos.inbox.get(ref);
      if (!item || item.project_id !== projectId) {
        throw new HttpError(400, 'validation_failed', `inbox item ${ref} is not an item of this project`, {
          field: 'when',
        });
      }
      refId = item.id;
      refLabel = `inbox item ${item.id} (${item.title})`;
    } else {
      const task = this.repos.tasks.resolve(ref);
      if (!task || task.project_id !== projectId) {
        throw new HttpError(400, 'validation_failed', `${ref} is not a task of this project`, { field: 'when' });
      }
      if (task.status === 'cancelled') {
        throw new HttpError(400, 'validation_failed', `${task.key} is cancelled: it will never merge`, {
          field: 'when',
        });
      }
      if (kind === 'deployed' && env && !this.isMaster(projectId, env)) {
        if (!this.pipelineOf(projectId, env))
          throw new HttpError(400, 'validation_failed', `no pipeline ${env} in this project`, { field: 'when' });
      }
      refId = task.id;
      refLabel = task.key;
    }
    const target = input.for ?? 'dev';
    const when = `${kind}:${kind === 'answered' ? refId : refLabel}${env ? `@${env}` : ''}`;
    const created = this.opts.db.transaction(() => {
      const description = [
        input.description?.trim(),
        `Follow-up (VM-887): waits in the backlog until ${triggerText(kind, refLabel, env)}; then ${
          target === 'dev' ? 'it becomes ready' : 'the project controller is told to do it'
        }.`,
      ]
        .filter(Boolean)
        .join('\n\n');
      const task = this.opts.tasks.create(
        projectId,
        { title: input.title, description, status: 'backlog', labels: ['followup'] },
        who,
        undefined,
        { followup: true },
      );
      const followup = this.repos.followups.create({
        project_id: projectId,
        task_id: task.id,
        kind,
        ref_id: refId,
        env,
        for: target,
        when,
        created_by: who.actor,
      });
      return { followup, task };
    });
    this.check(projectId);
    const followup = this.repos.followups.get(created.followup.id) ?? created.followup;
    const task = this.repos.tasks.get(created.task.id) ?? created.task;
    return { followup, task };
  }

  /**
   * Fires every waiting follow-up (of one project, or all) whose trigger holds and cancels those that can no longer be
   * acted on. Returns the fired ones.
   */
  check(projectId?: string): Followup[] {
    const fired: Followup[] = [];
    for (const f of this.repos.followups.list({ status: 'waiting', ...(projectId ? { project_id: projectId } : {}) })) {
      const dropped = this.dropped(f);
      if (dropped) {
        this.cancel(f, dropped);
        continue;
      }
      const why = this.holds(f);
      if (!why) continue;
      const done = this.fire(f, why);
      if (done) fired.push(done);
    }
    return fired;
  }

  private pipelineOf(projectId: string, name: string) {
    return this.repos.pipelines?.getByName(projectId, name);
  }

  private isMaster(projectId: string, env: string): boolean {
    return env === MASTER_ENV && !this.pipelineOf(projectId, env);
  }

  /**
   * Why a waiting follow-up can no longer be acted on (VM-1792/1793), or null: its own task is gone, cancelled or done;
   * or its trigger can never hold (`trigger`: the task keeps a note).
   */
  private dropped(f: Followup): { note: string; trigger: boolean } | null {
    const own = this.repos.tasks.get(f.task_id);
    if (!own) return { note: 'its task is gone', trigger: false };
    if (own.status === 'cancelled' || own.status === 'done') {
      return { note: `its task ${own.key} is ${own.status}`, trigger: false };
    }
    if (f.kind === 'answered') {
      const item = this.repos.inbox.get(f.ref_id);
      if (!item) return { note: `inbox item ${f.ref_id} is gone`, trigger: true };
      if (!item.answer && item.status !== 'open') {
        return { note: `inbox item ${item.id} was ${item.status} without an answer`, trigger: true };
      }
      return null;
    }
    const trigger = this.repos.tasks.get(f.ref_id);
    if (!trigger) return { note: `its trigger task ${f.ref_id} is gone`, trigger: true };
    if (trigger.status === 'cancelled') return { note: `${trigger.key} was cancelled`, trigger: true };
    return null;
  }

  private cancel(f: Followup, why: { note: string; trigger: boolean }): void {
    const task = this.repos.tasks.get(f.task_id);
    const run = () => {
      const settled = this.repos.followups.settle(f.id, 'cancelled');
      if (!settled) return;
      if (task && why.trigger) {
        this.opts.tasks.addNote(
          task,
          `Follow-up cancelled: ${why.note}, so its trigger (${f.when}) can no longer hold. ` +
            'Decide whether this work is still needed.',
          SYSTEM,
        );
      }
      this.opts.events?.publish({
        type: 'followup.cancelled',
        project_id: f.project_id,
        actor: 'system',
        summary: `follow-up ${task?.key ?? f.task_id} cancelled: ${why.note}`,
        ...(task ? { task_id: task.id } : {}),
        data: { followup: settled, task: task ? { id: task.id, key: task.key } : null, note: why.note } as never,
      });
    };
    if (this.opts.events) this.opts.events.atomic(() => this.opts.db.transaction(run));
    else this.opts.db.transaction(run);
  }

  /** Why the trigger holds (a line for the note), or null. */
  private holds(f: Followup): { note: string; answer?: InboxItem } | null {
    if (f.kind === 'answered') {
      const item = this.repos.inbox.get(f.ref_id);
      if (!item?.answer) return null;
      return { note: `inbox item ${item.id} was answered`, answer: item };
    }
    const task = this.repos.tasks.get(f.ref_id);
    if (!task || task.status !== 'done' || !task.done_at) return null;
    if (f.kind === 'merged') return { note: `${task.key} is merged (done)` };
    const doneAt = task.done_at;
    if (f.env && this.isMaster(f.project_id, f.env)) {
      const built = this.opts.masterBuiltAt?.() ?? null;
      return built && built > doneAt ? { note: `${task.key} is in the running master (built ${built})` } : null;
    }
    const pipelineId = f.env ? this.pipelineOf(f.project_id, f.env)?.id : undefined;
    if (f.env && !pipelineId) return null;
    const run = this.repos.pipelineRuns?.succeededSince(f.project_id, doneAt, pipelineId);
    return run ? { note: `${task.key} is deployed: pipeline ${run.pipeline_name} succeeded (run ${run.id})` } : null;
  }

  private fire(f: Followup, why: { note: string; answer?: InboxItem }): Followup | undefined {
    const task = this.repos.tasks.get(f.task_id);
    const fired = this.opts.events
      ? this.opts.events.atomic(() => this.opts.db.transaction(() => this.doFire(f, task, why)))
      : this.opts.db.transaction(() => this.doFire(f, task, why));
    // Only for work still waiting in the backlog: a task someone picked up meanwhile needs no "do it now".
    if (fired && task?.status === 'backlog' && f.for === 'controller' && this.opts.sendController) {
      const project = this.repos.projects.get(f.project_id);
      if (project) {
        const text =
          `[VibeMachine] Follow-up ${task.key} fired: ${why.note}.\n` +
          `Do it now: ${task.title}\n${task.description}\nThen close ${task.key} (vibem task done ${task.key} -m "<what you did>").`;
        void this.opts.sendController(project, text).catch((err: unknown) => this.opts.onError?.(err));
      }
    }
    return fired;
  }

  private doFire(f: Followup, task: Task | undefined, why: { note: string; answer?: InboxItem }): Followup | undefined {
    const settled = this.repos.followups.settle(f.id, 'fired');
    if (!settled) return undefined;
    if (task) {
      const answer = why.answer?.answer;
      if (answer) {
        const shown = [answer.option, answer.text].filter(Boolean).join(': ');
        this.opts.tasks.addNote(
          task,
          `Answer to inbox item ${why.answer!.id} (${why.answer!.title}): ${shown}`,
          SYSTEM,
        );
      }
      if (f.for === 'dev' && task.status === 'backlog') {
        this.opts.tasks.act(task, 'reopen', SYSTEM, `Follow-up fired: ${why.note}.`);
      } else {
        this.opts.tasks.addNote(task, `Follow-up fired: ${why.note}.`, SYSTEM);
      }
    }
    this.opts.events?.publish({
      type: 'followup.fired',
      project_id: f.project_id,
      actor: 'system',
      summary: `follow-up ${task?.key ?? f.task_id} fired: ${why.note}`,
      ...(task ? { task_id: task.id } : {}),
      data: { followup: settled, task: task ? { id: task.id, key: task.key } : null, note: why.note } as never,
    });
    return settled;
  }
}

function triggerText(kind: FollowupKind, ref: string, env: string | null): string {
  if (kind === 'merged') return `${ref} is merged (done)`;
  if (kind === 'answered') return `${ref} is answered`;
  return `${ref} is deployed${env ? (env === MASTER_ENV ? ' to the master' : ` by pipeline ${env}`) : ''}`;
}
