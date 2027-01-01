/**
 * Small own actions of work runs (task VM-3161, SPEC §12.1 "Narrow rights"): what a run used to ask its controller for
 * and may do itself — change or delete its own memory entries, withdraw its own inbox items, start an allowlisted CI
 * workflow, make a task that blocks its own ready, raise a task that keeps the integration branch red, create an owner
 * task. Every use passes one check: the narrow capability, no untrusted input in the run (all but the first two), the
 * limit per run (`run_rights.limits`, counted from the stored events so a master restart keeps it); and leaves one
 * `run.right_used` event with the reason. The wide capabilities (`memory.edit`, `integrations.ops_write`,
 * `tasks.set_status`) stay denied to runs.
 */
import {
  GitProviderError,
  RUN_RIGHT_LIMITS,
  type CiDispatchResult,
  type CiRunInfo,
  type InboxItem,
  type Memory,
  type OwnMemoryEdit,
  type Repo,
  type Run,
  type RunCiStart,
  type RunCiStarted,
  type RunCiWorkflow,
  type RunOwnerTaskCreate,
  type RunRight,
  type Task,
  type TaskRaise,
  type TaskUnblock,
} from '@vibem/shared';
import { askApproved } from '../auth/ask-context.js';
import { AskRequired, permissionDenied, type PermissionService } from '../auth/permissions.js';
import type { Grant } from '../auth/tokens.js';
import type { Repositories } from '../db/index.js';
import { HttpError } from '../errors.js';
import type { EventBus } from '../events/index.js';
import type { ControllerRequests } from '../inbox/controller-requests.js';
import type { InboxService } from '../inbox/service.js';
import type { IntegrationOpsService } from '../integrations/ops.js';
import type { MemoryService } from '../memory/index.js';
import type { TaskActor, TaskService } from '../tasks/index.js';
import { findDuplicates } from '../tasks/duplicates.js';
import { untrustedSources } from './merge.js';
import { projectConfigOf, sideRulesOf } from './side-modes.js';

/** Rights a run that worked on untrusted input keeps: they touch only what it made itself. */
const KEPT_WHEN_UNTRUSTED: ReadonlySet<RunRight> = new Set(['memory.edit_own', 'inbox.withdraw_own']);
/** The highest priority a run may raise a task to: 0 stays with the owner and the controllers. */
export const RUN_RAISE_MAX = 1;
const CLOSED: ReadonlySet<Task['status']> = new Set(['done', 'cancelled']);
/** Statuses of the run's own task a dependency makes sense for. */
const CURRENT: ReadonlySet<Task['status']> = new Set(['in_progress', 'review', 'blocked']);
const WORKFLOW_DIR = '.github/workflows/';
/** Waits between the looks for a run just started: a host may list it some seconds late. */
const CI_RUN_LOOKS_MS = [1000, 2000, 3000, 4000];
/** What the platform reports itself: the run can neither withdraw nor edit it. */
const SYSTEM: TaskActor = { kind: 'controller', actor: 'system' };

export interface NarrowRightsOptions {
  repos: Pick<
    Repositories,
    'runs' | 'tasks' | 'projects' | 'config' | 'events' | 'inbox' | 'repos' | 'memory' | 'followups'
  >;
  permissions: Pick<PermissionService, 'subjectOf' | 'resolve'>;
  events: EventBus;
  memory: Pick<MemoryService, 'update' | 'delete'>;
  inbox: Pick<InboxService, 'create' | 'withdraw'>;
  tasks: TaskService;
  /** The project's repo host (absent: no integrations, CI rights answer 409). */
  ops?: Pick<IntegrationOpsService, 'gitTarget' | 'rateCheck' | 'audit'>;
  /** Tells the project controller about a CI run that could not be cancelled. */
  requests?: Pick<ControllerRequests, 'request'>;
  /** Tests: no real waiting. */
  sleep?: (ms: number) => Promise<void>;
}

