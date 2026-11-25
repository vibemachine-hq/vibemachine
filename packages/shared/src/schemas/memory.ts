import { z } from 'zod';
import { NonEmptyString, TaskRef, Timestamp, Ulid, BodyText, TitleText, Version } from './common.js';
import { listQuery } from '../api/list.js';
import { named } from './registry.js';

/** SPEC §4.10 */
export const MEMORY_KINDS = ['decision', 'fact', 'run_summary', 'state', 'note'] as const;
export const MemoryKind = named('MemoryKind', z.enum(MEMORY_KINDS));
export type MemoryKind = z.infer<typeof MemoryKind>;

export const MEMORY_SOURCES = ['agent', 'owner', 'controller'] as const;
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

/** `POST /projects/:id/memory` */
export const MemoryCreate = named(
  'MemoryCreate',
  z.object({
    kind: MemoryKind,
    title: TitleText,
    body: BodyText.optional(),
    tags: z.array(z.string()).optional(),
    task_ids: z.array(TaskRef).optional(),
    /** Derived from the token scope when omitted. */
    source: MemorySource.optional(),
  }),
);
export type MemoryCreate = z.input<typeof MemoryCreate>;

/** `PATCH /memory/:id` */
export const MemoryPatch = named(
  'MemoryPatch',
  z
    .object({
      title: NonEmptyString,
      body: z.string(),
      tags: z.array(z.string()),
      task_ids: z.array(TaskRef),
      superseded_by: Ulid.nullable(),
    })
    .partial(),
);
export type MemoryPatch = z.input<typeof MemoryPatch>;

/** `GET /projects/:id/memory` */
export const MemoryListQuery = listQuery(
  { kind: 'enum', title: 'string', tags: 'array', task_ids: 'array', source: 'enum', created_at: 'time' },
  { kind: MemoryKind.optional(), tag: z.string().optional(), q: z.string().optional() },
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

export const ProjectStatePut = named('ProjectStatePut', z.object({ body: z.string() }));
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
