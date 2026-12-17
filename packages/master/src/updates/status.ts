/**
 * `GET /system/update` (task VM-1334, SPEC §17.45.9): the running build, what the update check found and the command
 * that installs it. The master never installs a release itself (VM-1582, owner 2026-12-11): the owner runs the command
 * (config `updates.command`, e.g. a deployment's own deploy script, or the `install.sh --update` line).
 */
import {
  imageTag,
  masterUpdateChannel,
  masterUpdateHowTo,
  type MasterRelease,
  type MasterUpdateStatus,
} from '@vibem/shared';
import {
  activeSkip,
  isNewer,
  isSkipped,
  type MasterReleaseCheck,
  type RunningBuild,
  type UpdatesConfig,
} from './release-check.js';

/** `GET /system/update` (pure assembly). */
export function masterUpdateStatus(input: {
  config: UpdatesConfig;
  build: RunningBuild & { image: string | null };
  check: Pick<MasterReleaseCheck, 'state' | 'nextCheckAt'>;
  /** `VIBEM_INSTALL_METHOD` / `VIBEM_INSTALL_DIR` of the install (install.sh writes them). */
  install: { method: string; dir: string | null } | null;
}): MasterUpdateStatus {
  const s = input.check.state();
  const channel = masterUpdateChannel(input.config.channel);
  const latest: MasterRelease | null = s.channel === channel ? s.latest : null;
  const image = input.build.image;
  const available = isNewer(latest, s.ahead, input.build);
  const skippedVersion = activeSkip(input.config.skipped_version, input.build);
  return {
    check: input.config.check,
    channel,
    interval_hours: input.config.interval_hours,
    current: {
      version: input.build.version,
      commit: input.build.commit,
      image,
      tag: imageTag(image),
    },
    latest,
    available,
    skipped_version: skippedVersion,
    skipped: available && isSkipped(latest, skippedVersion),
    checked_at: s.checked_at,
    next_check_at: input.check.nextCheckAt(),
    error: s.error,
    how: masterUpdateHowTo({
      command: input.config.command,
      install: input.install,
      tag: available && latest ? latest.tag : null,
    }),
  };
}
