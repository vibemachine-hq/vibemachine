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
    /** VM-2387: since when it has been superseded; null = it is not (or unknown, in an older export). */
    superseded_at: Timestamp.nullable(),
    /**
     * VM-1595: when the entry went stale (null = current). A stale entry is out of run prompts and relevant memory
     * but still listed with `include_stale` and found by search. Set by VibeMachine (its linked tasks finished, its
     * lane closed, its `until` passed) or by hand.
     */
    stale_at: Timestamp.nullable(),
    stale_reason: z.string().nullable(),
    /** Never goes stale by itself (set when the owner or a controller un-stales it, or at creation). */
    keep: z.boolean(),
    /** Expiry: the entry goes stale at this time. */
    until: Timestamp.nullable(),
    /** Expiry: the entry goes stale once this task is done or cancelled. */
    until_task_id: Ulid.nullable(),
    /** The lane the entry is about: a decision goes stale when the lane closes. */
    lane_id: Ulid.nullable(),
    /**
     * VM-1764: when a run, a controller or the owner last confirmed the entry is still true (`POST
     * /memory/:id/confirm`). A fact without `keep` or an expiry goes stale `memory.fact_review_days` after this (or
     * after `created_at` before its first confirmation).
     */
    reviewed_at: Timestamp.nullable(),
  }),
  'A structured project memory entry (SPEC §4.10)',
);
export type Memory = z.infer<typeof Memory>;

/** Tags of a memory entry: one-line labels, at most 50 (normalised to lower case, duplicates dropped). */
const MemoryTags = z.array(LabelText).max(50);
/**
 * An expiry (VM-1595): a date (`2026-12-31`, the end of that day UTC), a timestamp or a task (`VM-12`, its id) — the
 * entry goes stale at that time or once that task is done or cancelled.
 */
const MemoryUntil = z.string().trim().min(1).max(64);
/** Longest project state document (SPEC §6.3: the state is compact, it goes into every prompt). */
export const STATE_MAX_CHARS = 16_384;

/** Most entries one new entry may supersede at once (VM-1765). */
export const MEMORY_SUPERSEDES_MAX = 20;
/** Most similar current decisions a new decision is offered (VM-1765). */
export const SIMILAR_DECISIONS_MAX = 5;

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
    /**
     * Entries of the same project this one replaces (their `superseded_by` is set to the new entry): one id or, since
     * VM-1765, a list (the similar decisions a new decision is offered, `similar`).
     */
    supersedes: z.union([Ulid, z.array(Ulid).min(1).max(MEMORY_SUPERSEDES_MAX)]).optional(),
    /** A lane of the project (key or id) the entry is about: a decision goes stale when it closes (VM-1595). */
    lane: z.string().trim().min(1).max(64).optional(),
    /** Expiry (VM-1595): a date, a timestamp or a task key. */
    until: MemoryUntil.optional(),
    /** Never goes stale by itself (durable decisions linked to the task that made them). */
    keep: z.boolean().optional(),
  }),
);
export type MemoryCreate = z.input<typeof MemoryCreate>;

/** A current decision like a new one (VM-1765): offered to be superseded by it. */
export const SimilarDecision = named(
  'SimilarDecision',
  z.object({
    id: Ulid,
    title: NonEmptyString,
    source: MemorySource,
    created_at: Timestamp,
  }),
);
export type SimilarDecision = z.infer<typeof SimilarDecision>;

/**
 * `POST /projects/:id/memory` answer: the entry; for a decision (VM-1765) also up to {@link SIMILAR_DECISIONS_MAX}
 * current decisions most like it (best first, the superseded ones left out) the caller may want it to supersede.
 */
export const MemoryCreated = named(
  'MemoryCreated',
  Memory.extend({
    similar: z.array(SimilarDecision).optional(),
  }),
);
export type MemoryCreated = z.infer<typeof MemoryCreated>;

/** `GET /projects/:id/memory/similar` (VM-1765): current decisions like a draft, before it is saved. */
export const MemorySimilarQuery = named(
  'MemorySimilarQuery',
  z.object({
    title: z.string().max(500),
    body: z.string().max(4000).optional(),
  }),
);
export type MemorySimilarQuery = z.input<typeof MemorySimilarQuery>;

export const MemorySimilarList = named('MemorySimilarList', z.object({ items: z.array(SimilarDecision) }));
export type MemorySimilarList = z.infer<typeof MemorySimilarList>;

