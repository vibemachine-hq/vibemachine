import { z } from 'zod';
import { ROLES } from '../constants.js';
import { SideMode, Timestamp } from './common.js';
import { named } from './registry.js';
import { PauseState } from './pause-point.js';

export const Health = named(
  'Health',
  z.object({
    status: z.enum(['ok', 'degraded']),
    role: z.enum(ROLES),
    uptime_s: z.number().min(0),
    /**
     * Build id of the web UI this master serves (`build-id.json` of the web build, task VM-343); null = no built UI.
     * An open page compares it with its own and reloads itself when they differ.
     */
    web_build: z.string().nullable().optional(),
  }),
);
export type Health = z.infer<typeof Health>;

export const VersionInfo = named(
  'VersionInfo',
  z.object({
    version: z.string(),
    /**
     * The build identity (task VM-533): `<version>+<short sha>` (`-dirty` for a dirty tree), `<version>+unknown`
     * without a build stamp.
     */
    build: z.string().optional(),
    /** Master ⇄ node protocol version. */
    protocol: z.int(),
    api: z.string(),
    /** Build stamp of the master (task 371); null when it runs from sources. */
    commit: z.string().nullable(),
    /** The build had uncommitted changes. */
    dirty: z.boolean().nullable(),
    built_at: Timestamp.nullable(),
    /** Image the master runs from (`VIBEM_IMAGE`, e.g. `vibemachine:deploy-<sha>`). */
    image: z.string().nullable(),
    /** Seconds since the master started. */
    uptime_s: z.int().min(0),
  }),
);
export type VersionInfo = z.infer<typeof VersionInfo>;

/**
 * The master's data dir (task VM-26, owner-only `GET /system/storage`): its path, the size of everything under it
 * (measured on demand, cached for 10 minutes, capped: `truncated` = the walk stopped early and `bytes` is a lower bound)
 * and the free space of its filesystem. Not part of the public `/version`.
 */
export const MasterStorage = named(
  'MasterStorage',
  z.object({
    data_dir: z.string(),
    bytes: z.number().int().min(0).nullable(),
    files: z.number().int().min(0),
    truncated: z.boolean(),
    measured_at: Timestamp.nullable(),
    /** The filesystem holding the data dir; null when it cannot be read. */
    disk: z.object({ total_bytes: z.number().min(0), free_bytes: z.number().min(0) }).nullable(),
    error: z.string().nullable(),
  }),
);
export type MasterStorage = z.infer<typeof MasterStorage>;

/** The items of Settings › General › Storage and retention (VM-1737), each with the settings that bound it. */
export const STORAGE_USAGE_ITEMS = ['activity', 'history', 'transcripts', 'trash', 'backups', 'workshops'] as const;
export type StorageUsageItemId = (typeof STORAGE_USAGE_ITEMS)[number];

/**
 * What the retention settings keep now (VM-1737, owner-only `GET /system/storage/usage`): per item its size on disk
 * where the master knows it (`bytes`; null = not measured: SQLite without `dbstat`, a dir it cannot read, no data dir)
 * and how many of its things there are (`count`, null = unknown). Sizes come from the database statistics (tables) and
 * cached walks of the transcripts and backup dirs, so a visit does not walk the disk each time.
 */
export const StorageUsage = named(
  'StorageUsage',
  z.object({
    items: z.array(
      z.object({
        id: z.enum(STORAGE_USAGE_ITEMS),
        /** Config keys (or patterns, `history.retention_days.*`) whose rows show this item's use. */
        settings: z.array(z.string()),
        bytes: z.number().int().min(0).nullable(),
        count: z.number().int().min(0).nullable(),
        /** What `count` counts, singular (`entry`, `version`, `file`, `project`, `backup`, `workshop`). */
        noun: z.string(),
        /** A short extra line (`2 dormant, 1 archived`, `size is a lower bound`); null = none. */
        note: z.string().nullable(),
      }),
    ),
    /** When the sizes were measured (the oldest of its sources); null = nothing measured. */
    measured_at: Timestamp.nullable(),
  }),
);
export type StorageUsage = z.infer<typeof StorageUsage>;

