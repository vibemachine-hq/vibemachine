/**
 * Pause points (task VM-95; opt-in, nothing pauses without one): the project pauses itself after given tasks reach
 * review/done or after a milestone's tasks are all done. Checked on every task and milestone event of the project;
 * firing pauses it (`pause`, actor `system`), marks the point fired (one-shot points stop being pending; recurring
 * ones fire again the next time the condition turns true) and opens a question "Paused: … — check and resume" whose
 * "Resume now" answer resumes the project; resuming it any other way resolves that question. While paused, a running
 * run finishes its own tasks but gets 409 `project_paused` for new ones. With `focus`, `task next` offers only the
 * trigger's tasks (plus `allow`) while the point is pending.
 */
import type {
  InboxItem,
  JsonObject,
  PausePoint,
  PausePointCreate,
  PausePointTrigger,
  PauseState,
  Project,
  Run,
} from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import { HttpError } from '../errors.js';
import type { EventBus } from '../events/index.js';

type Repos = Pick<Repositories, 'pausePoints' | 'tasks' | 'milestones' | 'projects' | 'inbox'>;

/** Dedup key of a project's "Paused: …" question. */
export const pauseItemKey = (projectId: string) => `pause-point:${projectId}`;

export interface PausePointServiceOptions {
  repos: Repos;
  events?: Pick<EventBus, 'publish'> | undefined;
  /** Pauses / resumes the project (ProjectService.act). */
  act: (project: Project, action: 'pause' | 'resume', actor: string) => Project;
  now?: () => number;
}

/** Whether a point still waits to fire (one-shot points fire once). */
export const pending = (p: Pick<PausePoint, 'fired_at' | 'recurring'>) => p.recurring || p.fired_at === null;

export class PausePointService {
  /** Recurring points whose condition held at the last check (they fire again only after it stops holding). */
  private readonly holding = new Set<string>();

  constructor(private readonly opts: PausePointServiceOptions) {}

  private iso(): string {
    return new Date((this.opts.now ?? Date.now)()).toISOString();
  }

  /** Pending first, then fired; oldest first within each. */
  list(project: Project): PausePoint[] {
    const all = this.opts.repos.pausePoints.list(project.id);
    return [...all.filter(pending), ...all.filter((p) => !pending(p))];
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
    if (this.satisfied(point.trigger)) {
      if (point.recurring) this.holding.add(point.id);
      else this.fire(project, point);
    }
    return repos.pausePoints.get(point.id) ?? point;
  }

  delete(project: Project, id: string, actor: string): { ok: true } {
    const point = this.opts.repos.pausePoints.get(id);
    if (!point || point.project_id !== project.id) throw HttpError.notFound('pause point not found');
    this.opts.repos.pausePoints.delete(id);
    this.holding.delete(id);
    this.publish('pause_point.deleted', project, actor, `pause point removed: ${point.label}`, point);
    return { ok: true };
  }

  focus(projectId: string): Set<string> | null {
    return pauseFocus(this.opts.repos, projectId);
  }

  private satisfied(trigger: PausePointTrigger): boolean {
    const { repos } = this.opts;
    if (trigger.kind === 'tasks') {
      const ok = trigger.on === 'review' ? ['review', 'done'] : ['done'];
      return trigger.task_ids.every((id) => {
        const t = repos.tasks.get(id);
        return !t || t.status === 'cancelled' || ok.includes(t.status);
      });
    }
    const m = repos.milestones.get(trigger.milestone_id);
    if (!m) return false;
    const tasks = repos.tasks.list(m.project_id).filter((t) => t.milestone_id === m.id && t.status !== 'cancelled');
    return tasks.length > 0 && tasks.every((t) => t.status === 'done');
  }

  /** Checks the project's pending points; fires those whose condition turned true. */
  check(projectId: string): PausePoint[] {
    const project = this.opts.repos.projects.get(projectId) as Project | undefined;
    if (!project) return [];
    const fired: PausePoint[] = [];
    for (const point of this.opts.repos.pausePoints.list(projectId).filter(pending)) {
      const now = this.satisfied(point.trigger);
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
    const line = `Pause point reached: ${point.label}.`;
    if (open) {
      repos.inbox.update(open.id, { context: `${open.context}\n${line}`.slice(0, 65_536) });
      return updated;
    }
    const item = repos.inbox.create({
      project_id: project.id,
      type: 'question',
      title: `Paused: ${point.label} — check and resume`.slice(0, 200),
      context:
        `${line}\n\nThe project is paused: the scheduler starts no runs and a running run finishes its own tasks ` +
        'but takes no new one. Check the work, then resume (here, the project header, or `vibem project resume`).',
      options: [
        { key: 'resume', label: 'Resume now' },
        { key: 'keep', label: 'Keep paused' },
      ],
      urgency: 'normal',
      task_ids: point.trigger.kind === 'tasks' ? point.trigger.task_ids : [],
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

  /** Bus listener: task/milestone changes check the points; the pause question resumes or is resolved. */
  onEvent(e: { type: string; project_id: string | null; data: unknown }): void {
    const projectId = e.project_id;
    if (!projectId) return;
    if (e.type.startsWith('task.') || e.type.startsWith('milestone.')) {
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
  repos: Pick<Repositories, 'pausePoints' | 'inbox'>,
  project: Pick<Project, 'id' | 'status'>,
): PauseState | null {
  const points = repos.pausePoints.list(project.id);
  const pendingPoints = points.filter(pending).map((p) => ({ id: p.id, label: p.label, focus: p.focus }));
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
  return { paused_by: pausedBy, pending: pendingPoints };
}

/** Task ids `task next` may offer while a focused pause point is pending; null = no focus (task VM-95). */
export function pauseFocus(
  repos: Partial<Pick<Repositories, 'pausePoints'>> & Pick<Repositories, 'tasks'>,
  projectId: string,
): Set<string> | null {
  const focused = (repos.pausePoints?.list(projectId) ?? []).filter((p) => p.focus && pending(p));
  if (focused.length === 0) return null;
  const ids = new Set<string>();
  for (const p of focused) {
    for (const id of p.allow) ids.add(id);
    if (p.trigger.kind === 'tasks') for (const id of p.trigger.task_ids) ids.add(id);
    else {
      const milestone = p.trigger.milestone_id;
      for (const t of repos.tasks.list(projectId)) if (t.milestone_id === milestone) ids.add(t.id);
    }
  }
  return ids;
}

/**
 * 409 `project_paused` when a run of a paused project asks for a task it has not claimed (`taskId`; null = `task next`
 * found none of its own). Its own tasks stay allowed, so the current one is finished and handed over.
 */
export function checkProjectPaused(
  project: Pick<Project, 'status' | 'name'>,
  run: Pick<Run, 'task_ids'> | undefined,
  taskId: string | null,
): void {
  if (!run || project.status !== 'paused') return;
  if (taskId !== null && run.task_ids.includes(taskId)) return;
  throw new HttpError(
    409,
    'project_paused',
    `project ${project.name} is paused: take no new task — finish and hand over the ones you have, then end the run`,
  );
}
