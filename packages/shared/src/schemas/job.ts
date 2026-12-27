/**
 * Jobs — long-running operations (SPEC §17.20). Operations that take longer than a request return `202 {job_id}`;
 * the job runs on the master or (from M2) is dispatched to a node, reports progress and logs, is retried with
 * backoff and can be cancelled or retried by hand.
 */
import { z } from 'zod';
import { listQuery } from '../api/list.js';
import { JsonObject, Timestamp, Ulid, Version } from './common.js';
import { named } from './registry.js';
import { BACKUP_PARTS } from '../config/enums.js';

/**
 * Known job kinds; extensions may add more (lower snake case, optionally dotted by area: `node.update`,
 * `docker.prune`, task VM-284).
 */
export const JOB_KINDS = [
  'image_build',
  'mcp_install',
  'gc',
  'export',
  'import',
  'backup',
  'restore',
  'node_update',
  'prune',
  'docker.prune',
  'packages_update',
] as const;
export const JobKind = named(
  'JobKind',
  z
    .string()
    .max(40)
    .regex(/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$/),
  `Job kind, e.g. ${JOB_KINDS.join(', ')}`,
);

export const JOB_STATUSES = ['queued', 'running', 'succeeded', 'failed', 'cancelled'] as const;
export const JobStatus = named('JobStatus', z.enum(JOB_STATUSES));
export type JobStatus = z.infer<typeof JobStatus>;
export const JOB_TERMINAL: readonly JobStatus[] = ['succeeded', 'failed', 'cancelled'];

export const JobScope = named('JobScope', z.enum(['global', 'project', 'node']));
export type JobScope = z.infer<typeof JobScope>;

export const Job = named(
  'Job',
  z.object({
    id: Ulid,
    version: Version,
    kind: JobKind,
    scope: JobScope,
    project_id: Ulid.nullable(),
    node_id: Ulid.nullable(),
    /** Where it executes: the master, or a node (dispatched by the node channel, M2). */
    runs_on: z.enum(['master', 'node']),
    status: JobStatus,
    /** 0–100 and a short message. */
    progress: z.object({ percent: z.number().min(0).max(100), message: z.string() }),
    params: JsonObject,
    result: JsonObject.nullable(),
    error: z.string().nullable(),
    attempts: z.int().min(0),
    max_attempts: z.int().min(1),
    /** Earliest start of the next attempt (backoff after a failure); null = as soon as possible. */
    next_attempt_at: Timestamp.nullable(),
    /** Idempotency key: creating a job with the same kind + key returns the existing job unless it failed/was cancelled. */
    key: z.string().nullable(),
    cancel_requested: z.boolean(),
    created_by: z.string(),
    created_at: Timestamp,
    updated_at: Timestamp,
    started_at: Timestamp.nullable(),
    ended_at: Timestamp.nullable(),
  }),
);
export type Job = z.infer<typeof Job>;

/** One entry of `result.failed` of a job that did the rest of its work (`docker.prune`, `registry.cleanup`). */
export interface JobFailedItem {
  /** What it was, readable. */
  name: string;
  error: string;
}

/**
 * The items a finished job could not handle although it succeeded (VM-3076): `result.failed`, when it is a list of
 * objects with an `error`. Empty for every other job.
 */
export function jobFailedItems(job: { status?: unknown; result?: unknown }): JobFailedItem[] {
  const list = (job.result as { failed?: unknown } | null | undefined)?.failed;
  if (job.status !== 'succeeded' || !Array.isArray(list)) return [];
  const text = (v: unknown) => (typeof v === 'string' && v ? v : null);
  return list.flatMap((i: unknown) => {
    const o = (i ?? {}) as Record<string, unknown>;
    const error = text(o['error']);
    if (!error) return [];
    const at =
      text(o['repository']) && text(o['digest']) ? `${o['repository'] as string}@${o['digest'] as string}` : null;
    const name = text(o['name']) ?? at ?? text(o['target']) ?? 'item';
    return [{ name: text(o['kind']) ? `${o['kind'] as string} ${name}` : name, error }];
  });
}

export const JobLogLine = named(
  'JobLogLine',
  z.object({ seq: z.int().min(1), at: Timestamp, attempt: z.int().min(0), line: z.string() }),
);
export type JobLogLine = z.infer<typeof JobLogLine>;

/** `202 Accepted` body of operations that run as a job. */
export const JobAccepted = named('JobAccepted', z.object({ job_id: Ulid, job: Job }));
export type JobAccepted = z.infer<typeof JobAccepted>;

/** `POST /updates/apply` (task VM-486): the tool_update jobs "Update all" queued (or found active). */
export const UpdatesApplied = named('UpdatesApplied', z.object({ jobs: z.array(Job) }));
export type UpdatesApplied = z.infer<typeof UpdatesApplied>;