/** One git operation of the master's git proxy (task VM-857): a pack transfer holding a slot or waiting for one. */
export const GitProxyOperation = named(
  'GitProxyOperation',
  z.object({
    id: z.number().int(),
    run_id: z.string(),
    project: z.string(),
    repo: z.string(),
    service: z.enum(['upload-pack', 'receive-pack']),
    state: z.enum(['active', 'queued']),
    /** When it got its slot (`active`) or started waiting (`queued`). */
    since: Timestamp,
    seconds: z.number().int().min(0),
    /** Bytes sent to the run (packs of a clone/fetch) and taken from it (negotiation, pushed packs). */
    bytes_down: z.number().int().min(0),
    bytes_up: z.number().int().min(0),
  }),
);
export type GitProxyOperation = z.infer<typeof GitProxyOperation>;

/**
 * Load of the master's git proxy (task VM-857, owner + global controller `GET /system/git-proxy`): the limits in force
 * (config `git.proxy_*`), operations holding a slot and waiting for one, peaks, counters and bytes since the master
 * started.
 */
export const GitProxyStats = named(
  'GitProxyStats',
  z.object({
    limits: z.object({
      max_active: z.number().int(),
      max_queued: z.number().int(),
      queue_wait_s: z.number().int(),
      op_timeout_min: z.number().int(),
    }),
    active: z.number().int().min(0),
    queued: z.number().int().min(0),
    peak_active: z.number().int().min(0),
    peak_queued: z.number().int().min(0),
    /** How long the last admitted operation waited and the longest wait (ms). */
    wait_ms: z.object({ last: z.number().min(0), max: z.number().min(0) }),
    bytes_down: z.number().min(0),
    bytes_up: z.number().min(0),
    totals: z.object({
      /** Finished normally. */
      served: z.number().int().min(0),
      /** Failed upstream or the client went away while it ran. */
      errors: z.number().int().min(0),
      /** Had to wait for a slot. */
      queued: z.number().int().min(0),
      /** Refused at once: the queue was full. */
      rejected_full: z.number().int().min(0),
      /** Waited longer than `git.proxy_queue_wait_s`. */
      wait_timeouts: z.number().int().min(0),
      /** Ended by `git.proxy_op_timeout_min`. */
      op_timeouts: z.number().int().min(0),
      /** The client went away while waiting. */
      aborted_waiting: z.number().int().min(0),
    }),
    /** Counters are since this time (the master's start). */
    since: Timestamp,
    /** Active ones first, then the queue in order. */
    operations: z.array(GitProxyOperation),
  }),
);
export type GitProxyStats = z.infer<typeof GitProxyStats>;

const PreviewHostFields = {
  /** Current suffix of preview origins `<run>-<port>.<suffix>`; null = sandboxed path mode only. */
  suffix: z.string().nullable(),
  /** `config` (preview.host), `env` (VIBEM_PREVIEW_HOST), `default` (<ip>.sslip.io), `off`, `none` (no master IP). */
  source: z.enum(['config', 'env', 'default', 'off', 'none']),
  master_ip: z.string().nullable(),
};

/** `GET /settings/preview` (task 271). */
export const PreviewSettings = named(
  'PreviewSettings',
  z.object(PreviewHostFields),
  'Where per-run preview origins live (decision 47)',
);
export type PreviewSettings = z.infer<typeof PreviewSettings>;

/** `POST /settings/preview/check-dns` (task 271). */
export const PreviewDnsCheck = named(
  'PreviewDnsCheck',
  z.object({
    ...PreviewHostFields,
    host: z.string().nullable(),
    addresses: z.array(z.string()),
    expected: z.array(z.string()),
    ok: z.boolean(),
    message: z.string(),
  }),
  'Whether a random preview host name resolves to the master',
);
export type PreviewDnsCheck = z.infer<typeof PreviewDnsCheck>;

/** Per-project scheduler state (task 530): a work run is active, would start now, has no work, or waits (reason). */
export const SCHEDULER_PROJECT_STATES = ['running', 'ready', 'idle', 'waiting'] as const;
export type SchedulerProjectState = (typeof SCHEDULER_PROJECT_STATES)[number];

