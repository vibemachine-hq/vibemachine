import { z } from 'zod';
import {
  LabelText,
  NonEmptyString,
  QueryFlag,
  TaskRef,
  Timestamp,
  Ulid,
  BodyText,
  TitleText,
  Version,
} from './common.js';
import { listQuery } from '../api/list.js';
import { named } from './registry.js';

/** SPEC §4.10 */
export const MEMORY_KINDS = ['decision', 'fact', 'run_summary', 'state', 'note'] as const;
export const MemoryKind = named('MemoryKind', z.enum(MEMORY_KINDS));
export type MemoryKind = z.infer<typeof MemoryKind>;

/** `system` = written by VibeMachine itself (e.g. a generated run summary; task 301). */
export const MEMORY_SOURCES = ['agent', 'owner', 'controller', 'system'] as const;
export const MemorySource = named('MemorySource', z.enum(MEMORY_SOURCES));
export type MemorySource = z.infer<typeof MemorySource>;

export const Memory = named(
  'Memory',
  z.object({
    id: Ulid,
    version: Version,
    project_id: Ulid,
    kind: MemoryKind,
    title: NonEmptyString,
    body: z.string(),
    tags: z.array(z.string()),
    task_ids: z.array(Ulid),
    source: MemorySource,
    created_at: Timestamp,
    superseded_by: Ulid.nullable(),
  }),
  'A structured project memory entry (SPEC §4.10)',
);
export type Memory = z.infer<typeof Memory>;

/** Tags of a memory entry: one-line labels, at most 50 (normalised to lower case, duplicates dropped). */
const MemoryTags = z.array(LabelText).max(50);
/** Longest project state document (SPEC §6.3: the state is compact, it goes into every prompt). */
export const STATE_MAX_CHARS = 16_384;

/** `POST /projects/:id/memory` */
export const MemoryCreate = named(
  'MemoryCreate',
  z.object({
    kind: MemoryKind,
    title: TitleText,
    body: BodyText.optional(),
    tags: MemoryTags.optional(),
    task_ids: z.array(TaskRef).max(100).optional(),
    /** Derived from the token scope when omitted; runs are always `agent`, only the owner may claim `owner`. */
    source: MemorySource.optional(),
    /** An entry of the same project this one replaces (its `superseded_by` is set to the new entry). */
    supersedes: Ulid.optional(),
  }),
);
export type MemoryCreate = z.input<typeof MemoryCreate>;

/** `PATCH /memory/:id` */
export const MemoryPatch = named(
  'MemoryPatch',
  z
    .object({
      title: TitleText,
      body: BodyText,
      tags: MemoryTags,
      task_ids: z.array(TaskRef).max(100),
      superseded_by: Ulid.nullable(),
    })
    .partial(),
);
export type MemoryPatch = z.input<typeof MemoryPatch>;

/** `GET /projects/:id/memory` */
export const MemoryListQuery = listQuery(
  // `id` (VM-697): one entry by id, superseded or not, however old (memory links, `?entry=`), without a 404.
  { id: 'string', kind: 'enum', title: 'string', tags: 'array', task_ids: 'array', source: 'enum', created_at: 'time' },
  {
    kind: MemoryKind.optional(),
    tag: z.string().optional(),
    /** Full-text search (title, body, tags; words are prefix-matched, all must occur); ranked best first. */
    q: z.string().max(500).optional(),
    /** Also list entries that have been superseded (hidden by default). */
    include_superseded: QueryFlag.optional(),
  },
);
export type MemoryListQuery = z.input<typeof MemoryListQuery>;

/** `GET|PUT /projects/:id/state` — the compact "project state" document (memory kind `state`). */
export const ProjectState = named(
  'ProjectState',
  z.object({
    body: z.string(),
    updated_at: Timestamp.nullable(),
  }),
);
export type ProjectState = z.infer<typeof ProjectState>;

export const ProjectStatePut = named(
  'ProjectStatePut',
  z.object({ body: BodyText.pipe(z.string().max(STATE_MAX_CHARS)) }),
);
export type ProjectStatePut = z.input<typeof ProjectStatePut>;

/** `POST /projects/:id/memory/export` */
export const MemoryExportResult = named(
  'MemoryExportResult',
  z.object({
    /** Files written into the workspace repo (relative paths). */
    files: z.array(z.string()),
    commit: z.string().nullable(),
  }),
);
export type MemoryExportResult = z.infer<typeof MemoryExportResult>;
