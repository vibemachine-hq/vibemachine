/**
 * Pause points (task VM-95; opt-in, nothing pauses without one): the project pauses itself after given tasks reach
 * review/done or after a milestone's tasks are all done. Checked on every task and milestone event of the project;
 * firing pauses it (`pause`, actor `system`), marks the point fired (one-shot points stop being pending; recurring
 * ones fire again the next time the condition turns true) and opens a question "Paused: … — check and resume" whose
 * "Resume now" answer resumes the project; resuming it any other way resolves that question. Paused means only that no
 * run starts automatically (VM-939): active runs keep working and take tasks, and the owner and controllers still
 * start runs by hand. With `focus`, `task next` offers only the trigger's tasks (plus `allow`) while the point is
 * pending; the focus of a recurring point rests while its condition holds (VM-2311). A deleted milestone takes its
 * pending points with it (VM-2386).
 *
 * Pause after cycle (task VM-945) is the point kind `cycle`: while it is pending the project **drains** — `task next`
 * gives dev and side-mode runs no new task (merge and test runs work as before), so no new run or lane starts; active
 * runs finish, their branches are merged (merge runs for conflicts) and test runs verify the cycle's tasks. Fix-ups of
 * them (a test run sent one back to ready) stay ready (`fixups: leave`, the default) or are taken by dev runs
 * (`include`). It fires — the normal pause plus the question with a summary (done, merged, tested, left over) — once
 * no run of the project is active, no merge is in flight and none of the cycle's tasks waits for a merge or a test.
 * Resuming the project (`vibem project resume`, Cancel drain in the UI) removes the point, also when it was paused by
 * hand meanwhile (VM-3195).
 */
import { closeFilling } from '../tasks/cycles.js';
import type {
  CycleFixups,
  InboxItem,
  JsonObject,
  PausePoint,
  PausePointCreate,
  PausePointTrigger,
  PauseState,
  Project,
  Run,
  Task,
} from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import { OPEN_TASK_STATUSES } from '../db/repositories/tasks.js';
import { HttpError } from '../errors.js';
import type { EventBus } from '../events/index.js';
import { awaitingDesignReview } from '../tasks/design-review.js';
import { waitsForDevWork } from '../tasks/review-gate.js';
import { unmergedReview } from '../tasks/test-scope.js';
import { isKeptWorkRun } from '../runs/mode.js';

type Repos = Pick<Repositories, 'pausePoints' | 'tasks' | 'milestones' | 'projects' | 'inbox' | 'runs'>;

/**
 * Run statuses that keep a drain going (VM-945); an `idle` run counts while the owner has it taken over or while it is
 * kept on a usage limit (VM-2035).
 */
const ACTIVE_RUN = ['queued', 'starting', 'running'] as const;
/** Sessions that never take part in a cycle: they do not hold a drain (VM-945). */
const SESSION_MODES = new Set(['chat', 'controller']);
/** Modes `task next` still serves while the project drains (VM-945). */
const DRAIN_MODES = new Set(['merge', 'test']);

type CyclePoint = PausePoint & { trigger: Extract<PausePointTrigger, { kind: 'cycle' }> };
const isCycle = (p: PausePoint): p is CyclePoint => p.trigger.kind === 'cycle';

/** Dedup key of a project's "Paused: …" question. */
export const pauseItemKey = (projectId: string) => `pause-point:${projectId}`;

export interface PausePointServiceOptions {
  repos: Repos;
  events?: Pick<EventBus, 'publish'> | undefined;
  /** Pauses / resumes the project (ProjectService.act). */
  act: (project: Project, action: 'pause' | 'resume', actor: string) => Project;
  /** Whether merges of the project's ended runs are in flight (VM-945: a drain waits for them). */
  merging?: (projectId: string) => boolean;
  now?: () => number;
}

/** Whether a point still waits to fire (one-shot points fire once). */
export const pending = (p: Pick<PausePoint, 'fired_at' | 'recurring'>) => p.recurring || p.fired_at === null;