/** `GET /scheduler` (task 530): whether the scheduler starts runs, and why each project runs or not. */
export const SchedulerStatus = named(
  'SchedulerStatus',
  z.object({
    /** The scheduler starts runs (setting on and not locked by the environment). */
    enabled: z.boolean(),
    /** Config `cluster.scheduler` (the Settings switch). */
    setting: z.enum(['on', 'off']),
    /** The env variable that locks it off (`VIBEM_SCHEDULER_LOCK`), else null. */
    locked_by: z.string().nullable(),
    /** Why nothing starts for any project (off, locked, no node), else null. */
    reason: z.string().nullable(),
    projects: z.array(
      z.object({
        project_id: z.string(),
        slug: z.string(),
        state: z.enum(SCHEDULER_PROJECT_STATES),
        reason: z.string(),
        /**
         * Why the project's runs cannot start, when the owner has to fix it (run limits above every node, no node
         * with the required labels/devices, no usable account; task VM-117), with the time it started; else absent.
         */
        cannot_start: z.object({ reason: z.string(), since: z.string() }).optional(),
        /** Pending pause points and the one that paused the project (task VM-175); absent when there are none. */
        pause: PauseState.optional(),
        /** The work cycles (VM-1607): `cycle 4 filling 3/10 · cycle 3 testing 6/10`; absent before the first. */
        cycle: z.string().optional(),
        /**
         * Why the chosen mode — or a due test behind a pending merge — waits (VM-506), e.g. "merge waits: test run
         * 3KQ9ZX running", "test waits: merge pending (15 tasks in review)"; absent when nothing waits.
         */
        waits: z.array(z.string()).optional(),
        /**
         * Projects with open lanes (VM-184): per lane (`stream` = its key) and the main stream (`main`), whether its dev
         * run is running, starts on the next pass, has no dev task (and why) or why it waits — the last pass's refusal
         * (e.g. "cannot start: pi: at its run limit (capacity.max_runs 1)"), a pause, `workflow.max_dev_runs`, a test session
         * or merge going first. Also while the project has an active run.
         */
        streams: z
          .array(
            z.object({
              stream: z.string(),
              lane_id: z.string().nullable(),
              state: z.enum(SCHEDULER_PROJECT_STATES),
              reason: z.string(),
            }),
          )
          .optional(),
        /** Active test sessions of the project (task VM-333: several with `workflow.max_merge_test_runs`); absent at 0. */
        test_sessions: z.number().int().nonnegative().optional(),
        /**
         * The side slots (VM-112, task VM-224): per enabled side mode (`research`) whether its runs are active, would
         * start on the next pass, have nothing to do or why they wait — independent of the work slot above. Absent when
         * the project enables no side mode.
         */
        side: z
          .array(
            z.object({
              mode: SideMode,
              state: z.enum(SCHEDULER_PROJECT_STATES),
              reason: z.string(),
              /** Active runs of the mode in the project. */
              runs: z.number().int().nonnegative(),
              /**
               * Task VM-770: why no node can run the mode at all (`no node allows design runs`), with the task types
               * that go to it — the board marks ready tasks of those types; absent when a node could.
               */
              nowhere: z.object({ reason: z.string(), types: z.array(z.string()) }).optional(),
            }),
          )
          .optional(),
      }),
    ),
  }),
);
export type SchedulerStatus = z.infer<typeof SchedulerStatus>;

/** A native release bundle the master serves (SPEC §3.4, task VM-590). */
export const NativeBundle = named(
  'NativeBundle',
  z.object({
    /** `vibemachine-<version>-linux-<arch>.tar.gz`; download: `GET /native-bundles/<file>`. */
    file: z.string(),
    version: z.string(),
    arch: z.string(),
    /** From the `.sha256` beside the file. */
    sha256: z.string(),
    bytes: z.int().min(0),
    modified_at: Timestamp,
    /** The bundle carries the master's own build (`build` of `GET /version`). */
    master_build: z.boolean(),
  }),
);
export type NativeBundle = z.infer<typeof NativeBundle>;
