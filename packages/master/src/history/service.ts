/**
 * Entity history, revert and undo (SPEC §17.18). Versions are recorded by the repositories; this service reads
 * them and applies old snapshots as new versions (never destructive) through one transaction with their events.
 */
import { createHash } from 'node:crypto';
import type {
  HistoryDiff,
  HistoryEntity,
  HistoryEntry,
  HistoryActors,
  HistoryUndo,
  HistoryUndoResult,
  JsonObject,
  Task,
  TaskRevertPreview,
} from '@vibem/shared';
import { projectRestriction } from '../auth/authorize.js';
import { routeCapability } from '../auth/permission-routes.js';
import { AskRequired, permissionDenied, type PermissionService } from '../auth/permissions.js';
import type { Grant } from '../auth/tokens.js';
import type { MasterDatabase, Repositories } from '../db/index.js';
import type { ConfigService, ConfigWriter } from '../config/service.js';
import { checkVersion, HttpError } from '../errors.js';
import type { EventBus } from '../events/index.js';
import type { MilestoneService } from '../milestones/index.js';
import { assertMayWritePipeline, pipelineCaller } from '../pipelines/service.js';
import type { SkillRestore, SkillService } from '../skills/service.js';
import {
  mayRestoreMark,
  type PlannedLinks,
  type TaskActor,
  type TaskRestore,
  type TaskService,
} from '../tasks/index.js';

type TaskAction = Parameters<TaskService['act']>[1];

/**
 * The state actions that move a task back to a reverted status, when there are legal ones for the owner/controller.
 * Statuses only a run reaches (in_progress, review, verified) are never restored: the current status stays. A task
 * that left the backlog goes back in two steps when it has to pass `ready` (VM-2826).
 */
function taskStatusActions(from: string, to: unknown): TaskAction[] {
  if (from === to) return [];
  switch (to) {
    case 'backlog':
      return from === 'ready' ? ['unready'] : from === 'cancelled' ? ['reopen', 'unready'] : [];
    case 'ready':
      return ['reopen'];
    case 'blocked':
      return ['block'];
    case 'cancelled':
      return ['cancel'];
    case 'done':
      return ['done'];
    default:
      return [];
  }
}

type Repos = Pick<Repositories, 'history' | 'tasks' | 'projects' | 'milestones' | 'config' | 'skills' | 'pipelines'>;

export interface HistoryServiceOptions {
  db: Pick<MasterDatabase, 'transaction'> & { repos: Repos };
  tasks: TaskService;
  milestones: Pick<MilestoneService, 'restore'>;
  events?: EventBus;
  config: ConfigService;
  skills: Pick<SkillService, 'restore' | 'assertRestorable'>;
  writer: (grant: Grant | null, projectId: string | null) => ConfigWriter;
  /** `permissions.<role>` (VM-898): a restored entity needs what its own edit route needs. */
  permissions?: PermissionService;
}

/** The route whose capability a revert of the entity needs, and the one an undone creation needs. */
const EDIT_ROUTE: Record<HistoryEntity, string> = {
  task: 'updateTask',
  project: 'updateProject',
  milestone: 'updateMilestone',
  config: 'patchConfig',
  skill: 'patchSkill',
  pipeline: 'patchPipeline',
};
const DELETE_ROUTE = { task: 'deleteTask', milestone: 'deleteMilestone' } as const;
/** Task fields with a capability of their own (`PATCH /tasks/:id` asks for it too). */
const TASK_FIELD_CAPABILITY = {
  priority: 'tasks.priority',
  depends_on: 'tasks.depends_on',
  allow_tasks: 'tasks.allow_tasks',
} as const;
const REVERT_CAPABILITY = 'tasks.history_revert';

/** The 409 of a config write that grants dangerous permissions without `confirm_danger` (VM-900). */
const isDangerousGrant = (err: unknown): err is HttpError =>
  err instanceof HttpError && (err.details as { reason?: string } | undefined)?.reason === 'dangerous_grant';

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/**
 * Fields a revert restores per entity (identity, keys, creation data and bookkeeping are kept). A task's status and
 * its state bookkeeping (attempts, started/done timestamps, waiting_on) are not written directly: the status moves
 * through the state actions with their side effects (inbox items), see `taskStatusActions` (bug 189).
 */
