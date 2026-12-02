/**
 * Node resource history (task VM-310, SPEC §15 Metrics "per node: resource history"): the master folds every node
 * heartbeat's CPU, load, memory, disk and temperature into downsampled buckets — `1m` (one per minute, kept 24 h)
 * and `15m` (one per 15 minutes, kept 30 days; {@link NODE_HISTORY_KEEP_MS}) — older buckets are pruned by the `gc` job.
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