/** Whether the tasks or the milestone of a point are where it waits for them now (a cycle point: {@link drainWaits}). */
function triggerReached(repos: Pick<Repositories, 'tasks'>, point: Pick<PausePoint, 'project_id' | 'trigger'>) {
  const trigger = point.trigger;
  if (trigger.kind === 'cycle') return false;
  if (trigger.kind === 'tasks') {
    // Verified (waits for the owner's approval) is past review (VM-2411).
    const ok = trigger.on === 'review' ? ['review', 'verified', 'done'] : ['done'];
    return trigger.task_ids.every((id) => {
      const t = repos.tasks.get(id);
      return !t || t.status === 'cancelled' || ok.includes(t.status);
    });
  }
  const tasks = repos.tasks
    .list(point.project_id)
    .filter((t) => t.milestone_id === trigger.milestone_id && t.status !== 'cancelled');
  return tasks.length > 0 && tasks.every((t) => t.status === 'done');
}

/** Whether a point waits for a milestone that no longer exists (VM-2386). */
const milestoneGone = (repos: Pick<Repositories, 'milestones'>, point: Pick<PausePoint, 'trigger'>) =>
  point.trigger.kind === 'milestone' && !repos.milestones.get(point.trigger.milestone_id);

export class PausePointService {
  /**
   * Recurring points whose condition held at the last check (they fire again only after it stops holding). Kept in
   * memory: worked out again when the master starts and for an imported project (VM-2244).
   */
  private readonly holding = new Set<string>();

  constructor(private readonly opts: PausePointServiceOptions) {
    for (const project of opts.repos.projects.list()) this.restoreHolding(project.id);
  }

  /** Notes which recurring points of the project hold already, without firing them: a restart is no new time. */
  private restoreHolding(projectId: string): void {
    for (const point of this.opts.repos.pausePoints.list(projectId)) {
      if (point.recurring && this.satisfied(point)) this.holding.add(point.id);
    }
  }

  private iso(): string {
    return new Date((this.opts.now ?? Date.now)()).toISOString();
  }

  /** Pending first, then fired; oldest first within each. */
  list(project: Project): PausePoint[] {
    const all = this.opts.repos.pausePoints
      .list(project.id)
      .map((p) => (isCycle(p) && pending(p) ? { ...p, waiting: this.drainWaits(p) } : p));
    return [...all.filter(pending), ...all.filter((p) => !pending(p))];
  }

  /** The project's pending pause after cycle (VM-945), if it drains. */
  draining(projectId: string): PausePoint | null {
    return this.opts.repos.pausePoints.list(projectId).find((p) => isCycle(p) && pending(p)) ?? null;
  }

  /** What the drain of `point` still waits for (VM-945), see {@link drainWaits}. */
  drainWaits(point: PausePoint): string[] {
    return drainWaits(this.opts.repos, point, this.opts.merging, (this.opts.now ?? Date.now)());
  }

  /** Cancels the drain (VM-945): the pending cycle point goes, the project works on. Whether there was one. */
  cancelDrain(project: Project, actor: string): boolean {
    const point = this.draining(project.id);
    if (!point) return false;
    this.opts.repos.pausePoints.delete(point.id);
    this.publish('pause_point.deleted', project, actor, `pause after cycle cancelled: ${point.label}`, point);
    return true;
  }

  create(project: Project, body: PausePointCreate, actor: string): PausePoint {
    const { repos } = this.opts;
    const task = (ref: string) => {
      const t = repos.tasks.resolve(ref);
      if (!t || t.project_id !== project.id) throw HttpError.notFound(`task ${ref} not found in ${project.slug}`);
      return t;
    };
    let trigger: PausePointTrigger;
    let label: string;
    if (body.after_cycle) return this.startDrain(project, body.fixups ?? 'leave', actor);
    if (body.after_tasks) {
      const tasks = [...new Map(body.after_tasks.map((r) => task(r)).map((t) => [t.id, t])).values()];
      const on = body.on ?? 'done';
      trigger = { kind: 'tasks', task_ids: tasks.map((t) => t.id), on };
      label = `after ${tasks.map((t) => t.key).join(', ')} ${on === 'review' ? 'reach review' : 'done'}`;
    } else {
      const ref = body.after_milestone!;
      const m = repos.milestones.getByKey(project.id, ref) ?? repos.milestones.get(ref);
      if (!m || m.project_id !== project.id) throw HttpError.notFound(`milestone ${ref} not found in ${project.slug}`);
      trigger = { kind: 'milestone', milestone_id: m.id };
      label = `after milestone ${m.key} (${m.title})`.slice(0, 200);
    }
    const allow = (body.allow ?? []).map((r) => task(r).id);
    const point = repos.pausePoints.create({
      project_id: project.id,
      trigger,
      label,
      focus: body.focus ?? false,
      allow,
      recurring: body.recurring ?? false,
      created_by: actor,
    });
    this.publish('pause_point.created', project, actor, `pause point added: ${label}`, point);
    // Already true (e.g. the tasks are done): a one-shot point fires right away, a recurring one waits for the next time.
    if (this.satisfied(point)) {
      if (point.recurring) this.holding.add(point.id);
      else this.fire(project, point);
    }
    return repos.pausePoints.get(point.id) ?? point;
  }