export const RESTORED: Record<HistoryEntity, readonly string[]> = {
  task: [
    'title',
    'description',
    // Belongs to the text; how it is restored: `TaskService.restore`.
    'untrusted',
    'acceptance',
    'type',
    'priority',
    'size',
    'milestone_id',
    'parent_id',
    'for_task_id',
    'allow_tasks',
    'depends_on',
    'labels',
    'paths',
    'mode',
    'requirements',
    'model_override',
    'run_profile',
    'owner_review',
    'verification',
    'test_verification',
    'max_attempts',
    'handoff',
    'assumptions',
  ],
  // A project's status moves only through its own actions (pause, resume, archive, trash and restore), each with its
  // own rules: never restored.
  project: ['name', 'description', 'priority', 'config_overrides', 'definition_of_done'],
  // A milestone's status is derived from its tasks and acceptance check (task 21): never restored.
  milestone: ['title', 'acceptance', 'order'],
  config: ['data'],
  // With its name: the file and the settings that list the skill follow it (VM-2292, `SkillService.restore`).
  skill: ['name', 'description', 'content', 'files'],
  // Never the name: a rename moves the project's automations and schedules along (VM-103), a revert would not.
  // Never the name nor approval/runs_may_run: those move only through PATCH and its owner-only rules
  // (§17.45.6), so a revert cannot switch an approval off.
  pipeline: ['description', 'enabled', 'triggers', 'rules', 'vars', 'secrets', 'builds', 'steps', 'rollback_steps'],
};
const BOOKKEEPING = new Set(['version', 'updated_at']);
/** What the system writes next to a task's status; an undo preview does not name them as left as they are (VM-2826). */
const TASK_STATE_FIELDS = new Set([
  'started_at',
  'done_at',
  'waiting_on',
  'cycle_seq',
  'merged',
  'pre_gate',
  'owner_check',
  'run_wait',
  'trust_approved_by',
]);

/** What an undo does with one entity: the reported item, and the creation to remove or the version to restore. */
interface Undone {
  item: HistoryUndoResult['items'][number];
  remove?: 'task' | 'milestone';
  previous?: { version: number; data: JsonObject };
}

interface Resolved {
  id: string;
  project_id: string | null;
}

export class HistoryService {
  constructor(private readonly opts: HistoryServiceOptions) {}

  private get repos(): Repos {
    return this.opts.db.repos;
  }

  private atomic<T>(fn: () => T): T {
    return this.opts.events
      ? this.opts.events.atomic(() => this.opts.db.transaction(fn))
      : this.opts.db.transaction(fn);
  }

  /** Entity id + project for a route reference (live entities by key/slug, deleted ones by ULID). */
  private resolve(entity: HistoryEntity, ref: string, grant: Grant | null): Resolved {
    let found: Resolved | undefined;
    switch (entity) {
      case 'task': {
        const t = this.repos.tasks.resolve(ref);
        found = t ? { id: t.id, project_id: t.project_id } : undefined;
        break;
      }
      case 'project': {
        const p = this.repos.projects.resolve(ref);
        found = p ? { id: p.id, project_id: p.id } : undefined;
        break;
      }
      case 'milestone': {
        const m = this.repos.milestones.get(ref);
        found = m ? { id: m.id, project_id: m.project_id } : undefined;
        break;
      }
      case 'config':
        if (ref !== 'global') throw HttpError.notFound('config history id is "global"');
        found = { id: 'global', project_id: null };
        break;
      case 'skill': {
        const s = this.repos.skills.get(ref);
        found = s ? { id: s.id, project_id: s.project_id } : undefined;
        break;
      }
      case 'pipeline': {
        const p = this.repos.pipelines.get(ref);
        found = p ? { id: p.id, project_id: p.project_id } : undefined;
        break;
      }
    }
    if (!found) {
      const last = this.repos.history.list(entity, ref, 1)[0];
      if (last) found = { id: last.entity_id, project_id: last.project_id };
    }
    const own = grant ? projectRestriction(grant) : null;
    if (!found || (own !== null && found.project_id !== own)) throw HttpError.notFound(`${entity} not found`);
    return found;
  }

  /** All versions, newest first (the API pages them). */
  list(entity: HistoryEntity, ref: string, grant: Grant | null, limit = 1_000_000): HistoryEntry[] {
    const { id } = this.resolve(entity, ref, grant);
    return this.repos.history.list(entity, id, limit) as HistoryEntry[];
  }

