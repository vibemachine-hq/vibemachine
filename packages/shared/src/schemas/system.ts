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
        /**
         * Why the chosen mode — or a due test behind a pending merge — waits (VM-506), e.g. "merge waits: test run
         * 3KQ9ZX running", "test waits: merge pending (15 tasks in review)"; absent when nothing waits.
         */
        waits: z.array(z.string()).optional(),
        /**
         * Projects with open lanes (VM-184): per lane (`stream` = its key) and the main stream (`main`), whether its dev
         * run is running, starts on the next pass, has no dev task (and why) or why it waits — the last pass's refusal
         * (e.g. "cannot start: pi: at its run limit (capacity.max_runs 1)"), a pause, `parallel.max_lanes`, a test session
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
        /** Active test sessions of the project (task VM-333: several with `parallel.max_test_sessions`); absent at 0. */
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
