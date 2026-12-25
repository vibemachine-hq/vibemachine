/** SPEC §17.18 entity history, revert and undo. */
import { z } from 'zod';
import { JsonObject, NonEmptyString, Timestamp, Version } from './common.js';
import { listQuery } from '../api/list.js';
import { named } from './registry.js';

export const HISTORY_ENTITIES = ['task', 'project', 'milestone', 'config', 'skill', 'pipeline'] as const;
export const HistoryEntity = named('HistoryEntity', z.enum(HISTORY_ENTITIES));
export type HistoryEntity = z.infer<typeof HistoryEntity>;

export const HistoryEntry = named(
  'HistoryEntry',
  z.object({
    seq: z.int().min(1),
    entity: HistoryEntity,
    entity_id: z.string(),
    project_id: z.string().nullable(),
    version: Version,
    op: z.enum(['create', 'update', 'delete']),
    /** The entity after the change (before it for `delete`). */
    data: JsonObject,
    actor: z.string(),
    /** Optional explanation supplied with the change. */
    reason: z.string().nullable().optional(),
    /** Activity event that announced the change, when there was one. */
    event_seq: z.int().nullable(),
    at: Timestamp,
  }),
  'One version of an entity (SPEC §17.18)',
);
export type HistoryEntry = z.infer<typeof HistoryEntry>;

/** `GET /history?entity=task&id=SM-12` — `id` takes what the entity's own routes take (ULID, task key, slug). */
/** `GET /history`: versions newest first; list conventions with filters on actor/op/time. */
export const HistoryQuery = listQuery(
  { op: 'enum', actor: 'string', at: 'time' },
  { entity: HistoryEntity, id: NonEmptyString },
);

export const HistoryDiffQuery = z.object({
  entity: HistoryEntity,
  id: NonEmptyString,
  from: z.coerce.number().int().min(1),
  to: z.coerce.number().int().min(1),
});

export const HistoryDiff = named(
  'HistoryDiff',
  z.object({
    from: Version,
    to: Version,
    /** Changed top-level fields (bookkeeping fields `version`/`updated_at` omitted). */
    changes: z.array(z.object({ field: z.string(), from: z.unknown(), to: z.unknown() })),
  }),
);
export type HistoryDiff = z.infer<typeof HistoryDiff>;

/** `GET /tasks/:id/revert` (VM-2826): what undoing the caller's own last write on a task would do now. */
export const TaskRevertPreview = named(
  'TaskRevertPreview',
  z.object({
    /** The task's present version; send it as `If-Match` so that nothing but this change is undone. */
    version: Version,
    /** The version whose content comes back. */
    restores: Version,
    /** When the write to undo was made. */
    at: Timestamp,
    /** `from` = the value now, `to` = the value after the undo. */
    changes: z.array(z.object({ field: z.string(), from: z.unknown(), to: z.unknown() })),
    /** Fields the write changed that an undo leaves as they are (e.g. a status only a run reaches). */
    kept: z.array(z.string()),
  }),
  "What undoing the caller's own last write on a task changes (VM-2826)",
);
export type TaskRevertPreview = z.infer<typeof TaskRevertPreview>;

export const HistoryRevert = named(
  'HistoryRevert',
  z.object({ entity: HistoryEntity, id: NonEmptyString, version: Version, confirm_danger: z.boolean().optional() }),
  'Restore an entity to an earlier version (applied as a new version)',
);
export type HistoryRevert = z.infer<typeof HistoryRevert>;

/** `GET /history/actors` (VM-2645): the range an undo would cover. */
export const HistoryActorsQuery = z.object({ since: Timestamp, until: Timestamp.optional() });

export const HistoryActors = named(
  'HistoryActors',
  z.object({
    /** Everyone with a recorded version in the range, the latest change first. */
    items: z.array(
      z.object({
        /** As `HistoryUndo.actor` takes it. */
        actor: z.string(),
        /** Versions recorded in the range. */
        changes: z.int().min(1),
        last_at: Timestamp,
      }),
    ),
  }),
  'Who changed versioned entities in a time range (VM-2645)',
);
export type HistoryActors = z.infer<typeof HistoryActors>;

export const HistoryUndo = named(
  'HistoryUndo',
  z.object({
    /** `controller:<id>`, `run:<id>`, `owner`, … as shown in history entries. */
    actor: NonEmptyString,
    since: Timestamp,
    until: Timestamp.optional(),
    /** Preview only (default true): the plan is returned, nothing changes. */
    dry_run: z.boolean().optional(),
    confirm_danger: z.boolean().optional(),
    /**
     * The `plan` of a preview with the same actor and range (VM-2543): changes recorded after that preview stay out,
     * and 409 (`details.reason: plan_changed`, nothing undone) when it would no longer do exactly what it showed.
     */
    plan: z
      .string()
      .max(100)
      .regex(/^\d+\.[0-9a-f]+$/)
      .optional(),
  }),
  "Undo an actor's changes in a time range (SPEC §17.18)",
);
export type HistoryUndo = z.infer<typeof HistoryUndo>;

export const HistoryUndoResult = named(
  'HistoryUndoResult',
  z.object({
    dry_run: z.boolean(),
    /** Names this plan (VM-2543): send it back with `dry_run: false` to undo exactly these items. */
    plan: z.string(),
    items: z.array(
      z.object({
        entity: HistoryEntity,
        entity_id: z.string(),
        /**
         * What it is, from its newest recorded version (VM-2074): `SHO-3 · title` for tasks, `M1 · title` for
         * milestones, the name of a project, skill or pipeline, `Global settings`; also for deleted entities.
         */
        label: z.string().optional(),
        /** `revert` to `to_version`, `delete` (the actor created it) or `skip` (see `reason`). */
        action: z.enum(['revert', 'delete', 'skip']),
        to_version: Version.optional(),
        reason: z.string().optional(),
        /** Whether it was applied (always false for dry runs and skips). */
        applied: z.boolean(),
      }),
    ),
  }),
);
export type HistoryUndoResult = z.infer<typeof HistoryUndoResult>;
