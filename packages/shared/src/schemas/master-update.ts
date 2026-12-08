import { z } from 'zod';
import { Timestamp, Ulid } from './common.js';
import { named } from './registry.js';
import { TaskPriority, TaskStatus, TaskType } from './task.js';

/**
 * "What's new" after a master update (task VM-1024, SPEC §17.20.1): the master records each build it starts with; a
 * start on another build than the last recorded one is an update, and its entry lists the tasks whose runs were merged
 * between the two builds.
 */
export const MasterBuildRef = named(
  'MasterBuildRef',
  z.object({
    version: z.string(),
    /** Build commit; null when the master runs from sources. */
    commit: z.string().nullable(),
    built_at: Timestamp.nullable(),
  }),
);
export type MasterBuildRef = z.infer<typeof MasterBuildRef>;

/**
 * How the tasks were found: `merges` = between the platform merges that produced the two build commits (exact);
 * `time` = merges into the new build's repo between the two build times (the old commit is no merge the master made);
 * `none` = the new build's commit is no merge the master made (an install that does not build itself), no tasks.
 */
export const MASTER_UPDATE_SOURCES = ['merges', 'time', 'none'] as const;
export type MasterUpdateSource = (typeof MASTER_UPDATE_SOURCES)[number];

export const MasterUpdateTask = named(
  'MasterUpdateTask',
  z.object({
    id: Ulid,
    key: z.string(),
    title: z.string(),
    type: TaskType,
    priority: TaskPriority,
    /** Status when the entry was made. */
    status: TaskStatus,
    milestone: z.object({ id: Ulid, key: z.string(), title: z.string() }).nullable(),
  }),
);
export type MasterUpdateTask = z.infer<typeof MasterUpdateTask>;

/**
 * One check of the smoke check after an update (task VM-1132): a page or API path, the HTTP status it answered (null
 * = no answer), how long it took and, when it failed, why.
 */
export const MasterUpdateSmokeCheck = named(
  'MasterUpdateSmokeCheck',
  z.object({
    /** `page /inbox`, `api health`, `api version`, `web build`, `asset /assets/index-x.js`. */
    name: z.string(),
    path: z.string(),
    ok: z.boolean(),
    status: z.int().nullable(),
    ms: z.int().min(0),
    error: z.string().nullable(),
  }),
);
export type MasterUpdateSmokeCheck = z.infer<typeof MasterUpdateSmokeCheck>;

/**
 * The smoke check of key pages after a master update (task VM-1132, config `whats_new.smoke_check`, default off):
 * `ok` = every check passed; `web_build` = the UI build id the master serves.
 */
export const MasterUpdateSmoke = named(
  'MasterUpdateSmoke',
  z.object({
    ok: z.boolean(),
    checks: z.array(MasterUpdateSmokeCheck),
    web_build: z.string().nullable(),
    at: Timestamp,
  }),
);
export type MasterUpdateSmoke = z.infer<typeof MasterUpdateSmoke>;

export const MasterUpdate = named(
  'MasterUpdate',
  z.object({
    id: Ulid,
    /** When the master first started on `to`. */
    at: Timestamp,
    /** The build before; null = the first start the master recorded (no list). */
    from: MasterBuildRef.nullable(),
    to: MasterBuildRef,
    source: z.enum(MASTER_UPDATE_SOURCES),
    /** The project and repo whose merges built the master (null with `none`). */
    project: z.object({ id: Ulid, slug: z.string(), name: z.string() }).nullable(),
    repo: z.string().nullable(),
    /** Platform merges between the two builds. */
    merges: z.int().min(0),
    /** Notable first: bugs, then by priority (0 first), then features and the rest; grouped by milestone in the UI. */
    tasks: z.array(MasterUpdateTask),
    /** The inbox card of this entry; null for the first start. */
    inbox_id: Ulid.nullable(),
    /** The smoke check after the update (task VM-1132); null = not run (off, the first start, or still running). */
    smoke: MasterUpdateSmoke.nullable(),
  }),
);
export type MasterUpdate = z.infer<typeof MasterUpdate>;

export const MasterUpdateList = named('MasterUpdateList', z.object({ items: z.array(MasterUpdate) }));
export type MasterUpdateList = z.infer<typeof MasterUpdateList>;
