/**
 * Parallel lanes within a project (SPEC §17.35, task 474). Default one stream; once the owner raises
 * `parallel.max_lanes` (owner-only, decision 57) the project controller or the owner may open up to that many lanes.
 * A lane = name + task set (explicit tasks and/or a milestone/label filter) + owned path globs + optional model/node
 * preferences + a justification of its independence, recorded as a `decision` memory entry. Opening (and changing) a
 * lane refuses task sets shared with another open lane, unfinished task dependencies across lanes and overlapping
 * owned paths. A lane closes by hand or on its own once every task of its set is done or cancelled. The scheduler
 * side (one dev run per lane, serialized merges, conflicts pausing lanes) is task 475.
 */
import {
  overlappingGlobs,
  pathInGlobs,
  type Config,
  type Lane,
  type LaneCreate,
  type LanePatch,
  type LaneStatus,
  type LaneView,
  type Project,
  type Task,
} from '@vibem/shared';
import type { MasterDatabase, Repositories } from '../db/index.js';
import { HttpError } from '../errors.js';
import type { EventBus } from '../events/index.js';

export interface LaneServiceOptions {
  db: Pick<MasterDatabase, 'transaction'> & {
    repos: Pick<Repositories, 'lanes' | 'tasks' | 'milestones' | 'memory'> & Partial<Pick<Repositories, 'runs'>>;
  };
  events?: EventBus;
  /** The project's effective config (`parallel.max_lanes`). */
  config: (project: Project) => Config;
  /**
   * Why a run of the open lane would find no task now (VM-505: `tasks/next` for the lane with its reason), else null;
   * shown as the lane's `idle_reason`. Without it lane views carry none.
   */
  idleReason?: (lane: Lane) => string | null;
  now?: () => number;
}

/** Who opens or changes a lane. */
export interface LaneActor {
  actor: string;
  kind: 'owner' | 'controller';
}

const FINISHED = new Set(['done', 'cancelled']);
/** Runs that still hold their tasks (a merge task one of them holds is being worked on). */
const HOLDING = ['queued', 'starting', 'running', 'idle'] as const;
/** Statuses of a merge task that no run picks up by itself (VM-632): a paused lane waiting for it is stuck. */
const STUCK_STATUSES = new Set(['review', 'blocked', 'waiting', 'backlog']);

function conflict(reason: string, message: string, details: object = {}): HttpError {
  return HttpError.conflict(message, { reason, ...details });
}

export class LaneService {
  private readonly now: () => number;

  constructor(private readonly opts: LaneServiceOptions) {
    this.now = opts.now ?? Date.now;
  }

  private get repos() {
    return this.opts.db.repos;
  }

  private atomic<T>(fn: () => T): T {
    return this.opts.events
      ? this.opts.events.atomic(() => this.opts.db.transaction(fn))
      : this.opts.db.transaction(fn);
  }

  private publish(type: string, lane: Lane, actor: string, summary: string, data: Record<string, unknown>): void {
    this.opts.events?.publish({ type, project_id: lane.project_id, actor, summary, data });
  }

  /**
   * The lane's current task set: its explicit tasks plus the tasks its filter matches, and the subtasks of both,
   * recursively (VM-505: a parent with open subtasks is a container, so its subtasks are the lane's real work — also
   * subtasks created after the lane opened).
   */
  tasksOf(lane: Pick<Lane, 'project_id' | 'task_ids' | 'filter'>, all?: readonly Task[]): Task[] {
    const tasks = all ?? this.repos.tasks.list(lane.project_id);
    const ids = new Set(lane.task_ids);
    const f = lane.filter;
    const inLane = new Set(
      tasks
        .filter(
          (t) =>
            ids.has(t.id) ||
            (f !== null &&
              (f.milestone_id === undefined || t.milestone_id === f.milestone_id) &&
              (f.labels ?? []).every((l) => t.labels.includes(l))),
        )
        .map((t) => t.id),
    );
    const children = new Map<string, Task[]>();
    for (const t of tasks) {
      if (t.parent_id) children.set(t.parent_id, [...(children.get(t.parent_id) ?? []), t]);
    }
    const queue = [...inLane];
    while (queue.length > 0) {
      for (const child of children.get(queue.pop()!) ?? []) {
        if (inLane.has(child.id)) continue;
        inLane.add(child.id);
        queue.push(child.id);
      }
    }
    return tasks.filter((t) => inLane.has(t.id));
  }