/** `POST /memory/:id/supersede` (VM-1938): the entries the given entry replaces, after it was added. */
export const MemorySupersede = named(
  'MemorySupersede',
  z.object({ ids: z.array(Ulid).min(1).max(MEMORY_SUPERSEDES_MAX) }),
);
export type MemorySupersede = z.input<typeof MemorySupersede>;

export const MemorySupersedeResult = named('MemorySupersedeResult', z.object({ items: z.array(Memory) }));
export type MemorySupersedeResult = z.infer<typeof MemorySupersedeResult>;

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
      /** Lane (key or id) or null (VM-1595). */
      lane: z.string().trim().min(1).max(64).nullable(),
      /** Expiry (date, timestamp or task key) or null (VM-1595). */
      until: MemoryUntil.nullable(),
      /** `true` marks the entry stale by hand; `false` makes it current again and keeps it so (VM-1595). */
      stale: z.boolean(),
      /** Never goes stale by itself (VM-1595); `stale: false` sets it too. */
      keep: z.boolean(),
    })
    .partial(),
);
export type MemoryPatch = z.input<typeof MemoryPatch>;

/** `GET /projects/:id/memory` */
export const MemoryListQuery = listQuery(
  // `id` (VM-697): one entry by id, superseded or not, however old (memory links, `?entry=`), without a 404.
  {
    id: 'string',
    kind: 'enum',
    title: 'string',
    tags: 'array',
    task_ids: 'array',
    source: 'enum',
    created_at: 'time',
    lane_id: 'string',
    // VM-1765: the entries a newer one superseded (`filter[superseded_by]=<id>` with `include_superseded`).
    superseded_by: 'string',
  },
  {
    kind: MemoryKind.optional(),
    tag: z.string().optional(),
    /** Full-text search (title, body, tags; words are prefix-matched, all must occur); ranked best first. */
    q: z.string().max(500).optional(),
    /** Also list entries that have been superseded (hidden by default). */
    include_superseded: QueryFlag.optional(),
    /** Also list stale entries (VM-1595: hidden by default; a search with `q` includes them anyway). */
    include_stale: QueryFlag.optional(),
    /** Only superseded or stale entries (VM-1595); implies both include flags. */
    retired: QueryFlag.optional(),
    /**
     * Only facts due for review (VM-1764): current facts without `keep` or an expiry that go stale within the next 7
     * days unless confirmed, the soonest first; empty while `memory.fact_review_days` is off.
     */
    review: QueryFlag.optional(),
  },
);
export type MemoryListQuery = z.input<typeof MemoryListQuery>;

/** `GET|PUT /projects/:id/state` — the compact "project state" document (memory kind `state`). */
export const ProjectState = named(
  'ProjectState',
  z.object({
    body: z.string(),
    updated_at: Timestamp.nullable(),
    /** For `If-Match` (VM-2576): another number after every change, not a counter; 1 = never written. */
    version: Version,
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

/** `POST /projects/:id/memory/prune` (VM-1926): a one-shot cleanup of one kind; a dry run unless `dry_run: false`. */
export const MemoryPruneRequest = named(
  'MemoryPruneRequest',
  z.object({
    kind: MemoryKind,
    /** Only entries written more than this many days ago. */
    older_than_days: z.number().int().min(1).max(3650).optional(),
    /** Only retired entries (superseded or stale). */
    stale: z.boolean().optional(),
    /** List only (default true); `false` deletes — a controller's call asks the owner first. */
    dry_run: z.boolean().optional(),
  }),
);
export type MemoryPruneRequest = z.input<typeof MemoryPruneRequest>;

/** Entries a prune lists at most (the count covers all). */
export const MEMORY_PRUNE_LISTED = 100;

export const MemoryPruneResult = named(
  'MemoryPruneResult',
  z.object({
    dry_run: z.boolean(),
    /** Entries selected (deleted unless a dry run). */
    count: z.number().int().nonnegative(),
    /** The first {@link MEMORY_PRUNE_LISTED}, newest first. */
    items: z.array(
      z.object({
        id: Ulid,
        kind: MemoryKind,
        title: z.string(),
        created_at: Timestamp,
        /** Superseded or stale. */
        retired: z.boolean(),
      }),
    ),
  }),
);
export type MemoryPruneResult = z.infer<typeof MemoryPruneResult>;
