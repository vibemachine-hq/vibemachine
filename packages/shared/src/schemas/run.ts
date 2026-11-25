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
    /** Reasoning tokens (part of `output` for OpenAI models; SPEC §17.8). */
    reasoning: z.int().min(0).optional(),
    /** Model calls (turns). */
    requests: z.int().min(0).optional(),
    /** `cost_usd` was estimated from the price table (the provider reported none). */
    cost_estimated: z.boolean().optional(),
    /**
     * Part of the usage has no known cost (the provider reported none and the model has no price): `cost_usd` covers
     * only the priced part, clients show "n/a" instead of `$0` (task 223).
     */
    cost_unknown: z.boolean().optional(),
    /** Provider limit windows the usage counted against (e.g. `five_hour`). */
    window_ids: z.array(z.string()).optional(),
  }),
  'Normalised token usage and cost (SPEC §17.8)',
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
    /** The run's container runs as root (config `run_as`; task 139). */
    as_root: z.boolean(),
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

/** `GET /usage` (task 157): usage time series from 1-minute buckets. */
export const UsageQuery = named(
  'UsageQuery',
  z.object({
    project: z.string().optional(),
    account: z.string().optional(),
    provider: Provider.optional(),
    model: z.string().optional(),
    /** ISO time or a duration back from now (`24h`, `7d`, `90m`); default 24h. */
    since: z.string().optional(),
    until: z.string().optional(),
    /** Bucket size of the series (default hour). */
    by: z.enum(['minute', 'hour', 'day']).optional(),
  }),
);
export type UsageQuery = z.input<typeof UsageQuery>;

const UsageCounters = z.object({
  input: z.int(),
  output: z.int(),
  cache_read: z.int(),
  cache_write: z.int(),
  reasoning: z.int(),
  requests: z.int(),
  /** Sum of the known costs; usage records without a known cost are counted in `unpriced` instead. */
  cost_usd: z.number(),
  /** Usage records whose cost is unknown (no provider cost, no price in the table; task 223). */
  unpriced: z.int(),
});

export const UsageReport = named(
  'UsageReport',
  z.object({
    since: Timestamp,
    until: Timestamp,
    by: z.enum(['minute', 'hour', 'day']),
    /** One point per bucket × provider × model (oldest first). */
    series: z.array(UsageCounters.extend({ bucket: Timestamp, provider: Provider, model: z.string() })),
    totals: UsageCounters,
  }),
);
export type UsageReport = z.infer<typeof UsageReport>;

// ── Live run monitor (SPEC §17.29, task 183) ───────────────────────────────

/** What a node sees of a run right now (`run.monitor` over the node channel). */
export const RunMonitorSnapshot = named(
  'RunMonitorSnapshot',
  z.object({
    run_id: Ulid,
    collected_at: Timestamp,
    /** The run container; null when it does not exist on the node. */
    container: z
      .object({
        id: z.string(),
        name: z.string(),
        state: z.string(),
        memory_mb: z.number().nullable(),
        memory_limit_mb: z.number().nullable(),
        pids: z.int().nullable(),
      })
      .nullable(),
    /** Processes inside the run (container PID namespace), the monitor's own exec left out. */
    processes: z.array(
      z.object({
        pid: z.int(),
        ppid: z.int(),
        state: z.string(),
        /** Since the previous snapshot (within a minute), else the average over the process lifetime. */
        cpu_pct: z.number(),
        rss_mb: z.number(),
        elapsed_s: z.int(),
        cmd: z.string(),
        /** Left running by the agent in the background (re-parented to the container's init). */
        background: z.boolean(),
      }),
    ),
    /** Listening TCP ports inside the run (preview through the tunnel, §17.10). */
    ports: z.array(z.object({ port: z.int(), address: z.string(), pid: z.int().nullable() })),
    /** Other containers labelled with the run (test stacks, task 180). */
    children: z.array(
      z.object({ id: z.string(), name: z.string(), image: z.string(), state: z.string(), kind: z.string().nullable() }),
    ),
    error: z.string().nullable(),
  }),
);
export type RunMonitorSnapshot = z.infer<typeof RunMonitorSnapshot>;

/** `GET /runs/:id/monitor`: the node's snapshot plus what the transcript says the agent is doing. */
export const RunMonitor = named(
  'RunMonitor',
  RunMonitorSnapshot.extend({
    node_id: Ulid,
    node_name: z.string(),
    status: RunStatus,
    agent: z.object({
      /** The last tool call in the transcript (the one running, or the last finished one). */
      last_tool: z.object({ name: z.string(), at: Timestamp }).nullable(),
      /** Subagent (Task/Agent tool) calls so far. */
      subagent_calls: z.int(),
      last_event_at: Timestamp.nullable(),
    }),
    /** Preview links of `ports` allowed by the project's `preview.ports` (§17.10). */
    previews: z.array(z.object({ port: z.int(), path: z.string() })),
  }),
);
export type RunMonitor = z.infer<typeof RunMonitor>;
