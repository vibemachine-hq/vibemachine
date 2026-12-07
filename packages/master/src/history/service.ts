/**
 * Entity history, revert and undo (SPEC §17.18). Versions are recorded by the repositories; this service reads
 * them and applies old snapshots as new versions (never destructive) through one transaction with their events.
 */
import type {
  ConfigOverrides,
  HistoryDiff,
  HistoryEntity,
  HistoryEntry,
  HistoryUndo,
  HistoryUndoResult,
  JsonObject,
} from '@vibem/shared';
import { projectRestriction } from '../auth/authorize.js';
import type { Grant } from '../auth/tokens.js';
import type { MasterDatabase, Repositories } from '../db/index.js';
import { checkConfigLayerWrite } from '../config/service.js';
import { checkVersion, HttpError } from '../errors.js';
import type { EventBus } from '../events/index.js';
import type { TaskActor, TaskService } from '../tasks/index.js';

type TaskAction = Parameters<TaskService['act']>[1];

/**
 * The state action that moves a task back to a reverted status, when there is a legal one for the owner/controller.
 * Statuses only a run reaches (in_progress, review, verified) are never restored: the current status stays.
 */
function taskStatusAction(from: string, to: unknown): TaskAction | undefined {
  if (from === to) return undefined;
  switch (to) {
    case 'ready':
      return 'reopen';
    case 'blocked':
      return 'block';
    case 'cancelled':
      return 'cancel';
    case 'done':
      return 'done';
    default:
      return undefined;
  }
}

type Repos = Pick<
  Repositories,
  'history' | 'tasks' | 'projects' | 'milestones' | 'config' | 'skills' | 'environments' | 'pipelines'
>;

export interface HistoryServiceOptions {
  db: Pick<MasterDatabase, 'transaction'> & { repos: Repos };
  tasks: TaskService;
  events?: EventBus;
  /** Clock for the danger switches' expiry in config reverts (task VM-603). */
  now?: () => number;
}

/**
 * Fields a revert restores per entity (identity, keys, creation data and bookkeeping are kept). A task's status and
 * its state bookkeeping (attempts, started/done timestamps, waiting_on) are not written directly: the status moves
 * through the state actions with their side effects (inbox items), see `taskStatusAction` (bug 189).
 */
const RESTORED: Record<HistoryEntity, readonly string[]> = {
  task: [
    'title',
    'description',
    'acceptance',
    'type',
    'priority',
    'milestone_id',
    'parent_id',
    'depends_on',
    'labels',
    'mode',
    'requirements',
    'model_override',
    'owner_review',
    'max_attempts',
    'handoff',
    'assumptions',
  ],
  project: ['name', 'description', 'status', 'priority', 'config_overrides', 'definition_of_done'],
  // A milestone's status is derived from its tasks and acceptance check (task 21): never restored.
  milestone: ['title', 'acceptance', 'order'],
  config: ['data'],
  skill: ['description', 'content', 'files'],
  // Never the name: a rename moves the project's automations and schedules along (VM-103), a revert would not.
  environment: ['url', 'gate', 'deploy', 'health', 'vars'],
  // Never the name (as environments) nor approval/runs_may_run: those move only through PATCH and its owner-only rules
  // (§17.45.6), so a revert cannot switch an approval off.
  pipeline: ['description', 'enabled', 'triggers', 'rules', 'vars', 'secrets', 'steps', 'rollback_steps'],
};
const BOOKKEEPING = new Set(['version', 'updated_at']);

interface Resolved {
  id: string;
  project_id: string | null;
}

export class HistoryService {
  constructor(private readonly opts: HistoryServiceOptions) {}

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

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
      case 'environment': {
        const e = this.repos.environments.get(ref);
        found = e ? { id: e.id, project_id: e.project_id } : undefined;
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
  ): HistoryEntry {
    const { id } = this.resolve(entity, ref, grant);
    const target = this.version(entity, id, version);
    return this.atomic(() => {
      const current = this.current(entity, id);
      if (current) checkVersion(current, ifMatch);
      this.apply(entity, id, target.data, who, `reverted to version ${version}`);
      return this.repos.history.list(entity, id, 1)[0] as HistoryEntry;
    });
  }