  diff(entity: HistoryEntity, ref: string, from: number, to: number, grant: Grant | null): HistoryDiff {
    const { id } = this.resolve(entity, ref, grant);
    const a = this.version(entity, id, from);
    const b = this.version(entity, id, to);
    const fields = [...new Set([...Object.keys(a.data), ...Object.keys(b.data)])].filter((f) => !BOOKKEEPING.has(f));
    const changes = fields
      .filter((f) => JSON.stringify(a.data[f]) !== JSON.stringify(b.data[f]))
      .map((field) => ({ field, from: a.data[field] ?? null, to: b.data[field] ?? null }));
    return { from, to, changes };
  }

  /** Everyone who changed something in [since, until]: the actors `undo` has something for (VM-2645). */
  actors(since: string, until: string | undefined, grant: Grant | null): HistoryActors {
    const own = grant ? projectRestriction(grant) : null;
    return { items: this.repos.history.actors(since, until, own) };
  }

  private version(entity: HistoryEntity, id: string, version: number) {
    const rec = this.repos.history.get(entity, id, version);
    if (!rec || rec.op === 'delete') throw HttpError.notFound(`version ${version} not found`);
    return rec;
  }

  /** Applies `version` as a new version; `ifMatch` (SPEC §17.1) is checked against the current entity. */
  revert(
    entity: HistoryEntity,
    ref: string,
    version: number,
    grant: Grant | null,
    who: TaskActor,
    ifMatch?: number[],
    confirmDanger = false,
  ): HistoryEntry {
    const found = this.resolve(entity, ref, grant);
    const { id } = found;
    const target = this.version(entity, id, version);
    return this.atomic(() => {
      const current = this.current(entity, id);
      if (current) checkVersion(current, ifMatch);
      this.assertAllowed(entity, id, found.project_id, target.data, grant, who);
      this.apply(entity, id, target.data, who, `reverted to version ${version}`, grant, confirmDanger);
      return this.repos.history.list(entity, id, 1)[0] as HistoryEntry;
    });
  }

  /**
   * Undoes the caller's own last write on a task (task VM-886, `tasks.revert_own`, `vibem task revert`): restores the
   * version before it as a new version. Refused (409) when the caller has no write on the task, when someone else
   * wrote since (their versions are not the caller's to undo: the project controller reverts those), and when the
   * caller's last write created the task. A second revert undoes the first.
   */
  revertOwn(ref: string, grant: Grant | null, who: TaskActor, ifMatch?: number[]): HistoryEntry {
    const { id } = this.resolve('task', ref, grant);
    return this.atomic(() => {
      const { task, previous } = this.ownLast(id, who);
      checkVersion(task, ifMatch);
      this.apply(
        'task',
        id,
        previous.data,
        who,
        `reverted to version ${previous.version} (own last write undone)`,
        grant,
      );
      return this.repos.history.list('task', id, 1)[0] as HistoryEntry;
    });
  }

  /**
   * What `revertOwn` would do now (VM-2826), refused like it: the fields it puts back, from their present value to the
   * earlier one, and the ones the last write changed that stay as they are (a status only a run reaches).
   */
  revertOwnPreview(ref: string, grant: Grant | null, who: TaskActor): TaskRevertPreview {
    const { id } = this.resolve('task', ref, grant);
    const { task, own, previous } = this.ownLast(id, who);
    const now = task as unknown as Record<string, unknown>;
    const changes: TaskRevertPreview['changes'] = [];
    const kept: string[] = [];
    for (const field of Object.keys(previous.data)) {
      if (BOOKKEEPING.has(field) || same(now[field], previous.data[field])) continue;
      const back =
        field === 'status'
          ? this.statusActions(task, previous.data.status, who).length > 0
          : RESTORED.task.includes(field) && (field !== 'untrusted' || mayRestoreMark(previous.data[field], who));
      if (back) changes.push({ field, from: now[field] ?? null, to: previous.data[field] ?? null });
      else if (!TASK_STATE_FIELDS.has(field)) kept.push(field);
    }
    // The link of a duplicate goes and comes with its cancelled status.
    if (kept.includes('duplicate_of') && changes.some((c) => c.field === 'status')) {
      kept.splice(kept.indexOf('duplicate_of'), 1);
      changes.push({ field: 'duplicate_of', from: task.duplicate_of ?? null, to: previous.data.duplicate_of ?? null });
    }
    return { version: task.version, restores: previous.version, at: own.at, changes, kept };
  }