/**
 * `GET /updates/tools` (task VM-1266): the held tool updates (policy `notify`) the newest check of each node found,
 * one item per tool and offered version with the nodes it would update; skipped versions (`tools.skip`) are left out.
 */
export const HeldToolUpdates = named(
  'HeldToolUpdates',
  z.object({
    items: z.array(
      z.object({
        tool: z.string(),
        latest: z.string(),
        nodes: z.array(z.object({ node_id: z.string(), node_name: z.string(), current: z.string() })),
        /** The newest check that offered it. */
        checked_at: Timestamp,
      }),
    ),
  }),
);
export type HeldToolUpdates = z.infer<typeof HeldToolUpdates>;

/** `POST /nodes/:id/packages/update` and `POST /nodes/packages/update` (task VM-489): which steps run (default both). */
export const PackagesUpdateRequest = named(
  'PackagesUpdateRequest',
  z
    .object({
      /** Catalog tools to their latest versions (smoke-tested; policy `manual` tools stay). */
      tools: z.boolean().default(true),
      /** Shared and project Nix profiles converge to the cluster's nixpkgs revision. */
      nix: z.boolean().default(true),
    })
    .strict()
    .refine((b) => b.tools || b.nix, { message: 'choose tools, nix or both' }),
);
export type PackagesUpdateRequest = z.infer<typeof PackagesUpdateRequest>;

/** The result of a `packages_update` job (task VM-489): what each step did, and the OS updates the node reports. */
export const PackagesUpdateResult = named(
  'PackagesUpdateResult',
  z.object({
    node_id: Ulid,
    node_name: z.string(),
    tools: z.object({
      ran: z.boolean(),
      updated: z.array(z.object({ name: z.string(), from: z.string().nullable(), to: z.string() })),
      failed: z.array(z.object({ name: z.string(), latest: z.string().nullable(), error: z.string() })),
      up_to_date: z.array(z.string()),
      skipped: z.array(z.string()),
      error: z.string().nullable(),
    }),
    nix: z.object({
      ran: z.boolean(),
      revision: z.string().nullable(),
      installed: z.array(z.string()),
      removed: z.array(z.string()),
      failed: z.array(z.object({ attr: z.string(), error: z.string() })),
      nothing: z.boolean(),
      error: z.string().nullable(),
    }),
    os: z.object({
      pending: z.int().nullable(),
      security: z.int(),
      packages: z.array(z.string()),
      reboot_required: z.boolean().nullable(),
    }),
  }),
);
export type PackagesUpdateResult = z.infer<typeof PackagesUpdateResult>;

/** `GET /jobs/stats` (VM-2537): the project of `GET /jobs`, and since when failures are counted. */
export const JobStatsQuery = named(
  'JobStatsQuery',
  z.object({
    project: z.string().optional(),
    /** `failed_since` counts the jobs that failed at or after this time; absent = every failed job. */
    since: z.iso.datetime().optional(),
  }),
);
export type JobStatsQuery = z.infer<typeof JobStatsQuery>;

/** Counts of all jobs the caller may list, whatever the page size of a list (VM-2537). */
export const JobStats = named(
  'JobStats',
  z.object({
    total: z.int(),
    by_status: z.object({
      queued: z.int(),
      running: z.int(),
      succeeded: z.int(),
      failed: z.int(),
      cancelled: z.int(),
    }),
    /** Every kind with a job, by name. */
    kinds: z.array(z.object({ kind: JobKind, total: z.int() })),
    failed_since: z.int(),
  }),
);
export type JobStats = z.infer<typeof JobStats>;

export const JobListQuery = listQuery(
  {
    kind: 'string',
    scope: 'enum',
    project_id: 'string',
    node_id: 'string',
    runs_on: 'enum',
    status: 'enum',
    key: 'string',
    attempts: 'number',
    created_by: 'string',
    created_at: 'time',
    started_at: 'time',
    ended_at: 'time',
  },
  {
    /** Shorthands. */
    status: JobStatus.optional(),
    kind: JobKind.optional(),
    project: z.string().optional(),
    /** Jobs about one repo (its id, `params.repo_id`) and, of its `mirror_push` jobs, one mirror's (VM-2696). */
    repo: z.string().max(100).optional(),
    mirror: z.string().max(200).optional(),
  },
);

export const JobLogQuery = listQuery({ seq: 'number', attempt: 'number', line: 'string', at: 'time' });

/** `POST /system/gc` */
export const GcRequest = named(
  'GcRequest',
  z.object({
    /** Dedupe key: a second request with the same key returns the same job (default: one gc at a time). */
    key: z.string().min(1).max(100).optional(),
  }),
);
export type GcRequest = z.input<typeof GcRequest>;