  /**
   * Pause after cycle (VM-945): a pending `cycle` point over the work in flight now — the tasks in progress or in
   * review and those of the active runs. Already draining: the pending point. A paused project: 409. Nothing in flight:
   * it fires at once (the project pauses).
   */
  private startDrain(project: Project, fixups: CycleFixups, actor: string): PausePoint {
    const { repos } = this.opts;
    const current = (repos.projects.get(project.id) as Project | undefined) ?? project;
    if (current.status !== 'active') {
      throw new HttpError(409, 'invalid_transition', `cannot pause after cycle a project that is ${current.status}`, {
        from: current.status,
        action: 'pause',
      });
    }
    const existing = this.draining(project.id);
    if (existing) return { ...existing, waiting: this.drainWaits(existing) };
    // Pause after this cycle (VM-1607): the filling cycle closes at once; the drain waits for it to be verified.
    closeFilling(repos as never, project.id, 'pause');
    const ids = new Set<string>();
    for (const t of repos.tasks.list(project.id, { status: ['in_progress', 'review'] })) ids.add(t.id);
    for (const status of ACTIVE_RUN) {
      for (const r of repos.runs.list({ project_id: project.id, status })) {
        if (!SESSION_MODES.has(r.mode)) for (const id of r.task_ids) ids.add(id);
      }
    }
    const n = ids.size;
    const point = repos.pausePoints.create({
      project_id: project.id,
      trigger: { kind: 'cycle', task_ids: [...ids].slice(0, 5000), fixups },
      label: `after this cycle (${n} task${n === 1 ? '' : 's'} in flight${fixups === 'include' ? ', fix-ups included' : ''})`,
      created_by: actor,
    });
    this.publish('pause_point.created', project, actor, `pause after cycle: the project drains`, point);
    if (this.satisfied(point)) this.fire(current, point);
    const after = repos.pausePoints.get(point.id) ?? point;
    return pending(after) ? { ...after, waiting: this.drainWaits(after) } : after;
  }

  delete(project: Project, id: string, actor: string): { ok: true } {
    const point = this.opts.repos.pausePoints.get(id);
    if (!point || point.project_id !== project.id) throw HttpError.notFound('pause point not found');
    this.opts.repos.pausePoints.delete(id);
    this.holding.delete(id);
    this.publish('pause_point.deleted', project, actor, `pause point removed: ${point.label}`, point);
    return { ok: true };
  }

  /** Removes the pending points whose milestone is gone (deleted, or its creation undone): they can never fire. */
  private dropMilestonePoints(projectId: string, actor: string): void {
    const { repos } = this.opts;
    const project = repos.projects.get(projectId) as Project | undefined;
    if (!project) return;
    for (const point of repos.pausePoints.list(projectId)) {
      if (pending(point) && milestoneGone(repos, point)) this.delete(project, point.id, actor);
    }
  }

  focus(projectId: string, mode?: string): Set<string> | null {
    return pauseFocus(this.opts.repos, projectId, mode);
  }

  private satisfied(point: PausePoint): boolean {
    if (isCycle(point)) return this.drainWaits(point).length === 0;
    return triggerReached(this.opts.repos, point);
  }

  /** Checks the project's pending points; fires those whose condition turned true. */
  check(projectId: string): PausePoint[] {
    const project = this.opts.repos.projects.get(projectId) as Project | undefined;
    if (!project) return [];
    const fired: PausePoint[] = [];
    for (const point of this.opts.repos.pausePoints.list(projectId).filter(pending)) {
      const now = this.satisfied(point);
      if (point.recurring) {
        const was = this.holding.has(point.id);
        if (now) this.holding.add(point.id);
        else this.holding.delete(point.id);
        if (!now || was) continue;
      } else if (!now) continue;
      fired.push(this.fire(project, point));
    }
    return fired;
  }

