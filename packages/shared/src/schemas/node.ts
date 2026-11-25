import { z } from 'zod';
import { NonEmptyString, StringMap, Timestamp, Ulid, Version } from './common.js';
import { Device } from './device.js';
import { named } from './registry.js';

/** SPEC §4.7 */
export const NODE_STATUSES = ['ready', 'cordoned', 'draining', 'unreachable'] as const;
export const NodeStatus = named('NodeStatus', z.enum(NODE_STATUSES));
export type NodeStatus = z.infer<typeof NodeStatus>;

export const NodeCapacity = named(
  'NodeCapacity',
  z.object({
    max_runs: z.int().min(0),
    min_free_ram_mb: z.int().min(0),
    max_temp_c: z.number(),
    cpu_limit: z.number().positive(),
    mem_limit_mb: z.int().min(0),
  }),
);
export type NodeCapacity = z.infer<typeof NodeCapacity>;

/**
 * Last heartbeat (SPEC §3.3). The node protocol is specified in detail later; known fields are typed, unknown
 * fields are kept.
 */
export const NodeHeartbeat = named(
  'NodeHeartbeat',
  z.looseObject({
    at: Timestamp.optional(),
    cpu: z.number().optional(),
    load: z.array(z.number()).optional(),
    ram: z.object({ total_mb: z.number(), free_mb: z.number() }).optional(),
    disk: z.object({ total_mb: z.number(), free_mb: z.number() }).optional(),
    temperature: z.number().nullable().optional(),
    throttling: z.string().nullable().optional(),
    running_runs: z.array(z.string()).optional(),
    docker_ok: z.boolean().optional(),
    clis: z.record(z.string(), z.string()).optional(),
    accounts: z.array(z.string()).optional(),
  }),
);
export type NodeHeartbeat = z.infer<typeof NodeHeartbeat>;

export const Node = named(
  'Node',
  z.object({
    id: Ulid,
    version: Version,
    name: NonEmptyString,
    arch: z.string(),
    status: NodeStatus,
    labels: StringMap,
    /** `key=value:effect` strings. */
    taints: z.array(z.string()),
    capacity: NodeCapacity,
    /** e.g. `Mon-Fri 09:00-18:00`. */
    work_windows: z.array(z.string()),
    last_heartbeat: NodeHeartbeat.nullable(),
    /** VibeMachine software version of the node agent (the entity `version` is the concurrency counter). */
    vibem_version: z.string(),
    devices: z.array(Device),
  }),
  'A machine that executes runs (SPEC §4.7)',
);
export type Node = z.infer<typeof Node>;

/** `PATCH /nodes/:id` */
export const NodePatch = named(
  'NodePatch',
  z
    .object({
      name: NonEmptyString,
      labels: StringMap,
      taints: z.array(z.string()),
      capacity: NodeCapacity.partial(),
      work_windows: z.array(z.string()),
    })
    .partial(),
);
export type NodePatch = z.input<typeof NodePatch>;