type RunActor = Extract<TaskActor, { kind: 'run' }>;
type GitTarget = Awaited<ReturnType<IntegrationOpsService['gitTarget']>>;

export class NarrowRights {
  /** CI starts of a project one after another: the limit and "is one running" are read right before the start. */
  private readonly ciQueue = new Map<string, Promise<unknown>>();

  constructor(private readonly opts: NarrowRightsOptions) {}

  private get repos() {
    return this.opts.repos;
  }

  /** The calling run; 403 for anyone else, and for a run token that names another run. */
  private caller(grant: Grant | null, who: TaskActor, runId?: string): { run: Run; who: RunActor; grant: Grant } {
    if (grant?.kind !== 'run' || who.kind !== 'run') {
      throw new HttpError(403, 'forbidden', 'only a run uses this; controllers and the owner have the full action');
    }
    if (runId !== undefined && runId !== grant.run) {
      throw new HttpError(403, 'forbidden', 'a run token can only act for its own run');
    }
    const run = this.repos.runs.get(grant.run) as Run | undefined;
    if (!run) throw HttpError.notFound('run not found');
    return { run, who, grant };
  }

  /** How often the run used the rights that share `right`'s limit. */
  private used(runId: string, right: RunRight): number {
    const limit = RUN_RIGHT_LIMITS[right];
    return this.repos.events
      .list({ run_id: runId, type: 'run.right_used', limit: 5000 })
      .filter((e) => e.data?.counted !== false && RUN_RIGHT_LIMITS[e.data?.capability as RunRight] === limit).length;
  }

  /** The one check of every narrow right. */
  private check(run: Run, grant: Grant, right: RunRight): void {
    const subject = this.opts.permissions.subjectOf(grant);
    if (!subject) throw new HttpError(403, 'forbidden', 'this run has no permissions role');
    const entry = this.opts.permissions.resolve(subject, right, run.project_id);
    if (entry.value === 'deny') throw permissionDenied(entry);
    if (!KEPT_WHEN_UNTRUSTED.has(right)) {
      const sources = untrustedSources(this.repos, run);
      if (sources.length) {
        throw new HttpError(
          403,
          'forbidden',
          `this run worked on untrusted input (${sources.slice(0, 3).join('; ')}): ask with vibem controller request`,
          { reason: 'untrusted_input', capability: right, sources },
        );
      }
    }
    this.checkLimit(run, right);
    if (entry.value === 'ask' && !askApproved()) throw new AskRequired(entry);
  }

  private checkLimit(run: Run, right: RunRight): void {
    const key = RUN_RIGHT_LIMITS[right];
    const limit = projectConfigOf(this.repos, run.project_id).run_rights.limits[key];
    if (this.used(run.id, right) >= limit) {
      throw new HttpError(
        429,
        'guard_exceeded',
        `this run used its ${limit} of run_rights.limits.${key}: put the rest in your handoff`,
        { reason: 'run_right_limit', capability: right, limit },
      );
    }
  }

  private record(
    run: Run,
    who: RunActor,
    right: RunRight,
    target: string,
    reason: string,
    extra: { task_id?: string; counted?: boolean; data?: Record<string, unknown> } = {},
  ): void {
    this.opts.events.publish({
      type: 'run.right_used',
      project_id: run.project_id,
      run_id: run.id,
      actor: who.actor,
      ...(extra.task_id ? { task_id: extra.task_id } : {}),
      summary: `${target}: ${reason}`.slice(0, 500),
      data: {
        ...extra.data,
        run_id: run.id,
        capability: right,
        target,
        reason,
        counted: extra.counted ?? true,
      } as never,
    });
  }

  // ── memory and inbox ───────────────────────────────────────────────────────

