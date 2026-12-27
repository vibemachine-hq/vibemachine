/**
 * Parallel lanes within a project (SPEC §17.35, task 474). Default one stream; once the owner raises
 * `workflow.max_dev_runs` (owner-only, decision 57) the project controller or the owner may open up to that many lanes.
 * A lane = name + task set (explicit tasks and/or a milestone/label filter) + owned path globs + optional model/node
 * preferences + a justification of its independence, kept on the lane and in its `lane.opened` / `lane.updated` events
 * (VM-1595: no `decision` memory entry; decisions about the lane go stale when it closes). Opening (and changing) a
 * lane refuses task sets shared with another open lane, unfinished task dependencies across lanes and overlapping
 * owned paths. A lane closes by hand or on its own once every task of its set is done or cancelled. The scheduler
 * side (one dev run per lane, serialized merges, conflicts pausing lanes) is task 475. An ordered lane (VM-863) keeps
 * its explicit task list in order: its dev runs take the first unfinished task of the list ({@link LaneService.orderOf},
 * the order walk itself is in `TaskService.next`).
 */
import {
  overlappingGlobs,
  pathInGlobs,
  type Config,
  type Lane,
  type LaneCreate,
  type LaneOrderPolicy,
  type LanePatch,
  type LaneStatus,
  type LaneView,
  type Project,
  type Task,
  type TaskLane,
  workCycle,
} from '@vibem/shared';
import type { MasterDatabase, Repositories } from '../db/index.js';
import type { LaneTask } from '../db/repositories/tasks.js';
import { HttpError } from '../errors.js';
import type { EventBus } from '../events/index.js';
import { sweepStaleMemory } from '../memory/stale.js';
import { checkRunProfile } from '../tasks/run-profile.js';

/**
 * Dev task scope of a stream (task 475): a lane's tasks (`only`) or, for the main stream, the tasks of every open lane
 * (`except`). An ordered lane (VM-863) adds its task order and policies.
 */
export interface LaneScope {
  only?: ReadonlySet<string>;
  except?: ReadonlySet<string>;
  ordered?: { ids: readonly string[]; policy: LaneOrderPolicy; wait_for_merge: boolean };
}