  /** The caller's last write on a task and the version before it, or the 409 of `revertOwn`. */
  private ownLast(id: string, who: TaskActor) {
    const task = this.repos.tasks.get(id);
    if (!task) throw new HttpError(409, 'conflict', 'the task was deleted; it cannot be reverted');
    const versions = this.repos.history.list('task', id, 1000);
    const me = who.actor.toUpperCase();
    const index = versions.findIndex((v) => v.actor.toUpperCase() === me);
    if (index < 0) {
      throw new HttpError(409, 'conflict', `${task.key} has no write of ${who.actor} to revert`, { reason: 'none' });
    }
    if (index > 0) {
      const newer = versions[0]!;
      throw new HttpError(
        409,
        'conflict',
        `${task.key} was changed by ${newer.actor} after your last write (version ${newer.version}); a run reverts ` +
          `only its own last write — write a note (vibem task note ${task.key}) or ask the project controller`,
        { reason: 'changed_since', version: newer.version, actor: newer.actor },
      );
    }
    const own = versions[0]!;
    const previous = own.op === 'create' ? undefined : this.repos.history.get('task', id, own.version - 1);
    if (!previous || previous.op === 'delete') {
      throw new HttpError(409, 'conflict', `your last write created ${task.key}; there is no earlier version`, {
        reason: 'created',
      });
    }
    return { task, own, previous };
  }

  /** The status actions that take `task` to `to`, empty when the caller may not take one of them. */
  private statusActions(task: Task, to: unknown, who: TaskActor): TaskAction[] {
    const actions = taskStatusActions(task.status, to);
    let at = task;
    for (const action of actions) {
      if (!this.opts.tasks.canAct(at, action, who)) return [];
      at = { ...at, status: action === 'reopen' ? 'ready' : at.status };
    }
    return actions;
  }

  private current(entity: HistoryEntity, id: string): { version: number } | undefined {
    switch (entity) {
      case 'task':
        return this.repos.tasks.get(id);
      case 'project':
        return this.repos.projects.get(id);
      case 'milestone':
        return this.repos.milestones.get(id);
      case 'config':
        return this.repos.config.get();
      case 'skill':
        return this.repos.skills.get(id);
      case 'pipeline':
        return this.repos.pipelines.get(id);
    }
  }

  /**
   * The rules of the entity's own route, which a revert or an undo must not pass: nothing changes in a trashed project
   * (409), an explicit deny of the capability is a 403 (`ask`: the owner's card), and pipelines keep their write rule.
   * `data` is the version to restore, null when an undone creation deletes the entity.
   */
  private assertAllowed(
    entity: HistoryEntity,
    id: string,
    projectId: string | null,
    data: JsonObject | null,
    grant: Grant | null,
    who: TaskActor,
  ): void {
    if (projectId !== null && this.repos.projects.get(projectId)?.status === 'deleted') {
      throw HttpError.conflict('the project is in the trash; restore it first', { reason: 'project_deleted' });
    }
    if (entity === 'pipeline') assertMayWritePipeline(pipelineCaller(grant, who.actor), projectId);
    const permissions = this.opts.permissions;
    if (!permissions || !grant) return;
    const route = data === null ? DELETE_ROUTE[entity as keyof typeof DELETE_ROUTE] : EDIT_ROUTE[entity];
    const needed = [REVERT_CAPABILITY, routeCapability(route)];
    if (entity === 'task' && data !== null) {
      const task = this.repos.tasks.get(id);
      for (const [field, capability] of Object.entries(TASK_FIELD_CAPABILITY)) {
        if (task && field in data && !same(task[field as 'priority'], data[field])) needed.push(capability);
      }
    }
    const subject = permissions.subjectOf(grant);
    for (const capability of needed) if (capability) permissions.overrideFor(subject, capability, projectId);
  }