  /** Changes or deletes an entry the same run created (its `memory.created` event says who did). */
  editMemory(memory: Memory, body: OwnMemoryEdit, grant: Grant | null, actor: TaskActor): Memory | null {
    const { run, who, grant: g } = this.caller(grant, actor);
    const own =
      memory.project_id === run.project_id &&
      this.repos.events
        .list({ run_id: run.id, type: 'memory.created', limit: 5000 })
        .some((e) => e.actor === `run:${run.id}` && e.data?.id === memory.id);
    if (!own) {
      throw new HttpError(403, 'forbidden', 'a run changes only memory entries it created itself', {
        reason: 'not_own_entry',
      });
    }
    if (memory.kind === 'state') throw new HttpError(403, 'forbidden', 'runs cannot change the project state');
    const { patch } = body;
    const fields = Object.keys(patch ?? {});
    if (body.delete ? fields.length > 0 : fields.length === 0) {
      throw HttpError.badRequest('give either the change (patch) or delete', { field: 'patch' });
    }
    this.check(run, g, 'memory.edit_own');
    return this.opts.events.atomic(() => {
      const title = `${body.delete ? 'deleted' : 'changed'} its memory entry "${memory.title}"`;
      this.record(run, who, 'memory.edit_own', title, body.reason.trim(), {
        data: { memory_id: memory.id, action: body.delete ? 'delete' : 'update' },
      });
      if (!body.delete) return this.opts.memory.update(memory, patch!, who);
      this.opts.memory.delete(memory, who);
      return null;
    });
  }

  /** Closes an open item the same run created; never an answer. */
  withdraw(item: InboxItem, reason: string, grant: Grant | null, actor: TaskActor): InboxItem {
    const { run, who, grant: g } = this.caller(grant, actor);
    if (item.run_id !== run.id || item.created_by !== `run:${run.id}`) {
      throw new HttpError(403, 'forbidden', 'a run withdraws only inbox items it created itself', {
        reason: 'not_own_item',
      });
    }
    this.check(run, g, 'inbox.withdraw_own');
    return this.opts.events.atomic(() => {
      const done = this.opts.inbox.withdraw(item, reason.trim(), who);
      this.record(run, who, 'inbox.withdraw_own', `withdrew its inbox item "${item.title}"`, reason.trim(), {
        data: { inbox_item_id: item.id },
      });
      return done;
    });
  }

  /** Creates an owner task; one like an open owner task is refused. */
  ownerTask(runId: string, body: RunOwnerTaskCreate, grant: Grant | null, actor: TaskActor): InboxItem {
    const { run, who, grant: g } = this.caller(grant, actor, runId);
    this.check(run, g, 'inbox.owner_task');
    const { enabled, threshold } = projectConfigOf(this.repos, run.project_id).duplicates;
    const open = this.repos.inbox.list({ project_id: run.project_id, status: 'open', type: 'owner_task' });
    const like = findDuplicates(
      open.map((i) => ({ ...i, key: i.id, description: i.context, status: 'ready' }) as unknown as Task),
      body.title,
      body.steps,
      enabled ? threshold : null,
    )[0];
    if (like) {
      throw HttpError.conflict(`the owner has this task already: ${like.title} (${like.id})`, {
        reason: 'duplicate_owner_task',
        duplicate_of: like.id,
      });
    }
    return this.opts.events.atomic(() => {
      const item = this.opts.inbox.create(
        {
          type: 'owner_task',
          title: body.title,
          context: `${body.steps.trim()}\n\n**Why only a person can do it:** ${body.reason.trim()}`,
          options: [
            { key: 'done', label: 'Done' },
            { key: 'failed', label: 'Not done', description: 'Say why in the note.' },
          ],
          ...(body.task_ids?.length ? { task_ids: body.task_ids } : {}),
        },
        g,
        who,
        { ownerTask: true },
      );
      this.record(run, who, 'inbox.owner_task', `created the owner task "${item.title}"`, body.reason.trim(), {
        data: { inbox_item_id: item.id },
      });
      return item;
    });
  }

  // ── tasks ──────────────────────────────────────────────────────────────────

  /** A task of the run's own project (404 for any other: its existence is not told). */
  private ownProject(run: Run, task: Task): Task {
    if (task.project_id !== run.project_id) throw HttpError.notFound('task not found');
    return task;
  }

