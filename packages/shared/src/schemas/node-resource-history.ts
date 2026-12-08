/**
 * Node resource history (task VM-310, SPEC §15 Metrics "per node: resource history"): the master folds every node
 * heartbeat's CPU, load, memory, disk, temperature and the agent's own memory (VM-687) into downsampled buckets —
 * `1m` (one per minute, kept 24 h) and `15m` (one per 15 minutes, kept 30 days; {@link NODE_HISTORY_KEEP_MS}) — older buckets are pruned by the `gc` job.
 */
import { z } from 'zod';
import { Timestamp, Ulid } from './common.js';
import { named } from './registry.js';
import { NODE_HISTORY_RESOLUTIONS } from './node-resource-history-rules.js';

export * from './node-resource-history-rules.js';

/** `GET /nodes/:id/history` */
export const NodeHistoryQuery = named(
  'NodeHistoryQuery',
  z.object({
    /** Start of the range (default: 24 h ago). */
    since: Timestamp.optional(),
    /** Bucket size; default `1m` when `since` lies within the last 24 h, else `15m`. */
    by: z.enum(NODE_HISTORY_RESOLUTIONS).optional(),
  }),
);
export type NodeHistoryQuery = z.input<typeof NodeHistoryQuery>;

/** One bucket: averages of the heartbeats received in it (null = no heartbeat reported that value). */
export const NodeHistorySample = named(
  'NodeHistorySample',
  z.object({
    /** Bucket start. */
    at: Timestamp,
    /** Heartbeats folded into the bucket. */
    heartbeats: z.int().min(0),
    /** Average / highest CPU use, % of the whole node. */
    cpu_pct: z.number().nullable(),
    cpu_max_pct: z.number().nullable(),
    /** Average 1-minute load. */
    load1: z.number().nullable(),
    /** Average / highest used memory (total − free), MB; total as last reported. */
    memory_used_mb: z.number().nullable(),
    memory_max_mb: z.number().nullable(),
    memory_total_mb: z.number().nullable(),
    /** Average used disk (total − free), MB; total as last reported. */
    disk_used_mb: z.number().nullable(),
    disk_total_mb: z.number().nullable(),
    /** Highest temperature, °C. */
    temperature_max: z.number().nullable(),
    /**
     * The node agent's own memory (task VM-687, from the heartbeat's `agent_memory`; the master's process and
     * container too when `agent_with_master`): average / highest RSS, average / highest V8 heap in use and the heap
     * limit as last reported, average / highest cgroup working set (`used_mb`: anon, shmem, unreclaimable kernel
     * memory — what the kernel cannot reclaim), average file cache and the cgroup limit as last reported. All MB; null
     * when no heartbeat of the bucket reported it (older nodes, no cgroup v2, no limit).
     */
    agent_rss_mb: z.number().nullable(),
    agent_rss_max_mb: z.number().nullable(),
    agent_heap_used_mb: z.number().nullable(),
    agent_heap_max_mb: z.number().nullable(),
    agent_heap_limit_mb: z.number().nullable(),
    /** Average live V8 heap after the last major GC (task VM-726): garbage excluded, the leak signal. */
    agent_heap_live_mb: z.number().nullable(),
    agent_used_mb: z.number().nullable(),
    agent_used_max_mb: z.number().nullable(),
    agent_file_mb: z.number().nullable(),
    agent_limit_mb: z.number().nullable(),
    /** The agent shares the master's process and container (`VIBEM_ROLE=master+node`), as last reported. */
    agent_with_master: z.boolean(),
  }),
);
export type NodeHistorySample = z.infer<typeof NodeHistorySample>;

/** Response of `GET /nodes/:id/history`: the buckets since `since`, oldest first (buckets without heartbeats absent). */
export const NodeHistory = named(
  'NodeHistory',
  z.object({
    node_id: Ulid,
    by: z.enum(NODE_HISTORY_RESOLUTIONS),
    /** Bucket length, seconds. */
    step_s: z.int(),
    since: Timestamp,
    samples: z.array(NodeHistorySample),
  }),
);
export type NodeHistory = z.infer<typeof NodeHistory>;

/**
 * One bucket of the master's own memory (task VM-723): the master samples its process every 15 s into the same `1m` /
 * `15m` buckets and retention as the node history, so a master that runs without an in-process node (native install,
 * nodes joined separately) has its memory in history too. Average / highest RSS, average / highest V8 heap in use, the
 * heap limit as last sampled, the average live heap after the last major GC, average / highest cgroup working set
 * (`used_mb`: what the kernel cannot reclaim), average file cache and the cgroup limit as last sampled. All MB; null
 * when no sample of the bucket had it (no cgroup v2, no limit, no major GC yet).
 */
export const MasterHistorySample = named(
  'MasterHistorySample',
  z.object({
    at: Timestamp,
    /** Samples folded into the bucket. */
    samples: z.int().min(0),
    rss_mb: z.number().nullable(),
    rss_max_mb: z.number().nullable(),
    heap_used_mb: z.number().nullable(),
    heap_max_mb: z.number().nullable(),
    heap_limit_mb: z.number().nullable(),
    heap_live_mb: z.number().nullable(),
    used_mb: z.number().nullable(),
    used_max_mb: z.number().nullable(),
    file_mb: z.number().nullable(),
    limit_mb: z.number().nullable(),
    /** The master hosts the in-process node (`VIBEM_ROLE=master+node`), as last sampled: its memory is included. */
    with_node: z.boolean(),
    /**
     * Event-loop delay, ms (VM-892): the average of each sample's p50 and p99 over its 15 s window, and the highest p99.
     * Null for buckets before VM-892.
     */
    loop_p50_ms: z.number().nullable(),
    loop_p99_ms: z.number().nullable(),
    loop_p99_max_ms: z.number().nullable(),
    /** Active handles and requests of the master process (sockets, timers, files): average and highest. */
    handles: z.number().nullable(),
    handles_max: z.int().nullable(),
  }),
);
export type MasterHistorySample = z.infer<typeof MasterHistorySample>;

/** Response of `GET /system/history`: the master's memory buckets since `since`, oldest first. */
export const MasterHistory = named(
  'MasterHistory',
  z.object({
    by: z.enum(NODE_HISTORY_RESOLUTIONS),
    /** Bucket length, seconds. */
    step_s: z.int(),
    since: Timestamp,
    samples: z.array(MasterHistorySample),
  }),
);
export type MasterHistory = z.infer<typeof MasterHistory>;