  view(lane: Lane, all?: readonly Task[]): LaneView {
    const tasks = this.tasksOf(lane, all);
    const done = tasks.filter((t) => FINISHED.has(t.status)).length;
    const idle = lane.status === 'open' && !lane.paused ? (this.opts.idleReason?.(lane) ?? null) : null;
    const stuck = lane.status === 'open' ? this.stuckReason(lane, all) : null;
    return {
      ...lane,
      ...(idle ? { idle_reason: idle } : {}),
      ...(stuck ? { stuck } : {}),
      tasks: tasks.map((t) => ({ id: t.id, key: t.key, title: t.title, status: t.status, priority: t.priority })),
      progress: { total: tasks.length, done, open: tasks.length - done },
    };
  }

  /**
   * Why a paused lane is stuck (VM-632), or null: its merge task is in review/blocked/waiting/backlog and no active run
   * holds it — no merge run would pick it up, so the lane stays paused until someone acts. The reason names how the
   * last run that held the task ended (lost, failed, or ended without its branch reaching the merge branch).
   */
  stuckReason(lane: Pick<Lane, 'project_id' | 'paused'>, all?: readonly Task[]): string | null {
    const taskId = lane.paused?.task_id;
    const runs = this.repos.runs;
    if (!taskId || !runs) return null;
    const task = all ? all.find((t) => t.id === taskId) : this.repos.tasks.get(taskId);
    if (!task || !STUCK_STATUSES.has(task.status)) return null;
    const holding = HOLDING.flatMap((status) => runs.list({ project_id: lane.project_id, status }));
    if (holding.some((r) => r.task_ids.includes(task.id))) return null;
    // Runs are listed newest first.
    const last = runs.list({ project_id: lane.project_id }).find((r) => r.task_ids.includes(task.id));
    const where = `${task.key} ${task.status === 'review' ? 'in review' : `is ${task.status}`}`;
    if (!last) return `no run works on it (${where})`;
    if (last.status === 'lost') return `its run was lost (${where})`;
    if (last.status === 'failed') return `its run failed (${where})`;
    if (task.status === 'review') return `its run ended but its branch did not reach the merge branch (${where})`;
    return `no run works on it (${where})`;
  }

  /**
   * The open lanes paused on merge tasks, for a merge run that finds no ready merge task (VM-632): e.g. "lanes B, F
   * paused on VM-628 (review; stuck: its run was lost (VM-628 in review))". Null when no lane is paused.
   */
  pausedSummary(projectId: string): string | null {
    const lanes = this.openLanes(projectId).filter((l) => l.paused);
    if (lanes.length === 0) return null;
    const all = this.repos.tasks.list(projectId);
    const groups = new Map<string, { keys: string[]; what: string }>();
    for (const lane of lanes) {
      const task = lane.paused!.task_id ? all.find((t) => t.id === lane.paused!.task_id) : undefined;
      const stuck = this.stuckReason(lane, all);
      const what = task
        ? `${task.key} (${task.status}${stuck ? `; stuck: ${stuck}` : ''})`
        : `"${lane.paused!.reason}"`;
      const g = groups.get(what) ?? { keys: [], what };
      g.keys.push(lane.key);
      groups.set(what, g);
    }
    return [...groups.values()]
      .map((g) => `lane${g.keys.length === 1 ? '' : 's'} ${g.keys.join(', ')} paused on ${g.what}`)
      .join('; ');
  }

  /** Open lanes first (by key), then closed ones (newest first). */
  list(project: Project, status?: LaneStatus): LaneView[] {
    const all = this.repos.tasks.list(project.id);
    const lanes = this.repos.lanes.list(project.id, status ? { status } : {});
    const open = lanes.filter((l) => l.status === 'open');
    const closed = lanes.filter((l) => l.status === 'closed').reverse();
    return [...open, ...closed].map((l) => this.view(l, all));
  }

  /** Open lanes of a project (the scheduler's view). */
  openLanes(projectId: string): Lane[] {
    return this.repos.lanes.list(projectId, { status: 'open' });
  }

  /** The open lane whose task set holds the task (at most one — sets are disjoint). */
  laneOfTask(task: Task): Lane | undefined {
    const all = this.repos.tasks.list(task.project_id);
    return this.openLanes(task.project_id).find((l) => this.tasksOf(l, all).some((t) => t.id === task.id));
  }

