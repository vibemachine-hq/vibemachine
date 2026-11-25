import { z } from 'zod';
import { NonEmptyString, Provider, RUN_MODES, Timestamp, Ulid, WorkMode, Version } from './common.js';
import { listQuery } from '../api/list.js';
import { named } from './registry.js';

/** SPEC §4.6 */
export const RunMode = named('RunMode', z.enum(RUN_MODES));
export type RunMode = z.infer<typeof RunMode>;

export const RUN_STATUSES = [
  'queued',
  'starting',
  'running',
  'succeeded',
  'failed',
  'stopped',
  'lost',
  'yielded',
  'limited',
] as const;
export const RunStatus = named('RunStatus', z.enum(RUN_STATUSES));
export type RunStatus = z.infer<typeof RunStatus>;

export const Usage = named(
  'Usage',
  z.object({
    input: z.int().min(0),
    output: z.int().min(0),
    cache_read: z.int().min(0),
    cache_write: z.int().min(0),
    cost_usd: z.number().min(0),
  }),
  'Token usage and cost',
);
export type Usage = z.infer<typeof Usage>;

export const RunCommit = named(
  'RunCommit',
  z.object({
    repo: z.string(),
    sha: z.string(),
    message: z.string().optional(),
  }),
);
export type RunCommit = z.infer<typeof RunCommit>;

export const Run = named(
  'Run',
  z.object({
    id: Ulid,
    version: Version,
    project_id: Ulid,
    mode: RunMode,
    node_id: Ulid.nullable(),
    account_id: Ulid.nullable(),
    provider: Provider,
    model: z.string(),
    effort: z.string(),
    image_digest: z.string().nullable(),
    status: RunStatus,
    reason: z.string().nullable(),
    task_ids: z.array(Ulid),
    /** Queue order; `started_at` stays null while queued. */
    created_at: Timestamp,
    started_at: Timestamp.nullable(),
    ended_at: Timestamp.nullable(),
    usage: Usage,
    /** repo name → branch */
    branches: z.record(z.string(), z.string()),
    commits: z.array(RunCommit),
    progress: z.boolean(),
    transcript_ref: z.string().nullable(),
    /** Provider session id, for resume. */
    session_ref: z.string().nullable(),
    takeover: z.boolean(),
  }),
  'One agent session in a container (SPEC §4.6)',
);
export type Run = z.infer<typeof Run>;

/** `GET /runs` */
export const RunListQuery = listQuery(
  {
    project_id: 'string',
    node_id: 'string',
    mode: 'enum',
    status: 'enum',
    provider: 'enum',
    model: 'string',
    reason: 'string',
    task_ids: 'array',
    created_at: 'time',
    started_at: 'time',
    ended_at: 'time',
  },
  {
    project: z.string().optional(),
    node: z.string().optional(),
    status: RunStatus.optional(),
    mode: RunMode.optional(),
    since: z.iso.datetime().optional(),
  },
);
export type RunListQuery = z.input<typeof RunListQuery>;

/** `POST /projects/:id/runs` */
export const RunStart = named(
  'RunStart',
  z.object({
    mode: WorkMode.optional(),
    node: z.string().optional(),
    task: z.string().optional(),
  }),
);
export type RunStart = z.input<typeof RunStart>;

/** `POST /runs/:id/summary` */
export const RunSummary = named('RunSummary', z.object({ text: NonEmptyString }));
export type RunSummary = z.input<typeof RunSummary>;

/** `GET /runs/:id/transcript` (task 39). */
export const RunTranscriptQuery = named(
  'RunTranscriptQuery',
  z.object({
    /** `normalized` (default): entries with adapter events; `raw`: the provider output lines. */
    format: z.enum(['normalized', 'raw']).optional(),
    /** Only entries after this seq (the `next_after_seq` of the previous page). */
    after_seq: z.coerce.number().int().min(0).optional(),
    limit: z.coerce.number().int().min(1).max(5000).optional(),
  }),
);
export type RunTranscriptQuery = z.input<typeof RunTranscriptQuery>;

export const RunTranscript = named(
  'RunTranscript',
  z.object({
    run_id: Ulid,
    format: z.enum(['normalized', 'raw']),
    items: z.array(
      z.union([
        z.object({ seq: z.int(), at: Timestamp, events: z.array(z.looseObject({ kind: z.string() })) }),
        z.object({ seq: z.int(), at: Timestamp, line: z.string() }),
      ]),
    ),
    /** Highest seq stored so far (grows while the run is live). */
    last_seq: z.int(),
    /** `after_seq` of the next page; null when everything stored so far was returned. */
    next_after_seq: z.int().nullable(),
  }),
);
export type RunTranscript = z.infer<typeof RunTranscript>;
