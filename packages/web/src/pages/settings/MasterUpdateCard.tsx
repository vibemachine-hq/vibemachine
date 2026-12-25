/**
 * Settings › Updates & backups › VibeMachine updates (task VM-1334): the running build, what the update check found on
 * GHCR (`GET /system/update`) — "vX.Y.Z available" with its release notes — Check now (`POST /system/update/check`)
 * and the command that installs an available release (VM-1582: the master never updates itself; config
 * `updates.command`, else the install.sh --update line of an install.sh install). The schedule, channel and command are
 * the `updates.*` rows of the settings card below. Skip this version (VM-2125) stores the release in config
 * `updates.skipped_version`: no notice and no Updates inbox item until a newer release; the card still shows it calmly
 * with its install command and Undo skip.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { MasterRelease, MasterUpdateStatus } from '@vibem/shared';
import { ArrowUpCircle, EyeOff, LoaderCircle, RefreshCw, Undo2 } from 'lucide-react';
import { api, ApiError, errorMessage } from '../../lib/api.js';
import { Markdown } from '../../transcript/markdown.js';
import { ago, fullTime } from '../../ui/format.js';
import { Card, CardHeader, QueryLoadError } from '../../ui/kit.js';
import { CopyRow } from '../AccountLogins.js';
import { Button } from '../controls.js';
import { latestError } from '../../lib/latestError.js';

export const MASTER_UPDATE_KEY = ['system', 'update'] as const;

const CODE = 'rounded-sm bg-s2 px-1 font-mono text-[0.92em]';

/** "0.4.0 (1a2b3c4d), image tag v0.4.0" */
/** How a release reads (VM-1360): `v0.6.0`, `v0.6.0-rc.1`, `nightly 0.6.1-nightly.20261209`. */
export function releaseLabel(r: Pick<MasterRelease, 'kind' | 'tag' | 'version'>): string {
  return r.kind === 'nightly' ? `nightly ${r.version}` : r.tag;
}

/** The channel as the Settings choice names it. */
export const channelLabel = (c: MasterUpdateStatus['channel']) => (c === 'prerelease' ? 'pre-release' : c);

export function runningText(s: Pick<MasterUpdateStatus, 'current'>): string {
  const c = s.current;
  return `${c.version}${c.commit ? ` (${c.commit.slice(0, 8)})` : ''}${c.tag ? `, image tag ${c.tag}` : ''}`;
}

/**
 * "Checked 2 h ago, every 6 h" / "Not checked yet" / "Scheduled checks are off". `checked_at` is the last attempt: a
 * failed one reads "Last check failed 2 h ago" (VM-1831), not as a check that went through.
 */
export function checkText(
  s: Pick<MasterUpdateStatus, 'check' | 'checked_at' | 'interval_hours'> & Partial<Pick<MasterUpdateStatus, 'error'>>,
): string {
  const when = !s.checked_at
    ? 'Not checked yet'
    : s.error
      ? `Last check failed ${ago(s.checked_at)}`
      : `Checked ${ago(s.checked_at)}`;
  return s.check ? `${when}, every ${s.interval_hours} h` : `${when}; scheduled checks are off`;
}

export function useMasterUpdate() {
  return useQuery({
    queryKey: MASTER_UPDATE_KEY,
    queryFn: () => api.ops.getMasterUpdate({}) as Promise<MasterUpdateStatus>,
  });
}

/**
 * Skip this version / Undo skip (VM-2125): `updates.skipped_version` in the global config (saved at once). The Updates
 * inbox item follows on the server; the card, the inbox and the config refetch.
 */
export function useSkipMasterRelease() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (version: string | null) =>
      api.ops.patchConfig({ body: { updates: { skipped_version: version } } } as never),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: MASTER_UPDATE_KEY });
      void qc.invalidateQueries({ queryKey: ['inbox'] });
      void qc.invalidateQueries({ queryKey: ['config'] });
    },
  });
}

/**
 * Skip this version on the Updates inbox item (VM-2125): shown while the master's newest release is available and not
 * skipped; nothing for users who may not read the update status.
 */