  /**
   * Dev task scope (task 475): a lane run picks only from its open lane's tasks; a main-stream run (or one whose lane
   * closed meanwhile) skips the tasks of every open lane. Undefined when the project has no open lanes.
   */
  scope(
    projectId: string,
    lane: string | null,
  ): { only?: ReadonlySet<string>; except?: ReadonlySet<string> } | undefined {
    const open = this.openLanes(projectId);
    if (open.length === 0) return undefined;
    const all = this.repos.tasks.list(projectId);
    const own = lane ? open.find((l) => l.id === lane) : undefined;
    if (own) return { only: new Set(this.tasksOf(own, all).map((t) => t.id)) };
    return { except: new Set(open.flatMap((l) => this.tasksOf(l, all).map((t) => t.id))) };
  }

  /** By key (`A`, case-insensitive) or ULID within the project. */
  load(project: Project, ref: string): Lane {
    const lane =
      this.repos.lanes.getByKey(project.id, ref.toUpperCase()) ??
      [this.repos.lanes.get(ref)].find((l) => l?.project_id === project.id);
    if (!lane) throw HttpError.notFound('lane not found');
    return lane;
  }

  private maxLanes(project: Project): number {
    return this.opts.config(project).parallel.max_lanes;
  }

  /** Task refs → ids; finished tasks are refused unless the lane already holds them (`keep`, VM-505). */
  private resolveTasks(project: Project, refs: readonly string[], keep: readonly string[] = []): string[] {
    const out: string[] = [];
    for (const ref of refs) {
      const t = this.repos.tasks.getByKey(ref.toUpperCase()) ?? this.repos.tasks.get(ref);
      if (!t || t.project_id !== project.id) throw HttpError.badRequest(`task ${ref} is not a task of this project`);
      if (FINISHED.has(t.status) && !keep.includes(t.id)) {
        throw HttpError.badRequest(`task ${t.key} is already ${t.status}`);
      }
      if (!out.includes(t.id)) out.push(t.id);
    }
    return out;
  }

  private resolveFilter(project: Project, f: NonNullable<LaneCreate['filter']> | null | undefined): Lane['filter'] {
    if (!f) return null;
    const out: NonNullable<Lane['filter']> = {};
    if (f.milestone !== undefined) {
      const m =
        this.repos.milestones.getByKey(project.id, f.milestone.toUpperCase()) ??
        [this.repos.milestones.get(f.milestone)].find((x) => x?.project_id === project.id);
      if (!m) throw HttpError.badRequest(`milestone ${f.milestone} is not a milestone of this project`);
      out.milestone_id = m.id;
    }
    const labels = (f.labels ?? []).map((l) => l.trim()).filter((l) => l !== '');
    if (labels.length > 0) out.labels = labels;
    return out;
  }

  /**
   * Independence checks against the other open lanes (SPEC §17.35): a task set with at least one open task, no task
   * in another lane, no unfinished dependency across lanes, owned paths disjoint from the other lanes'.
   */
  private checkIndependent(candidate: Pick<Lane, 'project_id' | 'task_ids' | 'filter' | 'owned_paths'>, self?: Lane) {
    const all = this.repos.tasks.list(candidate.project_id);
    const byId = new Map(all.map((t) => [t.id, t]));
    const mine = this.tasksOf(candidate, all);
    if (!mine.some((t) => !FINISHED.has(t.status))) {
      throw HttpError.badRequest('the lane has no open tasks (give tasks or a filter that matches open tasks)');
    }
    const mineIds = new Set(mine.map((t) => t.id));
    for (const other of this.openLanes(candidate.project_id)) {
      if (other.id === self?.id) continue;
      const theirs = this.tasksOf(other, all).filter((t) => !FINISHED.has(t.status));
      const shared = theirs.filter((t) => mineIds.has(t.id));
      if (shared.length > 0) {
        throw conflict('lane_overlap', `tasks already in lane ${other.key}: ${shared.map((t) => t.key).join(', ')}`, {
          lane: other.key,
          tasks: shared.map((t) => t.key),
        });
      }
      const theirIds = new Set(theirs.map((t) => t.id));
      const open = (id: string) => {
        const t = byId.get(id);
        return t !== undefined && !FINISHED.has(t.status);
      };
      const deps: string[] = [];
      for (const t of mine) {
        for (const d of t.depends_on) if (theirIds.has(d) && open(d)) deps.push(`${t.key} → ${byId.get(d)!.key}`);
      }
      for (const t of theirs) {
        for (const d of t.depends_on) if (mineIds.has(d) && open(d)) deps.push(`${t.key} → ${byId.get(d)!.key}`);
      }
      if (deps.length > 0) {
        throw conflict(
          'lane_dependency',
          `task dependencies across lanes (with lane ${other.key}): ${deps.join(', ')}`,
          {
            lane: other.key,
            dependencies: deps,
          },
        );
      }
      const paths = overlappingGlobs(candidate.owned_paths, other.owned_paths);
      if (paths.length > 0) {
        throw conflict(
          'lane_overlap',
          `owned paths overlap with lane ${other.key}: ${paths.map(([a, b]) => `${a} ~ ${b}`).join(', ')}`,
          { lane: other.key, paths },
        );
      }
    }
  }

