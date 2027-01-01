/**
 * Deferred follow-ups (task VM-887, SPEC §4.3 "Follow-ups", VM-803 T-followups): "do X when Y merges, is deployed or
 * an inbox item is answered". A follow-up is a task in `backlog` (never offered to a run) plus a trigger row; nobody is
 * asked about it before the trigger holds. Then a `dev` follow-up becomes `ready` and a `controller` one goes to the
 * project controller as a message (queued for its usage limit like any controller message). Event `followup.fired`.
 *
 * Triggers:
 * - `merged:<KEY>` — the task is `done`: a task reaches done only after a test run verified its work on the merge
 *   branch (VM-529), so its merge commit is on `merge_to`.
 * - `deployed:<KEY>` (VM-1954) — merged, and the running master's build contains the task's work: follow-ups need
 *   master and CLI features, and a pipeline that succeeded (a promotion, a pre-release) does not mean the master runs
 *   them. The build's commit (`build-info.json`) is looked up in each repo of the project (`buildProbe`, the master-side
 *   merge-scan cache): it fires when the task's merge commit (`merged[repo].sha`, VM-1603) is in its history; for a task
 *   merged at run end (no merge commit recorded) when the master was built after the task was done. A project the
 *   master is not built from (no repo has the build's commit) keeps the old meaning: a succeeded pipeline run of the
 *   project that started after the task was done. Without a build stamp (from sources) it never fires.
 * - `deployed:<KEY>@<pipeline>` — merged, and a run of `<pipeline>` that started after the task was done succeeded
 *   (VM-991: pipelines replace environments). `@master` (unless the project has a pipeline called `master`) is the
 *   same as no `@`.
 * - `answered:<inbox id>` — the item has an answer (answered, auto-resolved or resolved with one); the answer is added
 *   to the follow-up as a task note.
 *
 * Checked when a follow-up is created (a trigger that already holds fires at once), on every event of its project
 * (after the commit) and by a periodic sweep (a master restart with a new build, missed events).
 *
 * Cancelled (VM-1792/1793, event `followup.cancelled`) when it can no longer be acted on: its own task was cancelled,
 * done or deleted (the owner dropped the work, or someone did it), or its trigger can never hold — the trigger task
 * was cancelled or deleted, the inbox item is gone or closed without an answer, the named pipeline was deleted (VM-2376;
 * a renamed one is still the same pipeline). In the second case its task stays in the backlog with a note saying so.
 */
import {
  FOLLOWUP_WHEN_PATTERN,
  type Followup,
  type FollowupCreate,
  type FollowupCreated,
  type FollowupKind,
  type FollowupStatus,
  type FollowupView,
  type InboxItem,
  type Project,
  type Repo,
  type Task,
} from '@vibem/shared';
import type { MasterDatabase, Repositories } from '../db/index.js';
import { HttpError } from '../errors.js';
import type { BuildProbe } from '../git/merge-scan.js';
import type { EventBus } from '../events/bus.js';
import type { TaskActor, TaskService } from './service.js';

export interface FollowupServiceOptions {
  db: Pick<MasterDatabase, 'transaction'> & {
    repos: Pick<Repositories, 'followups' | 'tasks' | 'inbox' | 'projects'> &
      Partial<Pick<Repositories, 'pipelines' | 'pipelineRuns' | 'repos'>>;
  };
  tasks: TaskService;
  events?: EventBus;
  /** The running master's build time (`build-info.json`); null from sources. */
  masterBuiltAt?: () => string | null;
  /** The running master's build commit (`build-info.json`, VM-1954); null from sources. */
  masterCommit?: () => string | null;
  /**
   * Whether the master's build `commit` contains `sha` in `repo` (VM-1954; `MergeSecretScan.probeBuild`): `sha` null =
   * only whether the repo has `commit`. null = cannot tell now (asked again after `sweepMs`).
   */
  buildProbe?: (repo: Repo, commit: string, sha: string | null) => Promise<BuildProbe | null>;
  /** The fired follow-up as a card for the project controller (VM-3159); without it controller follow-ups only fire. */
  sendController?: (project: Project, text: string, task: Task) => Promise<unknown>;
  onError?: (err: unknown) => void;
  sweepMs?: number;
}

/** The master's own build as a deploy target (`deployed:<KEY>@master`, the same as no `@`). */
export const MASTER_ENV = 'master';

/** What the master's build says about a task (VM-1954): see {@link FollowupService} `inMaster`. */
type MasterVerdict = 'contains' | 'lacks' | 'built_after' | 'foreign';

/** What a follow-up waits for. */
type Trigger = Pick<Followup, 'project_id' | 'kind' | 'ref_id' | 'env' | 'pipeline_id'>;

const SYSTEM: TaskActor = { kind: 'controller', actor: 'system' };

export class FollowupService {
  private timer: ReturnType<typeof setInterval> | undefined;
  private off: (() => void) | undefined;
  /** Build probes by repo, commit and task commit: a settled one, or `pending`; failures are dropped after a while. */
  private readonly probes = new Map<string, BuildProbe | 'pending' | { failed: number }>();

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