  /** Moves a backlog task that blocks the run's own task to ready; the own task then depends on it. */
  unblock(target: Task, body: TaskUnblock, grant: Grant | null, actor: TaskActor): Task {
    const { run, who, grant: g } = this.caller(grant, actor);
    this.ownProject(run, target);
    this.check(run, g, 'tasks.unblock');
    const current = this.currentTask(run, body.for);
    if (target.id === current.id) throw HttpError.badRequest('a task cannot block itself', { field: 'for' });
    if (target.status !== 'backlog') {
      throw HttpError.conflict(`${target.key} is ${target.status}, not in the backlog`, { reason: 'not_backlog' });
    }
    const hold = this.holdOf(run, target);
    if (hold) {
      throw HttpError.conflict(`${target.key} stays in the backlog: ${hold}`, { reason: 'on_hold' });
    }
    return this.opts.events.atomic(() => {
      const ready = this.opts.tasks.unblock(target, current, body.reason.trim(), who);
      this.record(run, who, 'tasks.unblock', `${target.key} to ready, it blocks ${current.key}`, body.reason.trim(), {
        task_id: target.id,
        data: { blocks: current.key },
      });
      return ready;
    });
  }

  /** The run's own open task: the named one, else its only one. */
  private currentTask(run: Run, ref: string | undefined): Task {
    const held = this.repos.tasks.getMany(run.task_ids).filter((t) => CURRENT.has(t.status));
    if (ref !== undefined) {
      const named = this.repos.tasks.resolve(ref);
      const task = held.find((t) => t.id === named?.id);
      if (!task) throw HttpError.conflict(`${ref} is not an open task of this run`, { reason: 'not_own_task' });
      return task;
    }
    if (held.length !== 1) {
      throw HttpError.badRequest(
        held.length
          ? `this run holds ${held.map((t) => t.key).join(', ')}: say which one waits (for)`
          : 'this run holds no open task that could wait for it',
        { field: 'for' },
      );
    }
    return held[0]!;
  }

  /**
   * Why a backlog task is not the run's to move, else null: the owner or a controller put it there last (unknown
   * history counts as that), it waits for a trigger, or it is a card of the platform. A task merely created in the
   * backlog is not on hold.
   */
  private holdOf(run: Run, task: Task): string | null {
    if (task.type === 'merge') return 'it is a merge task of the platform';
    if (this.repos.followups.list({ task_id: task.id, status: 'waiting' }).length)
      return 'it waits for its follow-up trigger';
    const side = sideRulesOf(this.opts.tasks.sideModesOf(run.project_id), run, (id) => this.repos.tasks.get(id)?.type);
    if (side && task.created_by.toUpperCase() === `RUN:${run.id}`) {
      return `a ${side} run’s own follow-up work is reviewed by the owner or a controller first`;
    }
    const moves = this.repos.events.list({ task_id: task.id, types: ['task'], order: 'desc', limit: 5000 });
    const last = moves.find((e) => e.data?.to === 'backlog');
    if (last) {
      if (last.actor !== 'owner' && !last.actor.startsWith('controller:')) return null;
      const who = last.actor === 'owner' ? 'the owner' : 'a controller';
      const note = typeof last.data?.note === 'string' ? ` (${last.data.note.slice(0, 200)})` : '';
      return `${who} put it on hold${note}`;
    }
    const created = moves.find((e) => e.type === 'task.created')?.data?.task as Task | undefined;
    return created?.status === 'backlog' ? null : 'nothing says who put it there';
  }

