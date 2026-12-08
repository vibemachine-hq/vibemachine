import { z } from 'zod';
import { Timestamp, Ulid } from './common.js';
import { named } from './registry.js';
import { PIPELINE_RUN_STATUSES, PipelineRun } from './pipeline.js';

/**
 * Updates of the master itself (task VM-1334, SPEC §17.45.9): the master looks for a newer release on GHCR (config
 * `updates.*`), shows it in Settings › Updates & backups and the Updates inbox item, and "Update now" starts the global
 * self-update pipeline (VM-1025) with `TAG`.
 */
export const MASTER_UPDATE_CHANNELS = ['stable', 'main'] as const;
export type MasterUpdateChannel = (typeof MASTER_UPDATE_CHANNELS)[number];

/** An image tag the self-update pipeline may deploy: `vX.Y.Z`, `sha-<8 hex>`, `main`, `latest`. */
export const MasterImageTag = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9_][A-Za-z0-9_.+-]*$/, 'an image tag (letters, digits, . _ + -)');

/** The newest release of the channel the check found. */
export const MasterRelease = named(
  'MasterRelease',
  z.object({
    /** `0.6.0` (stable) or `main@1a2b3c4d` (main). */
    version: z.string(),
    /** The image tag to deploy: `v0.6.0` or `sha-1a2b3c4d`. */
    tag: z.string(),
    channel: z.enum(MASTER_UPDATE_CHANNELS),
    /** The commit, when known (main: always; stable: from the release, else null). */
    commit: z.string().nullable(),
    published_at: Timestamp.nullable(),
    /** Release notes (Markdown, from the GitHub release; main: the commit messages since the running build). */
    notes: z.string().nullable(),
    /** The release page (or the compare view on main). */
    url: z.string().nullable(),
  }),
);
export type MasterRelease = z.infer<typeof MasterRelease>;

/** How "Update now" updates this master: the global self-update pipeline, if there is one. */
export const MasterUpdateApplyInfo = named(
  'MasterUpdateApplyInfo',
  z.object({
    /** A global pipeline that Update now starts exists and is enabled. */
    configured: z.boolean(),
    /** Its name (`self-update`). */
    pipeline: z.string(),
    pipeline_id: Ulid.nullable(),
    /** Why Update now is not available, when it is not. */
    reason: z.string().nullable(),
    /** How this master was installed (`VIBEM_INSTALL_METHOD`, e.g. `install.sh`), and where. */
    install: z.object({ method: z.string(), dir: z.string().nullable() }).nullable(),
    /** The newest run of that pipeline. */
    run: z
      .object({
        id: Ulid,
        status: z.enum(PIPELINE_RUN_STATUSES),
        tag: z.string().nullable(),
        created_at: Timestamp,
        ended_at: Timestamp.nullable(),
        error: z.string().nullable(),
      })
      .nullable(),
  }),
);
export type MasterUpdateApplyInfo = z.infer<typeof MasterUpdateApplyInfo>;

export const MasterUpdateStatus = named(
  'MasterUpdateStatus',
  z.object({
    /** Config `updates.*` (global). */
    check: z.boolean(),
    channel: z.enum(MASTER_UPDATE_CHANNELS),
    interval_hours: z.int(),
    auto_apply: z.boolean(),
    current: z.object({
      version: z.string(),
      commit: z.string().nullable(),
      /** The running image (`VIBEM_IMAGE`) and its tag, when known. */
      image: z.string().nullable(),
      tag: z.string().nullable(),
    }),
    /** The newest release of the channel at the last check (null before one, or when none was found). */
    latest: MasterRelease.nullable(),
    /** `latest` is newer than the running build. */
    available: z.boolean(),
    checked_at: Timestamp.nullable(),
    /** When the next scheduled check is due (null with the check off). */
    next_check_at: Timestamp.nullable(),
    /** Why the last check failed (it keeps the release found before). */
    error: z.string().nullable(),
    apply: MasterUpdateApplyInfo,
  }),
  'The master update check (task VM-1334): the running build, the newest release of the channel and how to apply it',
);
export type MasterUpdateStatus = z.infer<typeof MasterUpdateStatus>;

export const MasterUpdateApplyRequest = named(
  'MasterUpdateApplyRequest',
  z.object({
    /** The tag to deploy; default the available release's. */
    tag: MasterImageTag.optional(),
  }),
);
export type MasterUpdateApplyRequest = z.infer<typeof MasterUpdateApplyRequest>;

export const MasterUpdateApplyResult = named(
  'MasterUpdateApplyResult',
  z.object({
    tag: z.string(),
    run: PipelineRun,
    /** The run waits for the owner's approval card (a controller asked). */
    approval_needed: z.boolean(),
  }),
);
export type MasterUpdateApplyResult = z.infer<typeof MasterUpdateApplyResult>;