export function SkipMasterRelease() {
  const q = useMasterUpdate();
  const skip = useSkipMasterRelease();
  const s = q.data;
  if (!s?.available || !s.latest || (s.skipped && !skip.isPending)) return null;
  const label = releaseLabel(s.latest);
  return (
    <div className="flex flex-col gap-1.5" data-testid="master-update-skip">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <Button
          disabled={skip.isPending}
          onClick={() => skip.mutate(s.latest!.version)}
          label={`Skip VibeMachine ${label}`}
          className="max-md:flex-1"
        >
          <EyeOff size={14} aria-hidden="true" /> Skip this version
        </Button>
        <span className="text-[12px] text-tx3">{`No notice for ${label}; a newer release shows again.`}</span>
      </div>
      {skip.error ? (
        <p role="alert" className="text-[12px] break-words text-red">
          {errorMessage(skip.error)}
        </p>
      ) : null}
    </div>
  );
}

export function MasterUpdateCard() {
  const q = useMasterUpdate();
  const qc = useQueryClient();
  const check = useMutation({
    mutationFn: () => api.ops.checkMasterUpdate({}) as Promise<MasterUpdateStatus>,
    onSuccess: (s) => qc.setQueryData(MASTER_UPDATE_KEY, s),
  });
  const skip = useSkipMasterRelease();
  const s = q.data;
  const forbidden = q.error instanceof ApiError && q.error.status === 403;
  return (
    <Card>
      <CardHeader
        title="VibeMachine updates"
        right={
          s ? (
            <Button disabled={check.isPending} onClick={() => check.mutate()} label="Check for updates now">
              {check.isPending ? (
                <LoaderCircle size={14} className="animate-spin" aria-hidden="true" />
              ) : (
                <RefreshCw size={14} aria-hidden="true" />
              )}{' '}
              Check now
            </Button>
          ) : null
        }
      />
      {forbidden ? (
        <p role="alert" className="px-4 py-3 text-[13px] text-red">
          Only the owner and controllers see master updates.
        </p>
      ) : q.error ? (
        <QueryLoadError what="the master updates" q={q} />
      ) : !s ? (
        <p className="px-4 py-3 text-[13px] text-tx3">Loading…</p>
      ) : (
        <div data-testid="master-update">
          <p className="border-b border-bd px-4 py-2 text-[12px] break-words text-tx2">
            Running <span className="font-mono text-tx">{runningText(s)}</span> · channel{' '}
            <span className="text-tx">{channelLabel(s.channel)}</span> ·{' '}
            <span title={s.checked_at ? fullTime(s.checked_at) : undefined}>{checkText(s)}</span>
          </p>
          {latestError(check, skip) ? (
            <p role="alert" className="border-b border-bd px-4 py-2 text-[12px] break-words text-red">
              {errorMessage(latestError(check, skip))}
            </p>
          ) : null}
          {s.error ? (
            <p role="alert" className="border-b border-bd px-4 py-2 text-[12px] break-words text-yellow">
              The last check failed: {s.error}
              {s.latest ? ' (showing what the check before found)' : ''}
            </p>
          ) : null}
          {s.available && s.latest && s.skipped ? (
            // VM-2125: a skipped release, calm: no notes, its install command and Undo skip.
            <div className="border-b border-bd px-4 py-3" data-testid="master-update-skipped">
              <div className="flex flex-wrap items-center gap-2">
                <EyeOff size={15} className="text-tx3" aria-hidden="true" />
                <span className="text-[13px] text-tx2">{releaseLabel(s.latest)} available (skipped)</span>
                {s.latest.url ? (
                  <a
                    href={s.latest.url}
                    target="_blank"
                    rel="noreferrer"
                    className="text-[12px] text-blue hover:underline"
                  >
                    {s.latest.kind === 'nightly' ? 'Changes on GitHub' : 'Release page'}
                  </a>
                ) : null}
                <Button
                  disabled={skip.isPending}
                  onClick={() => skip.mutate(null)}
                  label={`Undo skip of ${releaseLabel(s.latest)}`}
                  className="ml-auto max-md:ml-0 max-md:w-full"
                >
                  <Undo2 size={14} aria-hidden="true" /> Undo skip
                </Button>
              </div>
              <p className="mt-1 text-[12px] text-tx3">
                No update notice and no inbox item for it; a newer release shows again.
              </p>
              <HowLine status={s} />
            </div>
          ) : s.available && s.latest ? (
            <div className="border-b border-bd px-4 py-3" data-testid="master-update-available">
              <div className="flex flex-wrap items-center gap-2">
                <ArrowUpCircle size={16} className="text-green" aria-hidden="true" />
                <span className="text-[14px] font-semibold text-tx">{releaseLabel(s.latest)} available</span>
                {s.latest.nightly ? (
                  <span className="text-[12px] text-tx3" data-testid="master-update-nightly">
                    nightly of {s.latest.nightly}
                  </span>
                ) : s.latest.published_at ? (
                  <span className="text-[12px] text-tx3" title={fullTime(s.latest.published_at)}>
                    published {ago(s.latest.published_at)}
                  </span>
                ) : null}
                {s.latest.url ? (
                  <a
                    href={s.latest.url}
                    target="_blank"
                    rel="noreferrer"
                    className="text-[12px] text-blue hover:underline"
                  >
                    {s.latest.kind === 'nightly' ? 'Changes on GitHub' : 'Release page'}
                  </a>
                ) : null}
                <Button
                  disabled={skip.isPending}
                  onClick={() => skip.mutate(s.latest!.version)}
                  label={`Skip VibeMachine ${releaseLabel(s.latest)}`}
                  className="ml-auto max-md:ml-0 max-md:w-full"
                >
                  <EyeOff size={14} aria-hidden="true" /> Skip this version
                </Button>
              </div>
              <HowLine status={s} />
              {s.latest.notes ? (
                <div
                  className="mt-2 max-h-[360px] overflow-y-auto rounded-md border border-bd bg-s1 px-3 py-2 text-[13px]"
                  data-testid="master-update-notes"
                >
                  <Markdown text={s.latest.notes} />
                </div>
              ) : (
                <p className="mt-2 text-[12px] text-tx3">No release notes were published for it.</p>
              )}
            </div>
          ) : s.error && !s.latest ? null : (
            // A failed check with nothing found before (VM-1831): the failure above is the whole story, no "no release
            // found" that reads like a check that went through.
            <p className="border-b border-bd px-4 py-3 text-[13px] text-tx2" data-testid="master-update-current">
              {s.latest
                ? `Up to date: ${releaseLabel(s.latest)} is the newest on the ${channelLabel(s.channel)} channel.`
                : s.checked_at
                  ? `No release found on the ${channelLabel(s.channel)} channel.`
                  : 'No check yet: Check now looks for a newer release.'}
            </p>
          )}
        </div>
      )}
    </Card>
  );
}

/** How to install the available release (VM-1582): the command to run on the host, or where to look. */
function HowLine({ status: s }: { status: MasterUpdateStatus }) {
  const h = s.how;
  return (
    <div className="mt-2 flex min-w-0 flex-col gap-1.5 text-[12px] text-tx2" data-testid="master-update-how">
      {h.command ? (
        <>
          <span>
            {h.source === 'install.sh'
              ? `Install it on the host with the install script${h.install?.dir ? ` (installed in ${h.install.dir})` : ''}:`
              : 'Install it on the host with:'}
          </span>
          <CopyRow value={h.command} id="master-update-command" label="Update command" />
          <span className="text-tx3">The master never updates itself: nothing runs until you do.</span>
        </>
      ) : (
        <span className="max-w-[72ch] min-w-0 break-words">
          Install it the way this master was deployed (OPERATIONS.md, Upgrade). Set{' '}
          <span className={CODE}>Update command</span> below (<span className={CODE}>updates.command</span>, with{' '}
          <span className={CODE}>{'{tag}'}</span>) to show the command here.
        </span>
      )}
    </div>
  );
}