  /** Raises an open task while `check` fails on the head commit of the integration branch. */
  async raise(task: Task, body: TaskRaise, grant: Grant | null, actor: TaskActor): Promise<Task> {
    const { run, who, grant: g } = this.caller(grant, actor);
    this.ownProject(run, task);
    this.check(run, g, 'tasks.raise_red_gate');
    const priority = body.priority ?? RUN_RAISE_MAX;
    const refuse = (t: Task) => {
      if (CLOSED.has(t.status)) throw HttpError.conflict(`${t.key} is ${t.status}`, { reason: 'closed' });
      if (t.untrusted) {
        throw new HttpError(403, 'forbidden', `${t.key} holds untrusted external content`, {
          reason: 'untrusted_task',
        });
      }
      if (priority < RUN_RAISE_MAX) {
        throw new HttpError(403, 'forbidden', `a run raises a task to priority ${RUN_RAISE_MAX} at most`, {
          reason: 'priority_too_high',
        });
      }
      if (priority >= t.priority) {
        throw HttpError.conflict(`${t.key} has priority ${t.priority} already`, { reason: 'not_a_raise' });
      }
    };
    refuse(task);
    const target = await this.git(run, body.repo);
    const branch = target.record.merge_to;
    const { git } = target.at;
    const read = git.commitChecks
      ? () => git.commitChecks!(target.at.repo, branch)
      : git.branchChecks
        ? () => git.branchChecks!(target.at.repo, branch)
        : null;
    if (!read) {
      throw HttpError.conflict('the repo host reports no CI checks: ask with vibem controller request', {
        reason: 'no_checks',
      });
    }
    const found = await this.hosted(target.at, read);
    const failing = (found?.checks ?? []).filter((c) => c.state === 'failure');
    const wanted = body.check.trim().toLowerCase();
    const check = failing.find((c) => c.name.toLowerCase() === wanted);
    if (!found || !check) {
      const names = failing.map((c) => c.name).slice(0, 20);
      throw HttpError.conflict(
        `${body.check} does not fail on ${branch} now (failing: ${names.join(', ') || 'none'})`,
        { reason: 'check_not_failing', failing: names },
      );
    }
    // The host answered meanwhile: read the task and the limit again.
    return this.opts.events.atomic(() => {
      this.checkLimit(run, 'tasks.raise_red_gate');
      const fresh = this.repos.tasks.get(task.id) ?? task;
      refuse(fresh);
      const raised = this.opts.tasks.raise(
        fresh,
        priority,
        `${check.name} fails on ${branch}: ${body.reason.trim()}`,
        who,
      );
      this.record(
        run,
        who,
        'tasks.raise_red_gate',
        `${task.key} priority ${fresh.priority} → ${priority}, ${check.name} fails on ${branch}`,
        body.reason.trim(),
        {
          task_id: task.id,
          data: { check: check.name, url: check.url, sha: found.sha, from: fresh.priority, to: priority },
        },
      );
      return raised;
    });
  }

  // ── CI ─────────────────────────────────────────────────────────────────────

  private async git(run: Run, repo?: string): Promise<{ at: GitTarget; record: Repo }> {
    const { ops } = this.opts;
    if (!ops) throw HttpError.conflict('the project has no repo host', { reason: 'no_repo_host' });
    const at = await ops.gitTarget(run.project_id, repo ? { repo } : {});
    const record = this.repos.repos.list(run.project_id).find((r) => r.name === at.label);
    if (!record || record.readonly || record.role === 'reference') {
      throw new HttpError(403, 'forbidden', `repo ${at.label} is not one this project changes`, {
        reason: 'repo_not_writable',
      });
    }
    return { at, record };
  }