  open(project: Project, input: LaneCreate, who: LaneActor): LaneView {
    if (project.kind === 'workshop') throw conflict('workshop', 'workshops have no lanes');
    const max = this.maxLanes(project);
    if (max <= 1) {
      throw conflict(
        'lanes_disabled',
        'parallel lanes are off for this project (parallel.max_lanes = 1); only the owner can raise it',
        { max_lanes: max },
      );
    }
    return this.atomic(() => {
      const open = this.openLanes(project.id).length;
      if (open >= max) {
        throw conflict('lane_limit', `${open} of ${max} parallel lanes are open (owner-set limit)`, { max_lanes: max });
      }
      const candidate = {
        project_id: project.id,
        task_ids: this.resolveTasks(project, input.tasks ?? []),
        filter: this.resolveFilter(project, input.filter),
        owned_paths: [...new Set(input.owned_paths.map((p) => p.trim()))],
      };
      this.checkIndependent(candidate);
      const lane = this.repos.lanes.create({
        ...candidate,
        name: input.name,
        model: input.model ?? null,
        node: input.node ?? null,
        justification: input.justification.trim(),
        created_by: who.actor,
      });
      const decision = this.repos.memory.create({
        project_id: project.id,
        kind: 'decision',
        title: `Lane ${lane.key} opened: ${lane.name}`,
        body: `${lane.justification}\n\nOwned paths: ${lane.owned_paths.join(', ')}`,
        tags: ['lane'],
        task_ids: this.tasksOf(lane)
          .filter((t) => !FINISHED.has(t.status))
          .map((t) => t.id)
          .slice(0, 100),
        source: who.kind,
      });
      this.opts.events?.publish({
        type: 'memory.created',
        project_id: project.id,
        actor: who.actor,
        summary: `decision: ${decision.title}`,
        data: decision,
      });
      const stored = this.repos.lanes.update(lane.id, { decision_id: decision.id })!;
      this.publish('lane.opened', stored, who.actor, `lane ${stored.key} opened: ${stored.name}`, { lane: stored });
      return this.view(stored);
    });
  }

  update(lane: Lane, patch: LanePatch, who: LaneActor): LaneView {
    if (lane.status !== 'open') throw conflict('lane_closed', `lane ${lane.key} is closed`);
    const project = { id: lane.project_id } as Project;
    return this.atomic(() => {
      const next = {
        project_id: lane.project_id,
        task_ids: patch.tasks !== undefined ? this.resolveTasks(project, patch.tasks, lane.task_ids) : lane.task_ids,
        filter: patch.filter !== undefined ? this.resolveFilter(project, patch.filter) : lane.filter,
        owned_paths:
          patch.owned_paths !== undefined ? [...new Set(patch.owned_paths.map((p) => p.trim()))] : lane.owned_paths,
      };
      this.checkIndependent(next, lane);
      const values = {
        ...(patch.name !== undefined ? { name: patch.name } : {}),
        ...(patch.tasks !== undefined ? { task_ids: next.task_ids } : {}),
        ...(patch.filter !== undefined ? { filter: next.filter } : {}),
        ...(patch.owned_paths !== undefined ? { owned_paths: next.owned_paths } : {}),
        ...(patch.model !== undefined ? { model: patch.model } : {}),
        ...(patch.node !== undefined ? { node: patch.node } : {}),
      };
      const fields = Object.keys(values);
      const updated = this.repos.lanes.update(lane.id, values)!;
      if (fields.length > 0) {
        this.publish('lane.updated', updated, who.actor, `lane ${updated.key} updated (${fields.join(', ')})`, {
          id: updated.id,
          key: updated.key,
          fields,
        });
      }
      return this.view(updated);
    });
  }