  /** Whether restoring `data` would change nothing (a task's status may still move through its actions). */
  private nothingToRestore(entity: HistoryEntity, id: string, data: JsonObject): boolean {
    const current = this.current(entity, id) as Record<string, unknown> | undefined;
    if (!current || entity === 'task') return false;
    return RESTORED[entity].every((f) => !(f in data) || same(current[f], data[f]));
  }

  /** The checks of `PATCH /config` on a config layer an undo restores (VM-2859): throws what applying it would. */
  private assertConfigRestorable(
    entity: HistoryEntity,
    id: string,
    data: JsonObject,
    grant: Grant | null,
    who: TaskActor,
    confirmDanger = false,
  ): void {
    const field = entity === 'config' ? 'data' : 'config_overrides';
    if ((entity !== 'config' && entity !== 'project') || !(field in data)) return;
    const project = entity === 'project' ? this.repos.projects.get(id) : undefined;
    if (entity === 'project' && !project) return;
    this.opts.config.restoreLayer(
      (data[field] ?? {}) as JsonObject,
      who.actor,
      this.opts.writer(grant, project?.id ?? null),
      confirmDanger,
      'undo check',
      project,
      undefined,
      true,
    );
  }

  /** Writes a snapshot's restorable fields as a new version and announces it. */
  private apply(
    entity: HistoryEntity,
    id: string,
    data: JsonObject,
    who: TaskActor,
    why: string,
    grant: Grant | null,
    confirmDanger = false,
    planned?: PlannedLinks,
  ): void {
    const pick = (fields: readonly string[]) =>
      Object.fromEntries(fields.filter((f) => f in data).map((f) => [f, data[f]]));
    const values = pick(RESTORED[entity]);
    const events = this.opts.events;
    switch (entity) {
      case 'task': {
        const task = this.repos.tasks.get(id);
        if (!task) throw new HttpError(409, 'conflict', 'the task was deleted; it cannot be reverted');
        let updated = this.opts.tasks.restore(task, values as TaskRestore, who, why, planned);
        for (const action of this.statusActions(updated, data.status, who)) {
          const note = `${why} (status ${String(data.status)})`;
          // A cancel that comes back brings its link to the task it doubles, while that one still counts (VM-2826).
          const original =
            action === 'cancel' && typeof data.duplicate_of === 'string'
              ? this.repos.tasks.get(data.duplicate_of)
              : undefined;
          const link = original && original.status !== 'cancelled' ? { duplicateOf: original.id } : {};
          // On the way to the backlog `ready` is only passed: that approves nothing.
          const passing = action === 'reopen' && data.status === 'backlog' ? { passing: true } : {};
          updated = this.opts.tasks.act(updated, action, who, note, {
            ...link,
            ...passing,
            ...(planned ? { planned } : {}),
          });
        }
        return;
      }
      case 'project': {
        const project = this.repos.projects.get(id);
        if (!project) throw new HttpError(409, 'conflict', 'the project was deleted; it cannot be reverted');
        if ('config_overrides' in values) {
          this.opts.config.restoreLayer(
            (values.config_overrides ?? {}) as JsonObject,
            who.actor,
            this.opts.writer(grant, id),
            confirmDanger,
            why,
            project,
            values,
          );
        } else this.repos.projects.update(id, values);
        const ev = events?.publish({
          type: 'project.updated',
          project_id: id,
          actor: who.actor,
          summary: `project ${project.name} ${why}`,
          data: { fields: Object.keys(values), reverted: true },
        });
        if (ev) this.repos.history.linkEvent('project', id, ev.seq);
        return;
      }
      case 'milestone': {
        const m = this.repos.milestones.get(id);
        if (!m) throw new HttpError(409, 'conflict', 'the milestone was deleted; it cannot be reverted');
        this.opts.milestones.restore(m, values, who.actor, why, (seq) =>
          this.repos.history.linkEvent('milestone', id, seq),
        );
        return;
      }
      case 'config': {
        this.opts.config.restoreLayer(
          (values.data ?? {}) as JsonObject,
          who.actor,
          this.opts.writer(grant, null),
          confirmDanger,
          why,
        );
        return;
      }
      case 'skill': {
        const seq = this.opts.skills.restore(id, values as Partial<SkillRestore>, who.actor, why);
        if (seq !== undefined) this.repos.history.linkEvent('skill', id, seq);
        return;
      }
      case 'pipeline': {
        const pipeline = this.repos.pipelines.get(id);
        if (!pipeline) throw new HttpError(409, 'conflict', 'the pipeline was deleted; it cannot be reverted');
        this.repos.pipelines.update(id, values);
        const ev = events?.publish({
          type: 'pipeline.updated',
          ...(pipeline.project_id ? { project_id: pipeline.project_id } : {}),
          actor: who.actor,
          summary: `pipeline ${pipeline.name} ${why}`,
          data: { id, name: pipeline.name, reverted: true },
        });
        if (ev) this.repos.history.linkEvent('pipeline', id, ev.seq);
        return;
      }
    }
  }