  private fire(project: Project, point: PausePoint): PausePoint {
    const { repos } = this.opts;
    const at = this.iso();
    const updated = repos.pausePoints.markFired(point.id, at) ?? point;
    const current = (repos.projects.get(project.id) as Project | undefined) ?? project;
    if (current.status === 'active') this.opts.act(current, 'pause', 'system');
    this.publish('pause_point.fired', project, 'system', `pause point reached: ${point.label}`, updated);
    const key = pauseItemKey(project.id);
    const open = repos.inbox.list({ project_id: project.id, status: 'open' }).find((i) => i.dedup_key === key);
    const line = isCycle(point) ? this.cycleSummary(point) : `Pause point reached: ${point.label}.`;
    if (open) {
      repos.inbox.update(open.id, { context: `${open.context}\n${line}`.slice(0, 65_536) });
      return updated;
    }
    const item = repos.inbox.create({
      project_id: project.id,
      type: 'question',
      title: (isCycle(point)
        ? 'Paused after the cycle — check and resume'
        : `Paused: ${point.label} — check and resume`
      ).slice(0, 200),
      context:
        `${line}\n\nThe project is paused: automatic runs stopped; manual runs and active runs continue (the owner and ` +
        'controllers still start runs by hand). Check the work, then resume (here, the project header, or ' +
        '`vibem project resume`).',
      options: [
        { key: 'resume', label: 'Resume now' },
        { key: 'keep', label: 'Keep paused' },
      ],
      urgency: 'normal',
      task_ids: point.trigger.kind === 'milestone' ? [] : point.trigger.task_ids.slice(0, 50),
      dedup_key: key,
      created_by: 'system',
    });
    this.opts.events?.publish({
      type: 'inbox.created',
      actor: 'system',
      project_id: project.id,
      summary: item.title,
      data: item as unknown as JsonObject,
    });
    return updated;
  }

  /**
   * The owner's notice when a drain ends (VM-945): the cycle's tasks done, merged (their work is on the merge branch),
   * tested (verified or done) and left over (with their status).
   */
  private cycleSummary(point: CyclePoint): string {
    const { repos } = this.opts;
    const tasks = point.trigger.task_ids.map((id) => repos.tasks.get(id)).filter((t): t is Task => !!t);
    const unmerged = unmergedReview(repos, point.project_id, (this.opts.now ?? Date.now)());
    const keys = (list: Task[]) =>
      list.length === 0
        ? 'none'
        : list
            .slice(0, 40)
            .map((t) => t.key)
            .join(', ') + (list.length > 40 ? ` and ${list.length - 40} more` : '');
    const done = tasks.filter((t) => t.status === 'done');
    const merged = tasks.filter((t) => ['review', 'verified', 'done'].includes(t.status) && !unmerged.has(t.id));
    const tested = tasks.filter((t) => t.status === 'verified' || t.status === 'done');
    const left = tasks.filter((t) => !['done', 'verified', 'cancelled'].includes(t.status));
    const leftText =
      left.length === 0
        ? 'none'
        : left
            .slice(0, 40)
            .map((t) => `${t.key} (${t.status})`)
            .join(', ') + (left.length > 40 ? ` and ${left.length - 40} more` : '');
    const fixups =
      point.trigger.fixups === 'leave' ? ' Fix-ups sent back by test runs were left in ready for after the pause.' : '';
    return (
      `The cycle ended (pause after cycle, ${tasks.length} task${tasks.length === 1 ? '' : 's'}): no run is active and ` +
      `nothing waits for a merge or a test.\n- Done: ${keys(done)}\n- Merged: ${keys(merged)}\n- Tested: ${keys(tested)}` +
      `\n- Left over: ${leftText}${fixups}`
    );
  }

  /** Checks every draining project (VM-945): a timer catches merges that end without an event. */
  checkDraining(): void {
    for (const project of this.opts.repos.projects.list() as Project[]) {
      if (project.status === 'active' && this.draining(project.id)) this.check(project.id);
    }
  }

  /** Bus listener: task/milestone changes check the points; the pause question resumes or is resolved. */
  onEvent(e: { type: string; project_id: string | null; actor?: string; data: unknown }): void {
    const projectId = e.project_id;
    if (!projectId) return;
    if (e.type === 'milestone.deleted') this.dropMilestonePoints(projectId, e.actor ?? 'system');
    if (e.type.startsWith('task.') || e.type.startsWith('milestone.')) {
      this.check(projectId);
      return;
    }
    if (e.type === 'project.imported') {
      this.restoreHolding(projectId);
      return;
    }
    // A drain (VM-945) also ends with a run or a merge.
    if ((e.type.startsWith('run.') || e.type.startsWith('merge')) && this.draining(projectId)) {
      this.check(projectId);
      return;
    }
    if (e.type === 'inbox.answered') {
      const item = e.data as InboxItem | undefined;
      if (item?.dedup_key !== pauseItemKey(projectId) || item.answer?.option !== 'resume') return;
      const project = this.opts.repos.projects.get(projectId) as Project | undefined;
      if (project?.status === 'paused') this.opts.act(project, 'resume', item.answer.by);
      return;
    }
    if (e.type === 'project.resumed') {
      const key = pauseItemKey(projectId);
      for (const i of this.opts.repos.inbox.list({ project_id: projectId, status: 'open' })) {
        if (i.dedup_key === key) this.opts.repos.inbox.update(i.id, { status: 'resolved' });
      }
    }
  }

