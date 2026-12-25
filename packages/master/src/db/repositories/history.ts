import type { JsonObject } from '@vibem/shared';
import { and, asc, count, desc, eq, gte, isNull, lt, lte, max, notInArray, sql } from 'drizzle-orm';
import { entityHistory } from '../schema.js';
import type { RepoContext } from './context.js';

/** Entities with history (SPEC §17.18); more join as their APIs land (prompts, skills, MCP, automations, …). */
export type HistoryEntity = 'task' | 'project' | 'milestone' | 'config' | 'skill' | 'pipeline';
export type HistoryOp = 'create' | 'update' | 'delete';

export interface HistoryRecord {
  seq: number;
  entity: HistoryEntity;
  entity_id: string;
  project_id: string | null;
  version: number;
  op: HistoryOp;
  data: JsonObject;
  actor: string;
  reason: string | null;
  event_seq: number | null;
  at: string;
}

export interface HistoryInput {
  entity: HistoryEntity;
  entity_id: string;
  project_id?: string | null;
  version: number;
  op: HistoryOp;
  data: object;
  reason?: string;
}

/** Entity history (SPEC §17.18). `actor` defaults to the context's actor (the request's caller, else `system`). */
export function historyRepository({ db, now, actor }: RepoContext & { actor?: () => string }) {
  return {
    record(input: HistoryInput): void {
      db.insert(entityHistory)
        .values({
          entity: input.entity,
          entity_id: input.entity_id,
          project_id: input.project_id ?? null,
          version: input.version,
          op: input.op,
          data: JSON.parse(JSON.stringify(input.data)) as JsonObject,
          actor: actor?.() ?? 'system',
          reason: input.reason ?? null,
          event_seq: null,
          at: now(),
        })
        .run();
    },

    /** Versions of one entity, newest first. */
    list(entity: HistoryEntity, entityId: string, limit = 100): HistoryRecord[] {
      return db
        .select()
        .from(entityHistory)
        .where(and(eq(entityHistory.entity, entity), eq(entityHistory.entity_id, entityId)))
        .orderBy(desc(entityHistory.seq))
        .limit(limit)
        .all() as HistoryRecord[];
    },

    /** The newest record of a version (a version number repeats only after a delete + recreate, which ids prevent). */
    get(entity: HistoryEntity, entityId: string, version: number): HistoryRecord | undefined {
      return db
        .select()
        .from(entityHistory)
        .where(
          and(
            eq(entityHistory.entity, entity),
            eq(entityHistory.entity_id, entityId),
            eq(entityHistory.version, version),
          ),
        )
        .orderBy(desc(entityHistory.seq))
        .get() as HistoryRecord | undefined;
    },

    /** The newest record's `seq` (0 without records). */
    lastSeq(): number {
      return (
        db
          .select({ seq: max(entityHistory.seq) })
          .from(entityHistory)
          .get()?.seq ?? 0
      );
    },

    /** Records written by `actor` in [since, until], oldest first. */
    byActor(actorName: string, since: string, until?: string): HistoryRecord[] {
      return db
        .select()
        .from(entityHistory)
        .where(
          and(
            eq(entityHistory.actor, actorName),
            gte(entityHistory.at, since),
            until ? lte(entityHistory.at, until) : undefined,
          ),
        )
        .orderBy(asc(entityHistory.seq))
        .all() as HistoryRecord[];
    },

    /** Who wrote records in [since, until] (of one project), the latest writer first. */
    actors(since: string, until?: string, projectId: string | null = null) {
      return db
        .select({ actor: entityHistory.actor, changes: count(), last_at: sql<string>`max(${entityHistory.at})` })
        .from(entityHistory)
        .where(
          and(
            gte(entityHistory.at, since),
            until ? lte(entityHistory.at, until) : undefined,
            projectId === null ? undefined : eq(entityHistory.project_id, projectId),
          ),
        )
        .groupBy(entityHistory.actor)
        .orderBy(desc(max(entityHistory.seq)))
        .all();
    },

    /** Records of an entity after `seq` (to detect later changes by others), oldest first. */
    after(entity: HistoryEntity, entityId: string, seq: number): HistoryRecord[] {
      return db
        .select()
        .from(entityHistory)
        .where(and(eq(entityHistory.entity, entity), eq(entityHistory.entity_id, entityId)))
        .orderBy(asc(entityHistory.seq))
        .all()
        .filter((r) => r.seq > seq) as HistoryRecord[];
    },

    /** Links the entity's not yet linked records to the event that announced them. */
    linkEvent(entity: HistoryEntity, entityId: string, eventSeq: number): void {
      db.update(entityHistory)
        .set({ event_seq: eventSeq })
        .where(
          and(eq(entityHistory.entity, entity), eq(entityHistory.entity_id, entityId), isNull(entityHistory.event_seq)),
        )
        .run();
    },

    /** Removes every record of a purged project (task 452); returns how many. */
    purgeProject(projectId: string): number {
      return db.delete(entityHistory).where(eq(entityHistory.project_id, projectId)).run().changes;
    },

    /**
     * Retention: removes an entity type's records older than `before`, except each entity's newest of them: its version
     * at that time. It is the current one of an entity not written since, which the next write's revert and undo-by-actor
     * restore (VM-1289), else what the first later version changed (VM-2468). Returns how many.
     */
    purge(entity: HistoryEntity, before: string): number {
      const newest = db
        .select({ seq: max(entityHistory.seq) })
        .from(entityHistory)
        .where(and(eq(entityHistory.entity, entity), lt(entityHistory.at, before)))
        .groupBy(entityHistory.entity_id);
      return db
        .delete(entityHistory)
        .where(
          and(eq(entityHistory.entity, entity), lt(entityHistory.at, before), notInArray(entityHistory.seq, newest)),
        )
        .run().changes;
    },
  };
}

export type HistoryRepository = ReturnType<typeof historyRepository>;