  /**
   * Undo everything `actor` changed in [since, until] (SPEC §17.18): per entity, back to the version before the
   * actor's first change in the range; entities the actor created are deleted (tasks, milestones). Entities changed
   * by someone else afterwards, or deleted since, are skipped, and so is what the caller may not change through the
   * entity's own route (config: also the per-key rules of `PATCH /config`, VM-2859).
   * `dry_run` (default) only returns the plan. Applied with the `plan` of a preview (VM-2543), records written after
   * the preview are left out, and nothing is undone (409) when an item would no longer do what the preview showed.
   */
  undo(input: HistoryUndo, grant: Grant | null, who: TaskActor): HistoryUndoResult {
    const dryRun = input.dry_run ?? true;
    // The route has no capability of its own: mapping it would let an explicit allow open it to project controllers.
    const permissions = this.opts.permissions;
    const revert = permissions?.override(permissions.subjectOf(grant), REVERT_CAPABILITY);
    if (revert?.entry.value === 'deny') throw permissionDenied(revert.entry);
    const own = grant ? projectRestriction(grant) : null;
    const seen = input.plan ? Number(input.plan.split('.')[0]) : this.repos.history.lastSeq();
    const first = new Map<string, ReturnType<Repos['history']['byActor']>[number]>();
    for (const rec of this.repos.history.byActor(input.actor, input.since, input.until)) {
      if (rec.seq > seen) continue;
      if (own !== null && rec.project_id !== own) continue;
      const key = `${rec.entity}\u0000${rec.entity_id}`;
      if (!first.has(key)) first.set(key, rec);
    }
    const run = () => {
      const recs = [...first.values()];
      // Judged before anything is written: what the undo itself changes (a parent that completes) is no later change.
      const laterOf = new Map(recs.map((rec) => [rec, this.repos.history.after(rec.entity, rec.entity_id, rec.seq)]));
      const decide = (rec: (typeof recs)[number], preview = dryRun): Undone => {
        const later = laterOf.get(rec)!;
        const label = historyLabel(rec.entity, (later.at(-1) ?? rec).data);
        const base = { entity: rec.entity, entity_id: rec.entity_id, ...(label ? { label } : {}), applied: false };
        const other = later.find((r) => r.actor !== input.actor);
        if (other)
          return { item: { ...base, action: 'skip' as const, reason: `changed by ${other.actor} afterwards` } };
        const last = later.at(-1) ?? rec;
        if (last.op === 'delete') return { item: { ...base, action: 'skip' as const, reason: 'deleted' } };
        /** Why the caller may not do it (skipped), or what the owner has to approve or confirm when it is applied. */
        const check = (data: JsonObject | null): { refused?: string; asks?: string } => {
          try {
            this.assertAllowed(rec.entity, rec.entity_id, rec.project_id, data, grant, who);
            if (data) {
              this.assertConfigRestorable(rec.entity, rec.entity_id, data, grant, who, input.confirm_danger);
              if (rec.entity === 'skill') {
                this.opts.skills.assertRestorable(rec.entity_id, data as Partial<SkillRestore>);
              }
            }
            return {};
          } catch (err) {
            // Only the owner can confirm a dangerous grant (`confirm_danger`); for anyone else it is a refusal.
            if (err instanceof AskRequired || (grant?.kind === 'owner' && isDangerousGrant(err))) {
              if (!preview) throw err;
              return { asks: err.message };
            }
            if (err instanceof HttpError) return { refused: err.message };
            throw err;
          }
        };
        if (rec.op === 'create') {
          if (rec.entity !== 'task' && rec.entity !== 'milestone') {
            return {
              item: { ...base, action: 'skip' as const, reason: `created ${rec.entity}s are not deleted by undo` },
            };
          }
          const { refused, asks } = check(null);
          if (refused) return { item: { ...base, action: 'skip' as const, reason: refused } };
          return {
            item: { ...base, action: 'delete', ...(asks ? { reason: asks } : {}), applied: !dryRun },
            remove: rec.entity,
          };
        }
        const previous = this.repos.history.get(rec.entity, rec.entity_id, rec.version - 1);
        if (!previous || previous.op === 'delete') {
          return { item: { ...base, action: 'skip' as const, reason: 'no earlier version recorded' } };
        }
        const { refused, asks } = check(previous.data);
        if (refused) return { item: { ...base, action: 'skip' as const, reason: refused } };
        if (this.nothingToRestore(rec.entity, rec.entity_id, previous.data)) {
          return { item: { ...base, action: 'skip' as const, reason: 'nothing a revert restores was changed' } };
        }
        return {
          item: {
            ...base,
            action: 'revert',
            to_version: previous.version,
            ...(asks ? { reason: asks } : {}),
            applied: !dryRun,
          },
          previous,
        };
      };
      // What the plan does and on top of which version: a later change to one of its entities makes it another plan.
      const steps = recs.flatMap((rec) => {
        const { item } = decide(rec, true);
        const last = laterOf.get(rec)!.at(-1) ?? rec;
        return item.action === 'skip'
          ? []
          : [[item.entity, item.entity_id, item.action, item.to_version ?? null, last.seq]];
      });
      const plan = `${seen}.${createHash('sha256').update(JSON.stringify(steps)).digest('hex').slice(0, 32)}`;
      if (input.plan && input.plan !== plan) {
        throw HttpError.conflict('the plan has changed since the preview; nothing was undone', {
          reason: 'plan_changed',
        });
      }
      // Tasks are decided first: a restored link is judged by the links the other tasks of this undo get back, not by
      // the ones they still have, so the order of the items does not matter.
      const tasks = new Map(recs.filter((rec) => rec.entity === 'task').map((rec) => [rec, decide(rec)]));
      const planned = new Map<string, { depends_on: string[]; parent_id: string | null }>();
      for (const [rec, { remove, previous }] of tasks) {
        if (remove) planned.set(rec.entity_id, { depends_on: [], parent_id: null });
        else if (previous) {
          const { depends_on, parent_id } = previous.data as { depends_on?: string[]; parent_id?: string | null };
          planned.set(rec.entity_id, { depends_on: depends_on ?? [], parent_id: parent_id ?? null });
        }
      }
      const items = recs.map((rec) => {
        const { item, remove, previous } = tasks.get(rec) ?? decide(rec);
        if (dryRun) return item;
        planned.delete(rec.entity_id);
        if (remove) this.remove(remove, rec.entity_id, who);
        if (previous) {
          const why = `undo of ${input.actor} (version ${previous.version})`;
          this.apply(rec.entity, rec.entity_id, previous.data, who, why, grant, input.confirm_danger, planned);
        }
        return item;
      });
      return { dry_run: dryRun, plan, items };
    };
    return dryRun ? run() : this.atomic(run);
  }

  private remove(entity: 'task' | 'milestone', id: string, who: TaskActor): void {
    if (entity === 'task') {
      const task = this.repos.tasks.get(id);
      if (task) this.opts.tasks.delete(task, who);
      return;
    }
    const m = this.repos.milestones.get(id);
    if (!m) return;
    this.repos.milestones.delete(id);
    this.opts.events?.publish({
      type: 'milestone.deleted',
      project_id: m.project_id,
      actor: who.actor,
      summary: `milestone ${m.key} deleted (undo)`,
      data: { id },
    });
  }
}

/**
 * A history entity by name from one of its recorded versions (VM-2074: the undo plan names what it changes, also
 * entities deleted since): `SHO-3 · title` for tasks, `M1 · title` for milestones, the name of the rest.
 */
export function historyLabel(entity: string, data: Record<string, unknown>): string | undefined {
  const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
  if (entity === 'config') return 'Global settings';
  const name = text(data.title) ?? text(data.name);
  const key = entity === 'task' || entity === 'milestone' ? text(data.key) : undefined;
  if (key && name) return `${key} · ${name}`;
  return key ?? name;
}