  /**
   * Undoes the caller's own last write on a task (task VM-886, `tasks.revert_own`, `vibem task revert`): restores the
   * version before it as a new version. Refused (409) when the caller has no write on the task, when someone else
   * wrote since (their versions are not the caller's to undo: the project controller reverts those), and when the
   * caller's last write created the task. A second revert undoes the first.
   */
  revertOwn(ref: string, grant: Grant | null, who: TaskActor): HistoryEntry {
    const { id } = this.resolve('task', ref, grant);
    return this.atomic(() => {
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
      this.apply('task', id, previous.data, who, `reverted to version ${previous.version} (own last write undone)`);
      return this.repos.history.list('task', id, 1)[0] as HistoryEntry;
    });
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
      case 'environment':
        return this.repos.environments.get(id);
      case 'pipeline':
        return this.repos.pipelines.get(id);
    }
  }

  /** Writes a snapshot's restorable fields as a new version and announces it. */
  private apply(entity: HistoryEntity, id: string, data: JsonObject, who: TaskActor, why: string): void {
    const pick = (fields: readonly string[]) =>
      Object.fromEntries(fields.filter((f) => f in data).map((f) => [f, data[f]]));
    const values = pick(RESTORED[entity]);
    const events = this.opts.events;
    switch (entity) {
      case 'task': {
        const task = this.repos.tasks.get(id);
        if (!task) throw new HttpError(409, 'conflict', 'the task was deleted; it cannot be reverted');
        // References to tasks/milestones that no longer exist are dropped.
        const deps = ((values.depends_on as string[] | undefined) ?? []).filter((d) => this.repos.tasks.get(d));
        const parent = values.parent_id && this.repos.tasks.get(values.parent_id as string) ? values.parent_id : null;
        const milestone =
          values.milestone_id && this.repos.milestones.get(values.milestone_id as string) ? values.milestone_id : null;
        const updated = this.repos.tasks.update(id, {
          ...values,
          depends_on: deps,
          parent_id: parent as string | null,
          milestone_id: milestone as string | null,
        })!;
        const ev = events?.publish({
          type: 'task.updated',
          project_id: task.project_id,
          actor: who.actor,
          summary: `${task.key} ${why}`,
          task_id: task.id,
          data: { task: updated, fields: Object.keys(values), reverted: true },
        });
        if (ev) this.repos.history.linkEvent('task', id, ev.seq);
        const action = taskStatusAction(updated.status, data.status);
        if (action && this.opts.tasks.canAct(updated, action, who)) {
          this.opts.tasks.act(updated, action, who, `${why} (status ${String(data.status)})`);
        }
        return;
      }
      case 'project': {
        const project = this.repos.projects.get(id);
        if (!project) throw new HttpError(409, 'conflict', 'the project was deleted; it cannot be reverted');
        // Its config overrides follow the config rules (task VM-603).
        if ('config_overrides' in values) {
          const global = (this.repos.config.get()?.data ?? {}) as ConfigOverrides;
          const before = (project.config_overrides ?? {}) as JsonObject;
          const next = (values.config_overrides ?? {}) as JsonObject;
          checkConfigLayerWrite(
            before,
            next,
            { owner: who.kind === 'owner' },
            () => [
              { global, project: before as ConfigOverrides },
              { global, project: next as ConfigOverrides },
            ],
            this.now(),
          );
        }
        this.repos.projects.update(id, values);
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
        this.repos.milestones.update(id, values);
        const ev = events?.publish({
          type: 'milestone.updated',
          project_id: m.project_id,
          actor: who.actor,
          summary: `milestone ${m.key} ${why}`,
          data: { id, fields: Object.keys(values), reverted: true },
        });
        if (ev) this.repos.history.linkEvent('milestone', id, ev.seq);
        return;
      }
      case 'config': {
        // The rules of PATCH /config (task VM-603): owner-only keys, and danger switches only with the password.
        const before = (this.repos.config.get()?.data ?? {}) as JsonObject;
        const next = (values.data as JsonObject | undefined) ?? {};
        checkConfigLayerWrite(
          before,
          next,
          { owner: who.kind === 'owner', globalController: who.actor === 'controller:global' },
          () => [{ global: before as ConfigOverrides }, { global: next as ConfigOverrides }],
          this.now(),
        );
        this.repos.config.put(next);
        const ev = events?.publish({
          type: 'config.changed',
          actor: who.actor,
          summary: `global config ${why}`,
          data: { reverted: true },
        });
        if (ev) this.repos.history.linkEvent('config', 'global', ev.seq);
        return;
      }
      case 'skill': {
        const skill = this.repos.skills.get(id);
        if (!skill) throw new HttpError(409, 'conflict', 'the skill was deleted; it cannot be reverted');
        this.repos.skills.update(id, values);
        const ev = events?.publish({
          type: 'skill.updated',
          ...(skill.project_id ? { project_id: skill.project_id } : {}),
          actor: who.actor,
          summary: `skill ${skill.name} ${why}`,
          data: { id, name: skill.name, reverted: true },
        });
        if (ev) this.repos.history.linkEvent('skill', id, ev.seq);
        return;
      }
      case 'environment': {
        const env = this.repos.environments.get(id);
        if (!env) throw new HttpError(409, 'conflict', 'the environment was deleted; it cannot be reverted');
        const updated = this.repos.environments.update(id, values)!;
        const ev = events?.publish({
          type: 'environment.updated',
          project_id: env.project_id,
          actor: who.actor,
          summary: `environment ${env.name} ${why}`,
          data: { environment: updated, reverted: true } as unknown as JsonObject,
        });
        if (ev) this.repos.history.linkEvent('environment', id, ev.seq);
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
   * by someone else afterwards, or deleted since, are skipped. `dry_run` (default) only returns the plan.
   */
  undo(input: HistoryUndo, grant: Grant | null, who: TaskActor): HistoryUndoResult {
    const dryRun = input.dry_run ?? true;
    const own = grant ? projectRestriction(grant) : null;
    const first = new Map<string, ReturnType<Repos['history']['byActor']>[number]>();
    for (const rec of this.repos.history.byActor(input.actor, input.since, input.until)) {
      if (own !== null && rec.project_id !== own) continue;
      const key = `${rec.entity}\u0000${rec.entity_id}`;
      if (!first.has(key)) first.set(key, rec);
    }
    const run = () =>
      [...first.values()].map((rec) => {
        const base = { entity: rec.entity, entity_id: rec.entity_id, applied: false };
        const later = this.repos.history.after(rec.entity, rec.entity_id, rec.seq);
        const other = later.find((r) => r.actor !== input.actor);
        if (other) return { ...base, action: 'skip' as const, reason: `changed by ${other.actor} afterwards` };
        const last = later.at(-1) ?? rec;
        if (last.op === 'delete') return { ...base, action: 'skip' as const, reason: 'deleted' };
        if (rec.op === 'create') {
          if (rec.entity !== 'task' && rec.entity !== 'milestone') {
            return { ...base, action: 'skip' as const, reason: `created ${rec.entity}s are not deleted by undo` };
          }
          if (!dryRun) this.remove(rec.entity, rec.entity_id, who);
          return { ...base, action: 'delete' as const, applied: !dryRun };
        }
        const previous = this.repos.history.get(rec.entity, rec.entity_id, rec.version - 1);
        if (!previous || previous.op === 'delete') {
          return { ...base, action: 'skip' as const, reason: 'no earlier version recorded' };
        }
        if (!dryRun) {
          this.apply(
            rec.entity,
            rec.entity_id,
            previous.data,
            who,
            `undo of ${input.actor} (version ${previous.version})`,
          );
        }
        return { ...base, action: 'revert' as const, to_version: previous.version, applied: !dryRun };
      });
    return { dry_run: dryRun, items: dryRun ? run() : this.atomic(run) };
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