  private publish(type: string, project: Project, actor: string, summary: string, point: PausePoint): void {
    this.opts.events?.publish({
      type,
      actor,
      project_id: project.id,
      summary,
      data: point as unknown as JsonObject,
    });
  }
}

/**
 * Why a project is paused and its pending pause points (task VM-175, `GET /scheduler` and `vibem run mode`): the
 * pause point that paused it while its "Paused: …" question is open (the latest fired one), else null; null overall
 * when there is neither.
 */
export function pauseState(
  repos: Pick<Repositories, 'pausePoints' | 'inbox'> & Partial<Pick<Repositories, 'runs' | 'tasks'>>,
  project: Pick<Project, 'id' | 'status'>,
  merging?: (projectId: string) => boolean,
  now = Date.now(),
): PauseState | null {
  const points = repos.pausePoints.list(project.id);
  const pendingPoints = points.filter(pending).map((p) => ({ id: p.id, label: p.label, focus: p.focus }));
  const drain = points.find((p) => isCycle(p) && pending(p)) as CyclePoint | undefined;
  const draining = drain
    ? {
        id: drain.id,
        since: drain.created_at,
        fixups: drain.trigger.fixups,
        waiting:
          repos.runs && repos.tasks
            ? drainWaits({ ...repos, runs: repos.runs, tasks: repos.tasks }, drain, merging, now)
            : [],
      }
    : undefined;
  let pausedBy: string | null = null;
  if (project.status === 'paused') {
    const key = pauseItemKey(project.id);
    if (repos.inbox.list({ project_id: project.id, status: 'open' }).some((i) => i.dedup_key === key)) {
      const last = points
        .filter((p) => p.fired_at !== null)
        .sort((a, b) => (b.fired_at ?? '').localeCompare(a.fired_at ?? ''))[0];
      pausedBy = last?.label ?? null;
    }
  }
  if (pendingPoints.length === 0 && pausedBy === null) return null;
  return { paused_by: pausedBy, pending: pendingPoints, ...(draining ? { draining } : {}) };
}

/**
 * Task ids `task next` may offer in `mode`; null = no restriction. A focused pause point (task VM-95) gives out only
 * its tasks and allowlist until its condition holds: a recurring point stays pending after it fired, but holds other
 * work back again only once its condition stops holding (VM-2311), and a point whose milestone is gone holds nothing
 * (VM-2386: left by a delete of an older version). A draining project (pause after cycle, VM-945) gives
 * dev and side-mode runs nothing new — with `fixups: include` only the cycle's tasks and their subtasks; merge and test
 * runs are not held. Both: what both allow.
 */
export function pauseFocus(
  repos: Partial<Pick<Repositories, 'pausePoints'>> & Pick<Repositories, 'tasks' | 'milestones'>,
  projectId: string,
  mode?: string,
): Set<string> | null {
  const points = (repos.pausePoints?.list(projectId) ?? []).filter(pending);
  const drain = points.find(isCycle);
  let drained: Set<string> | null = null;
  if (drain && !(mode !== undefined && DRAIN_MODES.has(mode))) {
    drained = new Set();
    if (drain.trigger.fixups === 'include') {
      for (const id of drain.trigger.task_ids) {
        drained.add(id);
        for (const c of repos.tasks.children(id)) drained.add(c.id);
      }
    }
  }
  const focused = points.filter(
    (p) => p.focus && !isCycle(p) && !milestoneGone(repos, p) && !(p.recurring && triggerReached(repos, p)),
  );
  if (focused.length === 0) return drained;
  const ids = new Set<string>();
  for (const p of focused) {
    for (const id of p.allow) ids.add(id);
    if (p.trigger.kind === 'tasks') for (const id of p.trigger.task_ids) ids.add(id);
    else if (p.trigger.kind === 'milestone') {
      const milestone = p.trigger.milestone_id;
      for (const t of repos.tasks.list(projectId, { milestone_id: milestone })) ids.add(t.id);
    }
  }
  return drained ? new Set([...ids].filter((id) => drained.has(id))) : ids;
}