  /** A host call; its failure as 502 without the integration's credentials in the message. */
  private async hosted<T>(at: GitTarget, call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } catch (err) {
      if (err instanceof HttpError) throw err;
      const status = err instanceof GitProviderError && err.code === 'not_found' ? 404 : 502;
      throw new HttpError(
        status,
        status === 404 ? 'not_found' : 'unavailable',
        at.scrub(err instanceof Error ? err.message : String(err)),
        { reason: 'integration_failed' },
      );
    }
  }

  /** Starts an allowlisted workflow, or answers the one queued or running for the head commit. */
  async startCi(runId: string, body: RunCiStart, grant: Grant | null, actor: TaskActor): Promise<RunCiStarted> {
    const caller = this.caller(grant, actor, runId);
    const key = caller.run.project_id;
    const before = this.ciQueue.get(key) ?? Promise.resolve();
    const mine = before.catch(() => undefined).then(() => this.startCiNow(caller, body));
    this.ciQueue.set(key, mine);
    try {
      return await mine;
    } finally {
      if (this.ciQueue.get(key) === mine) this.ciQueue.delete(key);
    }
  }

  private async startCiNow(
    { run, who, grant }: { run: Run; who: RunActor; grant: Grant },
    body: RunCiStart,
  ): Promise<RunCiStarted> {
    const right: RunRight = body.on === 'integration' ? 'integrations.ci_check' : 'integrations.ci_own_branch';
    this.check(run, grant, right);
    this.opts.ops?.rateCheck({ grant });
    const { at, record } = await this.git(run, body.repo);
    const allowed = this.allowlisted(run, body, at.label);
    const ref = body.on === 'integration' ? record.merge_to : run.branches?.[record.name];
    if (!ref) {
      throw HttpError.conflict(`this run has no branch in ${record.name}`, { reason: 'no_branch' });
    }
    const { git } = at;
    if (!git.dispatchWorkflow || !git.ciRuns || !git.branchHead || !git.readFile) {
      throw HttpError.conflict(`integration ${at.integration} cannot start CI workflows`, { reason: 'no_ci' });
    }
    const head = await this.hosted(at, () => git.branchHead!(at.repo, ref));
    if (!head) throw HttpError.conflict(`${ref} is not on the repo host: push it first`, { reason: 'not_pushed' });
    const own = body.on === 'own_branch';
    if (own) await this.sameFiles(at, allowed, { ref, sha: head }, record.merge_to);
    const repoName = record.name;
    const running = (
      await this.hosted(at, () => git.ciRuns!(at.repo, { workflow: body.workflow, branch: ref, sha: head }))
    ).find((r) => r.status !== 'completed' && r.sha === head);
    const reason = body.reason.trim();
    const answer = (r: { id: string; status: string; url: string; sha: string } | null) =>
      r ? { id: r.id, status: r.status, url: r.url, sha: r.sha } : null;
    if (running) {
      this.record(run, who, right, `${body.workflow} runs on ${ref} already`, reason, {
        counted: false,
        data: { workflow: body.workflow, repo: repoName, ref, ci_run: running.id },
      });
      return { workflow: body.workflow, repo: repoName, ref, started: false, run: answer(running), runs_url: null };
    }
    const manual = async () =>
      (await git.ciRuns!(at.repo, { workflow: body.workflow, branch: ref, limit: 50 })).filter(
        (r) => r.event === 'workflow_dispatch',
      );
    const earlier = own ? new Set((await this.hosted(at, manual)).map((r) => r.id)) : null;
    let started = Date.now();
    const audit = (status: string, op = 'ci.dispatch') =>
      this.opts.ops!.audit(
        { grant },
        who.actor,
        // The answer names the run just started on the project's own branch: nothing from outside.
        { integration: at.integration, integration_id: null, op, target: repoName, untrusted: false },
        run.project_id,
        status,
        Date.now() - started,
      );
    const inputs = body.inputs ?? {};
    let result: CiDispatchResult | null = null;
    /** The start failed on our side, but the host may have taken it (no answer, a 5xx). */
    let failure: HttpError | null = null;
    let refused = true;
    try {
      result = await this.hosted(at, async () => {
        try {
          return await git.dispatchWorkflow!(at.repo, {
            workflow: body.workflow,
            ref,
            ...(Object.keys(inputs).length ? { inputs } : {}),
          });
        } catch (err) {
          refused = err instanceof GitProviderError && err.outcome !== 'unknown';
          throw err;
        }
      });
      audit('ok');
    } catch (err) {
      audit(err instanceof HttpError ? `${err.statusCode} ${err.code}` : 'error');
      if (refused || !(err instanceof HttpError)) throw err;
      failure = err;
    }
    const did = failure
      ? `tried to start ${body.workflow} on ${ref} (no clear answer)`
      : `started ${body.workflow} on ${ref}`;
    this.record(run, who, right, did, reason, {
      data: { workflow: body.workflow, repo: repoName, ref, inputs, ci_run: result?.run?.id ?? null },
    });
    // The merge branch's commit is not checked: a run that did start is answered by the next try.
    if (failure && !earlier) throw failure;
    let ciRun = result?.run ?? null;
    if (earlier) {
      // The host starts a branch, not a commit: only the started run says which commit it took.
      ciRun = await this.startedRun(ciRun, earlier, manual);
      if (ciRun?.sha !== head) {
        started = Date.now();
        throw await this.stopOther({ run, who, right, at, repoName, body, ref, head, ciRun, failure, audit });
      }
    }
    return {
      workflow: body.workflow,
      repo: repoName,
      ref,
      started: true,
      run: answer(ciRun),
      runs_url: result?.runs_url ?? null,
    };
  }

  /** The CI run a start made, with its commit; null when the host does not show it in time. */
  private async startedRun(
    named: CiRunInfo | null,
    earlier: ReadonlySet<string>,
    list: () => Promise<CiRunInfo[]>,
  ): Promise<CiRunInfo | null> {
    // A host that does not name the run is asked for its newest one, which may be from an earlier start.
    const id = named && !earlier.has(named.id) ? named.id : null;
    if (id && named?.sha) return named;
    const sleep = this.opts.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
    for (const wait of [0, ...CI_RUN_LOOKS_MS]) {
      if (wait) await sleep(wait);
      const runs = await list().catch(() => []);
      const found = runs.find((r) => r.sha && (id ? r.id === id : !earlier.has(r.id)));
      if (found) return found;
    }
    return id ? named : null;
  }

  /**
   * The started run is not on the compared commit, or nothing shows that it is: cancels it, tells the controller when
   * that fails, and returns the refusal.
   */
  private async stopOther(o: {
    run: Run;
    who: RunActor;
    right: RunRight;
    at: GitTarget;
    repoName: string;
    body: RunCiStart;
    ref: string;
    head: string;
    ciRun: CiRunInfo | null;
    /** The start's own failure, when the host may have taken it anyway. */
    failure: HttpError | null;
    audit: (status: string, op: string) => void;
  }): Promise<HttpError> {
    const { run, at, body, ref, head, ciRun, failure } = o;
    const what = ciRun?.sha
      ? `${ref} moved while ${body.workflow} was started: run ${ciRun.id} took ${ciRun.sha.slice(0, 12)}, not the ` +
        `checked ${head.slice(0, 12)}`
      : failure
        ? `the start of ${body.workflow} on ${ref} failed (${failure.message}), and the repo host does not show ` +
          'whether it runs anyway'
        : `the repo host does not show which commit of ${ref} the started ${body.workflow} runs`;
    let problem = '';
    if (!ciRun) problem = 'its run is not known';
    else if (!at.git.cancelWorkflow) problem = `integration ${at.integration} cannot cancel CI runs`;
    else {
      try {
        await this.hosted(at, () => at.git.cancelWorkflow!(at.repo, ciRun.id));
        o.audit('ok', 'ci.cancel');
      } catch (err) {
        o.audit(err instanceof HttpError ? `${err.statusCode} ${err.code}` : 'error', 'ci.cancel');
        problem = err instanceof Error ? err.message : String(err);
      }
    }
    this.record(run, o.who, o.right, `${problem ? 'could not cancel' : 'cancelled'} ${body.workflow} on ${ref}`, what, {
      counted: false,
      data: { workflow: body.workflow, repo: o.repoName, ref, ci_run: ciRun?.id ?? null, sha: ciRun?.sha || null },
    });
    const reported = problem ? await this.report(run, body.workflow, o.repoName, `${what}.`, problem, ciRun) : false;
    const outcome = !problem
      ? 'It was cancelled: start it again when nothing pushes the branch.'
      : `It was not cancelled (${problem}); ` +
        (reported ? 'the controller was told.' : 'tell the controller with vibem controller request.');
    return HttpError.conflict(`${what}. ${outcome}`, {
      reason: ciRun?.sha ? 'branch_moved' : 'commit_unknown',
      checked_sha: head,
      ci_run: ciRun ? { id: ciRun.id, sha: ciRun.sha, url: ciRun.url } : null,
      cancelled: !problem,
      reported,
    });
  }

  /** Whether the project controller (or, without one, the owner) was told to look at a CI run nobody checked. */
  private async report(
    run: Run,
    workflow: string,
    repo: string,
    what: string,
    problem: string,
    ciRun: CiRunInfo | null,
  ): Promise<boolean> {
    const project = this.repos.projects.get(run.project_id);
    if (!project || !this.opts.requests) return false;
    try {
      await this.opts.requests.request(
        project,
        run,
        {
          summary: `check and stop a CI run of ${workflow} in ${repo}`,
          details:
            `Run ${run.id} asked for it, but its files were not checked against the merge branch: ${what}\n\n` +
            `Not cancelled: ${problem}.${ciRun?.url ? `\n\nCI run: ${ciRun.url}` : ''}`,
          cause: 'platform',
          urgent: true,
        },
        null,
        SYSTEM,
      );
      return true;
    } catch {
      return false; // The refusal then asks the run to report it.
    }
  }

  /** The allowlist entry that permits exactly this start; 403 otherwise. */
  private allowlisted(run: Run, body: RunCiStart, repo: string): RunCiWorkflow {
    const list = projectConfigOf(this.repos, run.project_id).run_rights.ci_workflows;
    const named = list.filter(
      (w) => w.workflow === body.workflow && (!w.repo || w.repo === repo) && w.on.includes(body.on),
    );
    const refuse = (message: string, reason: string) =>
      new HttpError(403, 'forbidden', message, { reason, setting: 'run_rights.ci_workflows' });
    if (!named.length) {
      const where = body.on === 'integration' ? 'the integration branch' : 'the run’s own branch';
      const names = [...new Set(list.filter((w) => w.on.includes(body.on)).map((w) => w.workflow))];
      throw refuse(
        `runs may not start ${body.workflow} on ${where} (allowed: ${names.join(', ') || 'none'})`,
        'workflow_not_allowed',
      );
    }
    const inputs = Object.entries(body.inputs ?? {});
    const entry = named.find((w) => inputs.every(([k, v]) => Object.hasOwn(w.inputs, k) && w.inputs[k]!.includes(v)));
    if (!entry) {
      throw refuse(
        `an input of ${body.workflow} is not allowed: ${inputs.map(([k]) => k).join(', ')}`,
        'input_not_allowed',
      );
    }
    return entry;
  }

  /**
   * A run can edit the workflow on its own branch: the workflow file and the entry's `unchanged` files must be as on
   * the merge branch, so the allowlist speaks about the content the owner knows. Both sides are read at one commit.
   */
  private async sameFiles(
    at: GitTarget,
    entry: RunCiWorkflow,
    { ref, sha }: { ref: string; sha: string },
    mergeTo: string,
  ): Promise<void> {
    const mergeHead = await this.hosted(at, () => at.git.branchHead!(at.repo, mergeTo));
    if (!mergeHead) throw HttpError.conflict(`${mergeTo} is not on the repo host`, { reason: 'no_branch' });
    for (const path of [`${WORKFLOW_DIR}${entry.workflow}`, ...entry.unchanged]) {
      const read = (commit: string) =>
        this.hosted(at, () => at.git.readFile!({ repo: at.repo, path, branch: commit })).then(
          (f) => f?.content ?? null,
        );
      const [own, merged] = [await read(sha), await read(mergeHead)];
      if (own === null || own !== merged) {
        throw new HttpError(
          403,
          'forbidden',
          `${path} on ${ref} differs from ${mergeTo}: ask the controller to start it`,
          {
            reason: 'workflow_changed',
            path,
          },
        );
      }
    }
  }
}