  /** The project's follow-ups, oldest first, with the name of what each waits for (VM-2827). */
  list(projectId: string, status?: FollowupStatus): FollowupView[] {
    return this.repos.followups.list({ project_id: projectId, ...(status ? { status } : {}) }).map((f) => {
      if (f.kind === 'answered') {
        const item = this.repos.inbox.get(f.ref_id);
        return { ...f, ref: item ? { key: null, title: item.title } : null };
      }
      const task = this.repos.tasks.get(f.ref_id);
      return { ...f, ref: task ? { key: task.key, title: task.title } : null };
    });
  }

  /** `vibem followup` (`POST /projects/:id/followups`): the backlog task and its trigger; fires at once if it holds. */
  create(projectId: string, input: FollowupCreate, who: TaskActor): FollowupCreated {
    const { title, description: text, when: rawWhen, for: target = 'dev', refuse_held, ...fields } = input;
    const extra = Object.keys(fields);
    if (who.kind === 'run' && extra.length) {
      // The type gate of research and design runs does not apply to follow-ups, so a run names no other field.
      throw new HttpError(403, 'forbidden', `a run cannot set ${extra.join(', ')} on a follow-up`, {
        field: extra[0]!,
      });
    }
    const m = FOLLOWUP_WHEN_PATTERN.exec(rawWhen.trim());
    if (!m)
      throw new HttpError(
        400,
        'validation_failed',
        `--when ${rawWhen}: expected merged:<KEY>, deployed:<KEY>[@<pipeline>] or answered:<inbox id>`,
        { field: 'when' },
      );
    const kind = m[1] as FollowupKind;
    const ref = m[2]!;
    const env = m[3] ?? null;
    if (env && kind !== 'deployed') {
      throw new HttpError(400, 'validation_failed', `--when ${rawWhen}: @<pipeline> only with deployed:`, {
        field: 'when',
      });
    }
    let refId: string;
    let refLabel: string;
    let pipelineId: string | null = null;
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
      if (kind === 'deployed' && env) {
        pipelineId = this.pipelineNamed(projectId, env);
        if (!pipelineId && env !== MASTER_ENV)
          throw new HttpError(400, 'validation_failed', `no pipeline ${env} in this project`, { field: 'when' });
      }
      refId = task.id;
      refLabel = task.key;
    }
    const when = `${kind}:${kind === 'answered' ? refId : refLabel}${env ? `@${env}` : ''}`;
    if (refuse_held) this.refuseSettled({ project_id: projectId, kind, ref_id: refId, env, pipeline_id: pipelineId });
    const created = this.opts.db.transaction(() => {
      const description = [
        text?.trim(),
        `Follow-up: waits in the backlog until ${triggerText(kind, refLabel, env)}; then ${
          target === 'dev' ? 'it becomes ready' : 'the project controller is told to do it'
        }.`,
      ]
        .filter(Boolean)
        .join('\n\n');
      const task = this.opts.tasks.create(
        projectId,
        {
          ...fields,
          title,
          description,
          status: 'backlog',
          labels: [...new Set(['followup', ...(fields.labels ?? [])])],
        },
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
        pipeline_id: pipelineId,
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

  /**
   * 409 when the event already happened (`already_happened`) or never can (`cannot_happen`), for callers who would
   * rather file a normal task then (the New task form, VM-2827). A build probe that still runs refuses nothing: the
   * follow-up is created and fires when the probe settles.
   */
  private refuseSettled(t: Trigger): void {
    const never = this.neverHolds(t);
    if (never) throw new HttpError(409, 'conflict', `this can no longer happen: ${never}`, { reason: 'cannot_happen' });
    const held = this.holds(t);
    if (held) throw new HttpError(409, 'conflict', `already happened: ${held.note}`, { reason: 'already_happened' });
  }

  private pipelineNamed(projectId: string, name: string): string | null {
    return this.repos.pipelines?.getByName(projectId, name)?.id ?? null;
  }

  /** The pipeline a trigger waits for (VM-2376): the one stored, else (`@master` aside) the one of that name. */
  private pipelineOf(f: Trigger): string | null {
    if (f.pipeline_id || !f.env || f.env === MASTER_ENV) return f.pipeline_id;
    return this.pipelineNamed(f.project_id, f.env);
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
    const never = this.neverHolds(f);
    return never ? { note: never, trigger: true } : null;
  }

  /** Why a trigger can never hold any more, or null. */
  private neverHolds(f: Trigger): string | null {
    if (f.kind === 'answered') {
      const item = this.repos.inbox.get(f.ref_id);
      if (!item) return `inbox item ${f.ref_id} is gone`;
      return !item.answer && item.status !== 'open'
        ? `inbox item ${item.id} was ${item.status} without an answer`
        : null;
    }
    const trigger = this.repos.tasks.get(f.ref_id);
    if (!trigger) return `its trigger task ${f.ref_id} is gone`;
    if (trigger.status === 'cancelled') return `${trigger.key} was cancelled`;
    if (f.kind !== 'deployed' || !this.repos.pipelines) return null;
    const pipelineId = this.pipelineOf(f);
    // Neither a pipeline by name nor the master's build.
    if (!pipelineId) return f.env && f.env !== MASTER_ENV ? `pipeline ${f.env} is gone` : null;
    // Its runs outlive a deleted pipeline (VM-2100): one that deployed the task before still counts.
    return this.repos.pipelines.get(pipelineId) || this.holds(f) ? null : `pipeline ${f.env} is gone`;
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
  private holds(f: Trigger): { note: string; answer?: InboxItem } | null {
    if (f.kind === 'answered') {
      const item = this.repos.inbox.get(f.ref_id);
      if (!item?.answer) return null;
      return { note: `inbox item ${item.id} was answered`, answer: item };
    }
    const task = this.repos.tasks.get(f.ref_id);
    if (!task || task.status !== 'done' || !task.done_at) return null;
    if (f.kind === 'merged') return { note: `${task.key} is merged (done)` };
    const doneAt = task.done_at;
    const pipelineId = this.pipelineOf(f);
    if (!pipelineId && (!f.env || f.env === MASTER_ENV)) {
      const built = this.opts.masterBuiltAt?.() ?? null;
      const builtAfter = !!built && built > doneAt;
      const commit = this.opts.masterCommit?.() ?? null;
      // No commit to look up (an old stamp): the build time alone.
      const verdict: MasterVerdict | null = commit ? this.inMaster(f.project_id, task, commit) : 'built_after';
      if (verdict === 'contains')
        return { note: `${task.key} is in the running master (build ${commit!.slice(0, 12)})` };
      if (verdict === 'built_after' || (verdict === 'foreign' && f.env)) {
        return builtAfter ? { note: `${task.key} is in the running master (built ${built})` } : null;
      }
      if (verdict !== 'foreign') return null;
      // Not a project the master is built from: deployed by any pipeline of the project (VM-991).
    }
    if (f.env && !pipelineId) return null;
    const run = this.repos.pipelineRuns?.succeededSince(f.project_id, doneAt, pipelineId ?? undefined);
    return run ? { note: `${task.key} is deployed: pipeline ${run.pipeline_name} succeeded (run ${run.id})` } : null;
  }

  /**
   * Whether the master's build `commit` contains the task (VM-1954), from the repos of its project: `contains` when a
   * repo has the commit and the task's merge commit in that repo is in its history, `lacks` when it is not,
   * `built_after` when a repo has the commit but the task recorded no merge commit there (decided by the build time),
   * `foreign` when no repo has the commit (the master is not built from this project). null = not known yet: the
   * probes run in the background and check the project again when they settle.
   */
  private inMaster(projectId: string, task: Task, commit: string): MasterVerdict | null {
    // Reference repos are read-only material, not what the project builds.
    const repos = (this.repos.repos?.list(projectId) ?? []).filter((r) => r.role !== 'reference');
    const probe = this.opts.buildProbe;
    if (!probe || !repos.length) return 'built_after';
    let unknown = false;
    let verdict: MasterVerdict = 'foreign';
    for (const repo of repos) {
      const sha = task.merged?.[repo.name]?.sha ?? null;
      const got = this.probed(repo, commit, sha, probe);
      if (got === null) unknown = true;
      else if (got === 'contains') verdict = 'contains';
      else if (got === 'lacks' && verdict !== 'contains') verdict = 'lacks';
      else if (got === 'has_commit' && verdict === 'foreign') verdict = 'built_after';
    }
    if (verdict === 'contains') return verdict;
    return unknown ? null : verdict;
  }

  /** A settled probe, or null while it runs (started here) or failed recently. */
  private probed(
    repo: Repo,
    commit: string,
    sha: string | null,
    probe: NonNullable<FollowupServiceOptions['buildProbe']>,
  ): BuildProbe | null {
    const key = `${repo.id}:${commit}:${sha ?? ''}`;
    const cached = this.probes.get(key);
    if (typeof cached === 'string') return cached === 'pending' ? null : cached;
    const now = Date.now();
    if (cached && now - cached.failed < (this.opts.sweepMs ?? 300_000)) return null;
    this.probes.set(key, 'pending');
    void probe(repo, commit, sha).then(
      (got) => {
        this.probes.set(key, got ?? { failed: Date.now() });
        if (got) this.guard(() => this.check(repo.project_id));
      },
      (err: unknown) => {
        this.probes.set(key, { failed: Date.now() });
        this.opts.onError?.(err);
      },
    );
    return null;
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
        void this.opts.sendController(project, text, task).catch((err: unknown) => this.opts.onError?.(err));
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
  if (env && env !== MASTER_ENV) return `${ref} is deployed by pipeline ${env}`;
  return `the running master contains ${ref}`;
}
