/**
 * The Usage page's node section (task VM-1011, SPEC §17.8): per node its CPU, memory used vs reserved by runs, disk
 * and the runs on it over 24 h / 7 d / 30 d. Used values come from the node resource history (`node_samples`, 15-minute
 * buckets, VM-310); reserved memory and the run counts from the runs placed on the node (their start, end and memory
 * request) — so the gap between what placement reserves and what the node really uses shows (VM-947).
 */
import { z } from 'zod';
import { Timestamp, Ulid } from './common.js';
import { named } from './registry.js';
import { RunMode, RunStatus } from './run.js';
import { NodeStatus } from './node.js';

export const NODE_USAGE_RANGES = ['24h', '7d', '30d'] as const;
export type NodeUsageRange = (typeof NODE_USAGE_RANGES)[number];

export const NodeUsageQuery = named(
  'NodeUsageQuery',
  z.object({
    range: z.enum(NODE_USAGE_RANGES).default('24h'),
    /** A custom period instead of the range (VM-1012); `until` defaults to now. */
    since: z.iso.datetime().optional(),
    until: z.iso.datetime().optional(),
  }),
);
export type NodeUsageQuery = z.input<typeof NodeUsageQuery>;

/** One bucket of a node (null = no heartbeat of the bucket reported the value). */
export const NodeUsageSample = named(
  'NodeUsageSample',
  z.object({
    /** Bucket start. */
    at: Timestamp,
    /** Average / highest CPU use, % of the whole node. */
    cpu_pct: z.number().nullable(),
    cpu_max_pct: z.number().nullable(),
    /** Average / highest used memory (total − free), MB; total as last reported. */
    memory_used_mb: z.number().nullable(),
    memory_max_mb: z.number().nullable(),
    memory_total_mb: z.number().nullable(),
    /**
     * Memory reserved by the runs on the node (their memory request; a run without recorded resources counts 0), MB:
     * time-weighted average over the bucket and the highest at any moment in it.
     */
    reserved_mb: z.number(),
    reserved_max_mb: z.number(),
    /** Average used disk, MB; total as last reported. */
    disk_used_mb: z.number().nullable(),
    disk_total_mb: z.number().nullable(),
    /** Runs active at some point in the bucket, and the most running at once. */
    runs: z.int().min(0),
    runs_max: z.int().min(0),
  }),
);
export type NodeUsageSample = z.infer<typeof NodeUsageSample>;

/** A run placed on a node in the range (what the hover lists). */
export const NodeUsageRun = named(
  'NodeUsageRun',
  z.object({
    id: Ulid,
    node_id: Ulid,
    project_id: Ulid,
    mode: RunMode,
    status: RunStatus,
    /** Key of the run's first task, null without one. */
    task_key: z.string().nullable(),
    task_count: z.int().min(0),
    started_at: Timestamp,
    /** Null while it runs. */
    ended_at: Timestamp.nullable(),
    /** Memory request, MB (null: no recorded resources). */
    memory_mb: z.number().nullable(),
  }),
);
export type NodeUsageRun = z.infer<typeof NodeUsageRun>;

export const NodeUsage = named(
  'NodeUsage',
  z.object({
    id: Ulid,
    name: z.string(),
    status: NodeStatus,
    /** Buckets with a heartbeat or a run, oldest first. */
    samples: z.array(NodeUsageSample),
  }),
);
export type NodeUsage = z.infer<typeof NodeUsage>;

export const NodeUsageReport = named(
  'NodeUsageReport',
  z.object({
    /** `custom` = a `since`/`until` period (VM-1012). */
    range: z.enum([...NODE_USAGE_RANGES, 'custom']),
    since: Timestamp,
    until: Timestamp,
    /** Bucket length (s): 15 min up to 2 days, 1 h up to 10, 4 h up to 45, else 1 day. */
    step_s: z.int(),
    nodes: z.array(NodeUsage),
    /** Runs placed on the nodes in the range, newest first (at most {@link NODE_USAGE_MAX_RUNS}). */
    runs: z.array(NodeUsageRun),
    /** More runs than listed were active (the counts and reserved memory still include them). */
    runs_truncated: z.boolean(),
  }),
);
export type NodeUsageReport = z.infer<typeof NodeUsageReport>;

/** Runs listed in a report at most. */
export const NODE_USAGE_MAX_RUNS = 2000;