/** `POST /nodes/:id/prune`, `POST /projects/:id/prune` (SPEC §17.28, task 247). */
export const PruneRequest = named(
  'PruneRequest',
  z.object({
    /** Stopped managed containers (not of active runs); default true. */
    containers: z.boolean().optional(),
    /** Managed images without containers, except the newest of each project; default true. */
    images: z.boolean().optional(),
    /** Managed volumes of throwaway kinds (test stacks, MCP installs, jobs, browsers); default false. */
    volumes: z.boolean().optional(),
    /** List only (default true): the job log and result say what would be removed. */
    dry_run: z.boolean().optional(),
    /** Only objects created more than this many days ago (VM-1019; volumes without a creation time stay). */
    older_than_days: z.int().min(1).max(3650).optional(),
    /**
     * Only these of the planned objects (container/image ids, volume names; VM-1019): the owner's selection from a
     * preview. The plan is made again from a fresh inventory, so an object that is no longer prunable stays.
     */
    only: z.array(z.string().min(1).max(512)).min(1).max(1000).optional(),
    /** Project prune: the node (default the only node with objects of the project). */
    node: z.string().min(1).max(200).optional(),
  }),
);
export type PruneRequest = z.infer<typeof PruneRequest>;

export { BACKUP_PARTS };
export const BackupPartId = z.enum(BACKUP_PARTS);
export type BackupPartId = z.infer<typeof BackupPartId>;

/** Built-in git repo names (`git/repos/<name>.git`). */
const BackupRepoName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/, 'a built-in git repo name');

/** `POST /backup` (SPEC §15, task VM-6). */
export const BackupRequest = named(
  'BackupRequest',
  z.object({
    /** Dedupe key: a second request with the same key returns the same job (default: one backup at a time). */
    key: z.string().min(1).max(100).optional(),
    /** Parts to back up (VM-1530); absent = the scheduled selection (`backups.parts`, else every part by the settings). */
    parts: z
      .array(BackupPartId)
      .min(1)
      .max(BACKUP_PARTS.length)
      .refine((a) => new Set(a).size === a.length, 'parts must be unique')
      .optional(),
    /** Only these built-in git repos (needs `git` in `parts`); absent = all. */
    repos: z.array(BackupRepoName).min(1).max(1000).optional(),
  }),
);
export type BackupRequest = z.input<typeof BackupRequest>;

/** One complete backup in the backup directory (`GET /backups`). */
export const Backup = named(
  'Backup',
  z.object({
    name: z.string(),
    /** Directory as the master sees it (`vibem-master restore <path>`). */
    path: z.string(),
    created_at: z.string(),
    bytes: z.number().int(),
    /** Migrations applied to the backed-up database. */
    migrations: z.number().int(),
    vibem_version: z.string(),
    /** `manual` (API/CLI), `scheduled` or `admin` (local `vibem-master backup`). */
    trigger: z.string(),
    /**
     * `included`: the vault key is in the backup; `external`: it comes from the environment (keep it yourself);
     * `excluded`: left out on request (VM-1530); `none`: the master has no key file.
     */
    vault_key: z.enum(['included', 'external', 'excluded', 'none']),
    /** The parts the backup holds (VM-1530: part ids; older backups' data dir paths are mapped to them). */
    parts: z.array(BackupPartId),
    /** Size of each part held. */
    sizes: z.array(z.object({ part: BackupPartId, files: z.number().int(), bytes: z.number().int() })),
    /** The built-in git repos held when only some were chosen; null = all (or no `git`). */
    repos: z.array(z.string()).nullable(),
    /** Holds the vault key: whoever has the backup can read every secret in it. */
    sensitive: z.boolean(),
  }),
);
export type Backup = z.infer<typeof Backup>;

/** `GET /backups/estimate`: what each part would take now (VM-1530). */
export const BackupEstimate = named(
  'BackupEstimate',
  z.object({
    parts: z.array(
      z.object({
        part: BackupPartId,
        files: z.number().int(),
        bytes: z.number().int(),
        /** false: nothing to back up for it here (no key file, no registry, …). */
        available: z.boolean(),
        /** In the scheduled selection (`backups.parts`, else the settings). */
        scheduled: z.boolean(),
      }),
    ),
    /** Built-in git repos with their size, for a pick of repos. */
    repos: z.array(z.object({ name: z.string(), bytes: z.number().int() })),
  }),
);
export type BackupEstimate = z.infer<typeof BackupEstimate>;

/** `:name` of a backup (`vibem-backup-<UTC stamp>`). */
export const BackupNameParams = z.object({ name: z.string().regex(/^vibem-backup-\d{8}T\d{6}(\d{3})?Z$/) });

/** `GET /backups`: backups newest first and the backup settings in effect. */
export const BackupList = named(
  'BackupList',
  z.object({
    /** The backup directory; null when the master has no data dir (in-memory database). */
    dir: z.string().nullable(),
    interval_hours: z.number().int().nullable(),
    keep: z.number().int(),
    items: z.array(Backup),
  }),
);
export type BackupList = z.infer<typeof BackupList>;
