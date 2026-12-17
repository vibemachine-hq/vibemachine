import { z } from 'zod';
import { INSTALL_SCRIPT_URL } from '../format/node-install.js';
import { Timestamp } from './common.js';
import { named } from './registry.js';

/**
 * Updates of the master itself (task VM-1334, SPEC §17.45.9): the master looks for a newer release on GHCR (config
 * `updates.*`), shows it in Settings › Updates & backups and the Updates inbox item with the command that installs it
 * (VM-1582: the master never installs a release itself).
 */
export const MASTER_UPDATE_CHANNELS = ['stable', 'prerelease'] as const;
export type MasterUpdateChannel = (typeof MASTER_UPDATE_CHANNELS)[number];

/** The config value of `updates.channel`: `main` is the old name of `prerelease` (task VM-1360), still accepted. */
export function masterUpdateChannel(value: string): MasterUpdateChannel {
  return value === 'stable' ? 'stable' : 'prerelease';
}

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
     * The image's manifest digest (`sha256:<hex>`, task VM-62): shown with the release, so the owner can check that the
     * update deploys exactly this image. Null when the registry did not say; absent in the state of
     * older builds.
     */
    digest: z.string().nullable().optional(),
  }),
);
export type MasterRelease = z.infer<typeof MasterRelease>;

/**
 * How the owner installs an available release (VM-1582: the master never updates itself): the command of config
 * `updates.command` with `{tag}` replaced, else, on an install.sh install, its `install.sh --update` line.
 */
export const MasterUpdateHowTo = named(
  'MasterUpdateHowTo',
  z.object({
    /** How this master was installed (`VIBEM_INSTALL_METHOD`, e.g. `install.sh`), and where. */
    install: z.object({ method: z.string(), dir: z.string().nullable() }).nullable(),
    /** The command that installs the available release (null when none is available or no command is known). */
    command: z.string().nullable(),
    /** Where `command` comes from: `config` (`updates.command`), `install.sh` (the install's own script) or `none`. */
    source: z.enum(['config', 'install.sh', 'none']),
  }),
);
export type MasterUpdateHowTo = z.infer<typeof MasterUpdateHowTo>;

/** Shell-safe enough for a tag (`v0.6.0`, `0.6.1-nightly.20261209`): anything else is quoted. */
const shellWord = (v: string) => (/^[A-Za-z0-9_./:+=-]+$/.test(v) ? v : `'${v.replace(/'/g, "'\\''")}'`);

/** {@link MasterUpdateHowTo} for `tag` (null: nothing to install). Pure. */
export function masterUpdateHowTo(input: {
  /** Config `updates.command` (`{tag}` = the image tag), null/empty when not set. */
  command: string | null;
  install: { method: string; dir: string | null } | null;
  tag: string | null;
}): MasterUpdateHowTo {
  const { install, tag } = input;
  const configured = input.command?.trim();
  if (configured) {
    return { install, command: tag ? configured.split('{tag}').join(shellWord(tag)) : null, source: 'config' };
  }
  if (install?.method.startsWith('install.sh')) {
    const dir = install.dir && install.dir !== '/opt/vibemachine' ? ` --dir ${shellWord(install.dir)}` : '';
    const command = tag
      ? `curl -fsSL ${INSTALL_SCRIPT_URL} | sudo sh -s -- --update --version ${shellWord(tag)}${dir}`
      : null;
    return { install, command, source: 'install.sh' };
  }
  return { install, command: null, source: 'none' };
}

export const MasterUpdateStatus = named(
  'MasterUpdateStatus',
  z.object({
    /** Config `updates.*` (global). */
    check: z.boolean(),
    /** `main` in the config is reported as `prerelease` (its new name, VM-1360). */
    channel: z.enum(MASTER_UPDATE_CHANNELS),
    interval_hours: z.int(),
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
    /**
     * The version the owner skipped (config `updates.skipped_version`, task VM-2125); null when none, or when the
     * running build reached it (an update clears the skip).
     */
    skipped_version: z.string().nullable(),
    /** `latest` is available but skipped (not newer than `skipped_version`): no notice and no Updates inbox item. */
    skipped: z.boolean(),
    checked_at: Timestamp.nullable(),
    /** When the next scheduled check is due (null with the check off). */
    next_check_at: Timestamp.nullable(),
    /** Why the last check failed (it keeps the release found before). */
    error: z.string().nullable(),
    /** How to install `latest` (VM-1582). */
    how: MasterUpdateHowTo,
  }),
  'The master update check (task VM-1334): the running build, the newest release of the channel and the command that installs it',
);
export type MasterUpdateStatus = z.infer<typeof MasterUpdateStatus>;
