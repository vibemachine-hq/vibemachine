import { z } from 'zod';
import { Timestamp, Ulid } from './common.js';
import { named } from './registry.js';
import { PIPELINE_RUN_STATUSES, PipelineRun } from './pipeline.js';

/**
 * Updates of the master itself (task VM-1334, SPEC §17.45.9): the master looks for a newer release on GHCR (config
 * `updates.*`), shows it in Settings › Updates & backups and the Updates inbox item, and "Update now" starts the global
 * self-update pipeline (VM-1025) with `TAG`.
 */
export const MASTER_UPDATE_CHANNELS = ['stable', 'prerelease'] as const;
export type MasterUpdateChannel = (typeof MASTER_UPDATE_CHANNELS)[number];

/** The config value of `updates.channel`: `main` is the old name of `prerelease` (task VM-1360), still accepted. */
export function masterUpdateChannel(value: string): MasterUpdateChannel {
  return value === 'stable' ? 'stable' : 'prerelease';
}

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
    /** `0.6.0` (a release), `0.6.0-rc.1` (a release candidate) or `0.6.1-nightly.20261209` (a nightly, VM-1360). */
    version: z.string(),
    /** The image tag to deploy: `v0.6.0`, `v0.6.0-rc.1` or `0.6.1-nightly.20261209`. */
    tag: z.string(),
    /** The channel it was found on (`stable` offers releases only; `prerelease` the newest of all three). */
    channel: z.enum(MASTER_UPDATE_CHANNELS),
    /** What it is (VM-1360). */
    kind: z.enum(['release', 'rc', 'nightly']),
    /** A nightly's date (`2026-12-09`, UTC), else null. */
    nightly: z.string().nullable(),
    /** The commit, when known (from the GitHub release, or the `nightly` git tag), else null. */
    commit: z.string().nullable(),
    published_at: Timestamp.nullable(),
    /** Release notes (Markdown, from the GitHub release; a nightly: the commit messages since the running build). */
    notes: z.string().nullable(),
    /** The release page (or the compare view of a nightly). */
    url: z.string().nullable(),
    /**
     * The image's manifest digest (`sha256:<hex>`, task VM-62): Update now passes it to the self-update pipeline as
     * `DIGEST`, so the update deploys exactly this image. Null when the registry did not say; absent in the state of
     * older builds.
     */
    digest: z.string().nullable().optional(),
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
    /** `main` in the config is reported as `prerelease` (its new name, VM-1360). */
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