export interface LaneServiceOptions {
  db: Pick<MasterDatabase, 'transaction'> & {
    repos: Pick<Repositories, 'lanes' | 'tasks' | 'milestones' | 'memory'> &
      Partial<Pick<Repositories, 'runs' | 'accounts' | 'nodes'>>;
  };
  events?: EventBus;
  /** The project's effective config (`workflow.max_dev_runs`, VM-1723). */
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

type LaneSkipped = NonNullable<LaneView['skipped']>[number];

/** The view with the finished tasks a create/patch skipped (VM-810); absent when none were. */
const withSkipped = (view: LaneView, skipped: readonly LaneSkipped[]): LaneView =>
  skipped.length > 0 ? { ...view, skipped: [...skipped] } : view;
/** Runs that still hold their tasks (a merge task one of them holds is being worked on). */
const HOLDING = ['queued', 'starting', 'running', 'idle'] as const;
/** Statuses of a merge task that no run picks up by itself (VM-632): a paused lane waiting for it is stuck. */
const STUCK_STATUSES = new Set(['review', 'blocked', 'waiting', 'backlog']);

/** Filing order of tasks (ULIDs sort by creation time). */
const filed = (a: LaneTask, b: LaneTask) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id);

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

  /** A run profile to store (VM-1910): normalized, null when empty; 400 on an unknown account or a provider mismatch. */
  private checkRunProfile(input: LaneCreate['run_profile']): Lane['run_profile'] {
    const accounts = this.repos.accounts;
    return checkRunProfile(input, { getByName: (name) => accounts?.getByName(name) });
  }

  /**
   * The preferred node to store, by name; 400 on a node that does not exist (VM-2539). The stored one passes unchecked:
   * its node may have been renamed or removed since, and the lane can still be edited.
   */
  private checkNode(ref: string | null, stored: string | null = null): string | null {
    const nodes = this.repos.nodes;
    if (ref === null || ref === stored || !nodes) return ref;
    const node = nodes.getByName(ref) ?? nodes.get(ref);
    if (node) return node.name;
    const message = `no node named ${ref}`;
    throw new HttpError(400, 'validation_failed', `invalid node: ${message}`, [{ path: 'body.node', message }]);
  }

  private publish(type: string, lane: Lane, actor: string, summary: string, data: Record<string, unknown>): void {
    this.opts.events?.publish({ type, project_id: lane.project_id, actor, summary, data });
  }

  /**
   * The lane's current task set: its explicit tasks plus the tasks its filter matches, and the subtasks of both,
   * recursively (VM-505: a parent with open subtasks is a container, so its subtasks are the lane's real work — also
   * subtasks created after the lane opened).
   */
  tasksOf(lane: Pick<Lane, 'project_id' | 'task_ids' | 'filter'>, all?: readonly LaneTask[]): LaneTask[] {
    const tasks = all ?? this.repos.tasks.laneTasks(lane.project_id);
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
    const children = new Map<string, LaneTask[]>();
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

  /**
   * An ordered lane's task set in order (VM-863): the explicit list, each task followed by its subtasks (recursively,
   * in filing order — a container's subtasks are its work, so they take its place), then the tasks only the filter
   * matches (by priority, then filing order) with their subtasks.
   */
  orderOf(lane: Pick<Lane, 'project_id' | 'task_ids' | 'filter'>, all?: readonly LaneTask[]): LaneTask[] {
    const tasks = this.tasksOf(lane, all);
    const byId = new Map(tasks.map((t) => [t.id, t]));
    const children = new Map<string, LaneTask[]>();
    for (const t of [...tasks].sort((a, b) => filed(a, b))) {
      if (t.parent_id) children.set(t.parent_id, [...(children.get(t.parent_id) ?? []), t]);
    }
    const out: LaneTask[] = [];
    const seen = new Set<string>();
    const visit = (t: LaneTask | undefined) => {
      if (!t || seen.has(t.id)) return;
      seen.add(t.id);
      out.push(t);
      for (const c of children.get(t.id) ?? []) visit(c);
    };
    for (const id of lane.task_ids) visit(byId.get(id));
    const rest = tasks
      .filter((t) => !seen.has(t.id) && !(t.parent_id && byId.has(t.parent_id)))
      .sort((a, b) => a.priority - b.priority || filed(a, b));
    for (const t of rest) visit(t);
    // Subtasks of tasks outside the set (a parent not in the lane) come last.
    for (const t of tasks) visit(t);
    return out;
  }

  view(lane: Lane, all?: readonly LaneTask[]): LaneView {
    const tasks = lane.ordered ? this.orderOf(lane, all) : this.tasksOf(lane, all);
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
  stuckReason(lane: Pick<Lane, 'project_id' | 'paused'>, all?: readonly LaneTask[]): string | null {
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
    const all = this.repos.tasks.laneTasks(projectId);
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
    const lanes = this.repos.lanes.list(project.id, status ? { status } : {});
    if (lanes.length === 0) return [];
    const all = this.repos.tasks.laneTasks(project.id);
    const open = lanes.filter((l) => l.status === 'open');
    const closed = lanes.filter((l) => l.status === 'closed').reverse();
    return [...open, ...closed].map((l) => this.view(l, all));
  }

  /** Open lanes of a project (the scheduler's view). */
  openLanes(projectId: string): Lane[] {
    return this.repos.lanes.list(projectId, { status: 'open' });
  }

  /** The open lane whose task set holds the task (at most one — sets are disjoint). */
  laneOfTask(task: Pick<Task, 'id' | 'project_id'>): Lane | undefined {
    const lanes = this.openLanes(task.project_id);
    if (lanes.length === 0) return undefined;
    const all = this.repos.tasks.laneTasks(task.project_id);
    return lanes.find((l) => this.tasksOf(l, all).some((t) => t.id === task.id));
  }

  /**
   * Where a task stands in its open lane (VM-1046): the lane, whether it is ordered and the task's 1-based place in the
   * lane's order (null in an unordered lane) of all its tasks. Null when no open lane holds the task. Subtasks are in
   * their parent's lane ({@link tasksOf}), in an ordered lane right after it ({@link orderOf}).
   */
  placement(task: Pick<Task, 'id' | 'project_id'>, all?: readonly LaneTask[]): TaskLane | null {
    // The lanes first: without an open one the project's tasks need not be read (VM-2940).
    const lanes = this.openLanes(task.project_id);
    if (lanes.length === 0) return null;
    const tasks = all ?? this.repos.tasks.laneTasks(task.project_id);
    for (const lane of lanes) {
      const set = lane.ordered ? this.orderOf(lane, tasks) : this.tasksOf(lane, tasks);
      const i = set.findIndex((t) => t.id === task.id);
      if (i < 0) continue;
      return {
        id: lane.id,
        key: lane.key,
        name: lane.name,
        ordered: lane.ordered,
        position: lane.ordered ? i + 1 : null,
        total: set.length,
      };
    }
    return null;
  }

  /** The task ids of an open or closed lane by key or ULID (`vibem task ls --lane`, VM-1046). */
  taskIdsOf(project: Project, ref: string): Set<string> {
    return new Set(this.tasksOf(this.load(project, ref)).map((t) => t.id));
  }

  /**
   * Dev task scope (task 475): a lane run picks only from its open lane's tasks; a main-stream run (or one whose lane
   * closed meanwhile) skips the tasks of every open lane. Undefined when the project has no open lanes.
   */
  scope(projectId: string, lane: string | null): LaneScope | undefined {
    const open = this.openLanes(projectId);
    if (open.length === 0) return undefined;
    const all = this.repos.tasks.laneTasks(projectId);
    const own = lane ? open.find((l) => l.id === lane) : undefined;
    if (own) {
      const only = new Set(this.tasksOf(own, all).map((t) => t.id));
      if (!own.ordered) return { only };
      return {
        only,
        ordered: {
          ids: this.orderOf(own, all).map((t) => t.id),
          policy: own.order_policy,
          wait_for_merge: own.wait_for_merge,
        },
      };
    }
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
    return workCycle(this.opts.config(project)).devRuns;
  }

  /**
   * Task refs → ids. A finished task new to the lane is skipped and reported in `skipped` (VM-810: controllers name
   * lists that include done work); finished tasks the lane already holds stay (`keep`, VM-505).
   */
  private resolveTasks(
    project: Project,
    refs: readonly string[],
    keep: readonly string[] = [],
    skipped: LaneSkipped[] = [],
  ): string[] {
    const out: string[] = [];
    for (const ref of refs) {
      const t = this.repos.tasks.getByKey(ref.toUpperCase()) ?? this.repos.tasks.get(ref);
      if (!t || t.project_id !== project.id) throw HttpError.badRequest(`task ${ref} is not a task of this project`);
      if (FINISHED.has(t.status) && !keep.includes(t.id)) {
        if (!skipped.some((x) => x.task === t.key)) skipped.push({ task: t.key, status: t.status });
        continue;
      }
      if (!out.includes(t.id)) out.push(t.id);
    }
    return out;
  }

  /** A task ref (key or ULID) of the project → its id, whatever its status. */
  private taskId(project: Pick<Project, 'id'>, ref: string): string {
    const t = this.repos.tasks.getByKey(ref.toUpperCase()) ?? this.repos.tasks.get(ref);
    if (!t || t.project_id !== project.id) throw HttpError.badRequest(`task ${ref} is not a task of this project`);
    return t.id;
  }

  /**
   * The explicit task list after a patch (VM-863), applied in this order: `tasks` replaces it, `add_tasks` inserts
   * (tasks already in the list move to the new place), `remove_tasks` drops, `move` moves one task before/after
   * another. Positions name tasks of the list.
   */
  private editList(project: Project, lane: Lane, patch: LanePatch, skipped: LaneSkipped[]): string[] {
    let list =
      patch.tasks !== undefined ? this.resolveTasks(project, patch.tasks, lane.task_ids, skipped) : [...lane.task_ids];
    const keyOf = (id: string) => this.repos.tasks.get(id)?.key ?? id;
    const at = (pos: { before?: string | undefined; after?: string | undefined }, moving: readonly string[]) => {
      const ref = pos.before ?? pos.after;
      if (ref === undefined) return list.length;
      const id = this.taskId(project, ref);
      if (moving.includes(id)) throw HttpError.badRequest(`task ${keyOf(id)} cannot be placed next to itself`);
      const i = list.indexOf(id);
      if (i < 0) throw HttpError.badRequest(`task ${keyOf(id)} is not in the list of lane ${lane.key}`);
      return pos.before !== undefined ? i : i + 1;
    };
    if (patch.add_tasks) {
      const ids = this.resolveTasks(project, patch.add_tasks.tasks, list, skipped);
      list = list.filter((id) => !ids.includes(id));
      list.splice(at(patch.add_tasks, ids), 0, ...ids);
    }
    if (patch.remove_tasks) {
      for (const ref of patch.remove_tasks) {
        const id = this.taskId(project, ref);
        if (!list.includes(id)) {
          throw HttpError.badRequest(
            `task ${keyOf(id)} is not in the list of lane ${lane.key}${lane.filter ? ' (a filter match leaves with the filter)' : ''}`,
          );
        }
        list = list.filter((x) => x !== id);
      }
    }
    if (patch.move) {
      const id = this.taskId(project, patch.move.task);
      if (!list.includes(id)) throw HttpError.badRequest(`task ${keyOf(id)} is not in the list of lane ${lane.key}`);
      list = list.filter((x) => x !== id);
      list.splice(at(patch.move, [id]), 0, id);
    }
    return list;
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
   * in another lane, no unfinished dependency across lanes, owned paths disjoint from the other lanes'. The open-task
   * rule applies to a new task set only (`self` given and `setChanged` false: a rename of an idle lane, VM-2079).
   */
  private checkIndependent(
    candidate: Pick<Lane, 'project_id' | 'task_ids' | 'filter' | 'owned_paths'>,
    self?: Lane,
    setChanged = true,
  ) {
    const all = this.repos.tasks.laneTasks(candidate.project_id);
    const byId = new Map(all.map((t) => [t.id, t]));
    const mine = this.tasksOf(candidate, all);
    if (setChanged && !mine.some((t) => !FINISHED.has(t.status))) {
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
        'parallel lanes are off for this project (workflow.max_dev_runs = 1); only the owner can raise it',
        { dev_runs: max },
      );
    }
    return this.atomic(() => {
      const open = this.openLanes(project.id).length;
      if (open >= max) {
        throw conflict('lane_limit', `${open} of ${max} parallel lanes are open (owner-set limit)`, { dev_runs: max });
      }
      const skipped: LaneSkipped[] = [];
      const candidate = {
        project_id: project.id,
        task_ids: this.resolveTasks(project, input.tasks ?? [], [], skipped),
        filter: this.resolveFilter(project, input.filter),
        owned_paths: [...new Set(input.owned_paths.map((p) => p.trim()))],
      };
      this.checkIndependent(candidate);
      const run_profile = this.checkRunProfile(input.run_profile);
      const lane = this.repos.lanes.create({
        ...candidate,
        name: input.name,
        model: input.model ?? null,
        node: this.checkNode(input.node ?? null),
        run_profile,
        ordered: input.ordered ?? false,
        order_policy: input.order_policy ?? 'stop',
        wait_for_merge: input.wait_for_merge ?? false,
        justification: input.justification.trim(),
        created_by: who.actor,
      });
      // The justification is history (the lane and its event), not a memory decision (VM-1595).
      const stored = lane;
      this.publish('lane.opened', stored, who.actor, `lane ${stored.key} opened: ${stored.name}`, {
        lane: stored,
        justification: stored.justification,
      });
      return withSkipped(this.view(stored), skipped);
    });
  }

  update(lane: Lane, patch: LanePatch, who: LaneActor): LaneView {
    if (lane.status !== 'open') throw conflict('lane_closed', `lane ${lane.key} is closed`);
    const project = { id: lane.project_id } as Project;
    return this.atomic(() => {
      const listChanged =
        patch.tasks !== undefined ||
        patch.add_tasks !== undefined ||
        patch.remove_tasks !== undefined ||
        patch.move !== undefined;
      const skipped: LaneSkipped[] = [];
      const next = {
        project_id: lane.project_id,
        task_ids: listChanged ? this.editList(project, lane, patch, skipped) : lane.task_ids,
        filter: patch.filter !== undefined ? this.resolveFilter(project, patch.filter) : lane.filter,
        owned_paths:
          patch.owned_paths !== undefined ? [...new Set(patch.owned_paths.map((p) => p.trim()))] : lane.owned_paths,
      };
      // Name, model, node, paths or the run profile alone keep the task set: an idle lane can still be edited (VM-2079).
      const setChanged =
        next.task_ids.join() !== lane.task_ids.join() || JSON.stringify(next.filter) !== JSON.stringify(lane.filter);
      this.checkIndependent(next, lane, setChanged);
      const values = {
        ...(patch.name !== undefined ? { name: patch.name } : {}),
        ...(patch.justification !== undefined && patch.justification.trim() !== lane.justification
          ? { justification: patch.justification.trim() }
          : {}),
        ...(listChanged && next.task_ids.join() !== lane.task_ids.join() ? { task_ids: next.task_ids } : {}),
        ...(patch.filter !== undefined ? { filter: next.filter } : {}),
        ...(patch.owned_paths !== undefined ? { owned_paths: next.owned_paths } : {}),
        ...(patch.model !== undefined ? { model: patch.model } : {}),
        ...(patch.node !== undefined ? { node: this.checkNode(patch.node, lane.node) } : {}),
        ...(patch.run_profile !== undefined ? { run_profile: this.checkRunProfile(patch.run_profile) } : {}),
        ...(patch.ordered !== undefined && patch.ordered !== lane.ordered ? { ordered: patch.ordered } : {}),
        ...(patch.order_policy !== undefined && patch.order_policy !== lane.order_policy
          ? { order_policy: patch.order_policy }
          : {}),
        ...(patch.wait_for_merge !== undefined && patch.wait_for_merge !== lane.wait_for_merge
          ? { wait_for_merge: patch.wait_for_merge }
          : {}),
      };
      const fields = Object.keys(values);
      const updated = this.repos.lanes.update(lane.id, values)!;
      if (fields.length > 0) {
        this.publish('lane.updated', updated, who.actor, `lane ${updated.key} updated (${fields.join(', ')})`, {
          id: updated.id,
          key: updated.key,
          fields,
          justification: updated.justification,
        });
      }
      return withSkipped(this.view(updated), skipped);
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
      // Decisions about the lane go stale with it (VM-1595).
      sweepStaleMemory(
        { repos: this.repos, now: () => this.now(), ...(this.opts.events ? { events: this.opts.events } : {}) },
        closed.project_id,
        actor,
      );
      return this.view(closed);
    });
  }

  /**
   * A merge conflict (task 475): the run's own lane and every open lane owning a conflicting file pause until the
   * branch of the run that resolves the merge task lands in the merge branch ({@link resumeMerged}, VM-480) or the
   * merge task is done or cancelled — the scheduler starts no run in a paused lane. A lane already paused on another
   * conflict waits for both (VM-2042): only a merge run's own re-conflict replaces the merge tasks it worked on.
   */
  pauseForConflict(
    run: { project_id: string; lane_id: string | null; task_ids?: readonly string[] },
    taskKey: string,
    files: readonly string[],
  ): Lane[] {
    const task = this.repos.tasks.getByKey(taskKey);
    const involved = this.openLanes(run.project_id).filter(
      (l) => l.id === run.lane_id || files.some((f) => pathInGlobs(f, l.owned_paths)),
    );
    const paused: Lane[] = [];
    for (const lane of involved) {
      const before = pendingMerges(lane);
      // The run's own merge tasks are re-pointed to the new conflict; the lane's other conflicts stay.
      const kept = before.filter((id) => !run.task_ids?.includes(id));
      const pending = task && !kept.includes(task.id) ? [...kept, task.id] : kept;
      if (lane.paused && pending.length === before.length && pending.every((id, n) => id === before[n])) continue;
      const reason = mergeReason(this.repos, pending, taskKey);
      const updated = this.atomic(() => {
        const u = this.repos.lanes.update(lane.id, {
          paused: pauseOf(pending, reason, new Date(this.now()).toISOString()),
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
   * while the merge task still waits in review for its test run — a lane that waits for another conflict's merge task
   * too stays paused on that one (VM-2042). A merge task the run claimed but left open (blocked for the owner, released
   * at its end) did not land: its lanes stay paused (VM-2365). Returns the resumed lanes.
   */
  resumeMerged(run: { project_id: string; task_ids: readonly string[] }, bases: readonly string[]): Lane[] {
    const resumed: Lane[] = [];
    for (const lane of this.openLanes(run.project_id)) {
      const pending = pendingMerges(lane);
      const landed = pending.filter((id) => run.task_ids.includes(id) && !this.mergeOpen(id));
      if (landed.length === 0) continue;
      const keys = landed.map((id) => this.repos.tasks.get(id)?.key ?? 'merge task').join(', ');
      const u = this.settle(lane, pending, landed, `${keys} merged into ${bases.join(', ')}`, 'system');
      if (!u.paused) resumed.push(u);
    }
    return resumed;
  }

  /**
   * Whether a merge task's conflict still needs work (VM-2365). Handed over = resolved: in review or later, or waiting
   * for the owner's check; waiting on another task (a request) is still open.
   */
  private mergeOpen(id: string): boolean {
    const task = this.repos.tasks.get(id);
    if (!task) return false;
    if (task.status === 'waiting') return !!task.waiting_on && !!this.repos.tasks.get(task.waiting_on);
    return !['review', 'verified', 'done', 'cancelled'].includes(task.status);
  }

  /**
   * A lane's merge tasks `done` no longer hold it: it resumes when none is left (`lane.resumed`), else it stays paused
   * on the rest. Returns the lane.
   */
  private settle(lane: Lane, pending: readonly string[], done: readonly string[], why: string, actor: string): Lane {
    const rest = pending.filter((id) => !done.includes(id));
    return this.atomic(() => {
      if (rest.length > 0) {
        const at = lane.paused?.at ?? new Date(this.now()).toISOString();
        return this.repos.lanes.update(lane.id, { paused: pauseOf(rest, mergeReason(this.repos, rest), at) })!;
      }
      const u = this.repos.lanes.update(lane.id, { paused: null })!;
      this.publish('lane.resumed', u, actor, `lane ${u.key} resumed: ${why}`, {
        id: u.id,
        key: u.key,
        reason: why,
        task_id: done[0] ?? null,
      });
      return u;
    });
  }

  /**
   * After task changes: resumes lanes whose merge task is finished (or gone) and closes the open lanes whose task set
   * is finished.
   */
  refresh(projectId: string, actor: string): void {
    const lanes = this.openLanes(projectId);
    if (lanes.length === 0) return;
    const all = this.repos.tasks.laneTasks(projectId);
    for (const lane of lanes) {
      const pending = pendingMerges(lane);
      const finished = pending.filter((id) => {
        const merge = all.find((t) => t.id === id);
        return !merge || FINISHED.has(merge.status);
      });
      if (finished.length > 0) {
        const keys = finished.map((id) => all.find((t) => t.id === id)?.key ?? 'merge task').join(', ');
        this.settle(lane, pending, finished, `${keys} finished`, actor);
      }
      const tasks = this.tasksOf(lane, all);
      if (tasks.length > 0 && tasks.every((t) => FINISHED.has(t.status))) this.close(lane, undefined, actor, true);
    }
  }
}

/** The merge tasks a paused lane waits for (VM-2042): `paused.task_ids`, else its `task_id`. */
function pendingMerges(lane: Pick<Lane, 'paused'>): string[] {
  const p = lane.paused;
  if (!p) return [];
  return p.task_ids?.length ? [...p.task_ids] : p.task_id ? [p.task_id] : [];
}

function pauseOf(pending: readonly string[], reason: string, at: string): NonNullable<Lane['paused']> {
  return {
    reason,
    task_id: pending[0] ?? null,
    ...(pending.length > 1 ? { task_ids: [...pending] } : {}),
    at,
  };
}

/** `merge conflict: VM-1` / `merge conflicts: VM-1, VM-4`; `fallback` names a conflict whose task is unknown. */
function mergeReason(repos: Pick<Repositories, 'tasks'>, pending: readonly string[], fallback = 'merge task'): string {
  const keys = pending.map((id) => repos.tasks.get(id)?.key ?? id);
  if (keys.length === 0) return `merge conflict: ${fallback}`;
  return `merge conflict${keys.length > 1 ? 's' : ''}: ${keys.join(', ')}`;
}