  close(lane: Lane, reason: string | undefined, actor: string, auto = false): LaneView {
    if (lane.status !== 'open') return this.view(lane);
    const why = reason?.trim() || (auto ? 'every task of the lane is finished' : 'closed by hand');
    return this.atomic(() => {
      const closed = this.repos.lanes.update(lane.id, {
        status: 'closed',
        closed_at: new Date(this.now()).toISOString(),
        closed_reason: why,
        paused: null,
      })!;
      this.publish('lane.closed', closed, actor, `lane ${closed.key} closed: ${why}`, {
        id: closed.id,
        key: closed.key,
        reason: why,
        auto,
      });
      return this.view(closed);
    });
  }

  /**
   * A merge conflict (task 475): the run's own lane and every open lane owning a conflicting file pause until the
   * branch of the run that resolves the merge task lands in the merge branch ({@link resumeMerged}, VM-480) or the
   * merge task is done or cancelled — the scheduler starts no run in a paused lane.
   */
  pauseForConflict(
    run: { project_id: string; lane_id: string | null },
    taskKey: string,
    files: readonly string[],
  ): Lane[] {
    const task = this.repos.tasks.getByKey(taskKey);
    const involved = this.openLanes(run.project_id).filter(
      (l) => l.id === run.lane_id || files.some((f) => pathInGlobs(f, l.owned_paths)),
    );
    const paused: Lane[] = [];
    for (const lane of involved) {
      if (lane.paused?.task_id && lane.paused.task_id === task?.id) continue;
      const reason = `merge conflict: ${taskKey}`;
      const updated = this.atomic(() => {
        const u = this.repos.lanes.update(lane.id, {
          paused: { reason, task_id: task?.id ?? null, at: new Date(this.now()).toISOString() },
        })!;
        this.publish('lane.paused', u, 'system', `lane ${u.key} paused: ${reason}`, {
          id: u.id,
          key: u.key,
          reason,
          task_id: task?.id ?? null,
        });
        return u;
      });
      paused.push(updated);
    }
    return paused;
  }

  /**
   * The branch of a run that worked on lanes' merge tasks landed in its merge branch (VM-480): those lanes resume now,
   * while the merge task still waits in review for its test run. Returns the resumed lanes.
   */
  resumeMerged(run: { project_id: string; task_ids: readonly string[] }, bases: readonly string[]): Lane[] {
    const resumed: Lane[] = [];
    for (const lane of this.openLanes(run.project_id)) {
      const taskId = lane.paused?.task_id;
      if (!taskId || !run.task_ids.includes(taskId)) continue;
      const key = this.repos.tasks.get(taskId)?.key ?? 'merge task';
      const reason = `${key} merged into ${bases.join(', ')}`;
      resumed.push(
        this.atomic(() => {
          const u = this.repos.lanes.update(lane.id, { paused: null })!;
          this.publish('lane.resumed', u, 'system', `lane ${u.key} resumed: ${reason}`, {
            id: u.id,
            key: u.key,
            reason,
            task_id: taskId,
          });
          return u;
        }),
      );
    }
    return resumed;
  }

  /**
   * After task changes: resumes lanes whose merge task is finished (or gone) and closes the open lanes whose task set
   * is finished.
   */
  refresh(projectId: string, actor: string): void {
    const lanes = this.openLanes(projectId);
    if (lanes.length === 0) return;
    const all = this.repos.tasks.list(projectId);
    for (const lane of lanes) {
      if (lane.paused?.task_id) {
        const merge = all.find((t) => t.id === lane.paused!.task_id);
        if (!merge || FINISHED.has(merge.status)) {
          this.atomic(() => {
            const u = this.repos.lanes.update(lane.id, { paused: null })!;
            this.publish('lane.resumed', u, actor, `lane ${u.key} resumed: ${merge?.key ?? 'merge task'} finished`, {
              id: u.id,
              key: u.key,
            });
          });
        }
      }
      const tasks = this.tasksOf(lane, all);
      if (tasks.length > 0 && tasks.every((t) => FINISHED.has(t.status))) this.close(lane, undefined, actor, true);
    }
  }
}
