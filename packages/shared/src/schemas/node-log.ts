/**
 * The node agent's own log (task VM-470, SPEC §17.43): the node keeps a rolling buffer of its log lines (the
 * `vibem-node` container's / service's stderr), ships it on `hello` and the new lines with heartbeats; the master keeps
 * the last {@link NODE_LOG_KEEP_LINES} lines / {@link NODE_LOG_KEEP_MS} per node, secrets redacted, so a disconnected
 * or cordoned node still shows what it said last. A connected node of protocol ≥ {@link NODE_LOG_PROTOCOL} with the
 * `node_log` capability is followed live (`logs.open` with `source: node`).
 */
import { z } from 'zod';
import { Timestamp, Ulid } from './common.js';
import { named } from './registry.js';
import { MASTER_LOG_KEEP_LINES, NODE_LOG_KEEP_LINES, NODE_LOG_LEVELS, NODE_LOG_LINE_MAX } from './node-log-rules.js';

export * from './node-log-rules.js';

export const NodeLogLevel = z.enum(NODE_LOG_LEVELS);
export type NodeLogLevel = z.infer<typeof NodeLogLevel>;

/** One line of the node's log; `seq` counts from 1 per node process (`boot`). */
export const NodeLogLine = named(
  'NodeLogLine',
  z.object({
    seq: z.int().min(1),
    at: Timestamp,
    level: NodeLogLevel,
    text: z.string().max(NODE_LOG_LINE_MAX),
  }),
);
export type NodeLogLine = z.infer<typeof NodeLogLine>;

/**
 * Log lines as the node ships them: on `hello` its whole buffer, with a heartbeat the lines since the last one. `boot`
 * identifies the node process; the master stores a `(boot, seq)` once.
 */
export const NodeLogBatch = z.object({
  boot: z.string().min(1).max(64),
  lines: z.array(NodeLogLine).max(NODE_LOG_KEEP_LINES),
});
export type NodeLogBatch = z.infer<typeof NodeLogBatch>;

/** `GET /nodes/:id/logs` */
export const NodeLogsQuery = named(
  'NodeLogsQuery',
  z.object({
    /** Last lines only (default 200, at most 500). */
    tail: z.coerce.number().int().min(1).max(NODE_LOG_KEEP_LINES).optional(),
    /** Only lines of this level or worse (`warn` = warnings and errors). */
    level: NodeLogLevel.optional(),
    /**
     * `true`: stream NDJSON `NodeLogLine`s (the last `tail` lines, then new ones) from the connected node until the
     * client disconnects (node protocol ≥ 36 with the `node_log` capability), instead of the stored buffer.
     */
    follow: z.enum(['true', 'false']).optional(),
  }),
);
export type NodeLogsQuery = z.input<typeof NodeLogsQuery>;

/** Response of `GET /nodes/:id/logs`: the lines the master kept, oldest first. */
export const NodeLogs = named(
  'NodeLogs',
  z.object({
    node_id: Ulid,
    node_name: z.string(),
    lines: z.array(NodeLogLine),
    /** The node is connected now. */
    connected: z.boolean(),
    /** The node can be followed live (`follow=true`) now. */
    live: z.boolean(),
    /** Why it cannot be followed (not connected, older protocol); null when `live`. */
    live_reason: z.string().nullable(),
    /** When the master last received lines from the node; null = never. */
    received_at: Timestamp.nullable(),
  }),
);
export type NodeLogs = z.infer<typeof NodeLogs>;

/** `GET /system/logs` (VM-892). */
export const MasterLogsQuery = named(
  'MasterLogsQuery',
  z.object({
    /** Last lines only (default 200, at most 1000). */
    tail: z.coerce.number().int().min(1).max(MASTER_LOG_KEEP_LINES).optional(),
    /** Only lines of this level or worse (`warn` = warnings and errors). */
    level: NodeLogLevel.optional(),
    /** `true`: stream NDJSON `NodeLogLine`s (the last `tail` lines, then new ones) until the client disconnects. */
    follow: z.enum(['true', 'false']).optional(),
  }),
);
export type MasterLogsQuery = z.input<typeof MasterLogsQuery>;

/** Response of `GET /system/logs`: the master's recent log lines, oldest first, secrets redacted. */
export const MasterLogs = named(
  'MasterLogs',
  z.object({
    lines: z.array(NodeLogLine),
    /** Lines the master keeps in memory (since its start). */
    keep: z.int(),
  }),
);
export type MasterLogs = z.infer<typeof MasterLogs>;