/** Whether the project drains for a pause after cycle (VM-945). */
export function drainingProject(repos: Partial<Pick<Repositories, 'pausePoints'>>, projectId: string): boolean {
  return (repos.pausePoints?.list(projectId) ?? []).some((p) => isCycle(p) && pending(p));
}

/**
 * What a drain still waits for (VM-945), one line each, empty when the cycle is over: active runs of the project
 * (chats and controllers aside), merges of ended runs in flight, merge tasks of the cycle, the cycle's tasks in
 * review (their merge or their test; a design waiting for its review item is the owner's, not the cycle's, and a task
 * waiting for the owner or for dev work the drain does not move is left over, VM-2037, VM-2243) and, with
 * `fixups: include`, the cycle's tasks a test run sent back to ready.
 */
export function drainWaits(
  repos: Pick<Repositories, 'runs' | 'tasks'> & Partial<Pick<Repositories, 'config' | 'inbox' | 'projects'>>,
  point: PausePoint,
  merging: ((projectId: string) => boolean) | undefined,
  now: number,
): string[] {
  if (!isCycle(point)) return [];
  const projectId = point.project_id;
  const out: string[] = [];
  const key = (id: string) => repos.tasks.get(id)?.key ?? id;
  const runs: Run[] = [
    ...ACTIVE_RUN.flatMap((status) => repos.runs.list({ project_id: projectId, status })),
    // Taken over (task 81) or kept on a usage limit with its tasks (VM-1677, VM-2035).
    ...repos.runs
      .list({ project_id: projectId, status: 'idle' })
      .filter((r) => r.takeover || r.stamps.limit_aside || isKeptWorkRun(r)),
  ].filter((r) => !SESSION_MODES.has(r.mode));
  for (const r of runs) {
    const tasks = r.task_ids.map(key);
    out.push(`${r.mode} run ${r.id.slice(-6)} ${r.status}${tasks.length ? ` (${tasks.join(', ')})` : ''}`);
  }
  if (merging?.(projectId)) out.push('merges of ended runs in flight');
  const cycle = new Set(point.trigger.task_ids);
  const unmerged = unmergedReview(repos, projectId, now);
  const design = awaitingDesignReview(repos, projectId);
  // Nothing closed is waited for; closed cycle tasks still name the merge tasks they needed.
  const tasks = repos.tasks.list(projectId, { status: OPEN_TASK_STATUSES });
  const cycleDeps = new Set(
    repos.tasks
      .getMany([...cycle])
      .filter((t) => t.project_id === projectId)
      .flatMap((t) => t.depends_on),
  );
  for (const t of tasks) {
    // Merge tasks the cycle needs: those its tasks depend on and those filed while it drains.
    const ofCycle =
      t.type === 'merge' &&
      ['ready', 'in_progress', 'review'].includes(t.status) &&
      (t.created_at >= point.created_at || cycleDeps.has(t.id));
    if (ofCycle) {
      out.push(`${t.key} (merge) ${t.status}`);
      continue;
    }
    if (!cycle.has(t.id)) continue;
    // `fixups: include`: a cycle task sent back to ready is the cycle's work until a dev run hands it in again.
    if (point.trigger.fixups === 'include' && t.status === 'ready') {
      if (!runs.some((r) => r.task_ids.includes(t.id))) out.push(`${t.key} sent back, waits for a dev run`);
      continue;
    }
    if (t.status !== 'review' || design.has(t.id)) continue;
    if (runs.some((r) => r.task_ids.includes(t.id))) continue; // named with its run above
    // A review task waiting for the owner or for dev work the drain does not move (VM-2037, VM-2243: e.g. a ready,
    // waiting or verified dependency or subtask outside the cycle's fixups) can never be tested in it: left over, not a
    // test the drain waits for.
    const movable = (b: Task) => point.trigger.fixups === 'include' && cycle.has(b.id) && b.status === 'ready';
    if (waitsForDevWork(repos, t).some((b) => !movable(b))) continue;
    const why = unmerged.get(t.id);
    out.push(why ? `${t.key} in review, waits for its merge` : `${t.key} in review, waits for a test run`);
  }
  return out;
}
