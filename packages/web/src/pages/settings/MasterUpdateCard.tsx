/**
 * Settings › Updates & backups › VibeMachine updates (task VM-1334): the running build, what the update check found on
 * GHCR (`GET /system/update`) — "vX.Y.Z available" with its release notes — Check now (`POST /system/update/check`)
 * and Update now (`POST /system/update/apply`, behind a confirmation): the global self-update pipeline (backup,
 * update, health check, automatic rollback), linked to its run. Without that pipeline the card says why and how to add
 * it. The schedule, channel and auto-apply are the `updates.*` rows of the settings card below.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { MasterRelease, MasterUpdateApplyResult, MasterUpdateStatus } from '@vibem/shared';
import { ArrowUpCircle, LoaderCircle, RefreshCw } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import { api, ApiError, errorMessage } from '../../lib/api.js';
import { Markdown } from '../../transcript/markdown.js';
import { ago, fullTime } from '../../ui/format.js';
import { Card, CardHeader, Pill, StatusPill } from '../../ui/kit.js';
import { Button, Dialog } from '../controls.js';

export const MASTER_UPDATE_KEY = ['system', 'update'] as const;

const ACTIVE = new Set(['queued', 'waiting_window', 'waiting_approval', 'running']);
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

/** "Checked 2 h ago, every 6 h" / "Not checked yet" / "Scheduled checks are off". */
export function checkText(s: Pick<MasterUpdateStatus, 'check' | 'checked_at' | 'interval_hours'>): string {
  const when = s.checked_at ? `Checked ${ago(s.checked_at)}` : 'Not checked yet';
  return s.check ? `${when}, every ${s.interval_hours} h` : `${when}; scheduled checks are off`;
}

export function useMasterUpdate() {
  return useQuery({
    queryKey: MASTER_UPDATE_KEY,
    queryFn: () => api.ops.getMasterUpdate({}) as Promise<MasterUpdateStatus>,
    // A running update moves on its own (the master restarts in the middle): follow it.
    refetchInterval: (q) => (q.state.data?.apply.run && ACTIVE.has(q.state.data.apply.run.status) ? 5000 : false),
  });
}

export function MasterUpdateCard() {
  const q = useMasterUpdate();
  const qc = useQueryClient();
  const [confirm, setConfirm] = useState(false);
  const check = useMutation({
    mutationFn: () => api.ops.checkMasterUpdate({}) as Promise<MasterUpdateStatus>,
    onSuccess: (s) => qc.setQueryData(MASTER_UPDATE_KEY, s),
  });
  const apply = useMutation({
    mutationFn: (tag: string) => api.ops.applyMasterUpdate({ body: { tag } }) as Promise<MasterUpdateApplyResult>,
    onSuccess: () => {
      setConfirm(false);
      void qc.invalidateQueries({ queryKey: MASTER_UPDATE_KEY });
    },
  });
  const s = q.data;
  const forbidden = q.error instanceof ApiError && q.error.status === 403;
  const run = s?.apply.run ?? null;
  const updating = run !== null && ACTIVE.has(run.status);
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
      {q.error ? (
        <p role="alert" className="px-4 py-3 text-[13px] text-red">
          {forbidden ? 'Only the owner and controllers see master updates.' : errorMessage(q.error)}
        </p>
      ) : !s ? (
        <p className="px-4 py-3 text-[13px] text-tx3">Loading…</p>
      ) : (
        <div data-testid="master-update">
          <p className="border-b border-bd px-4 py-2 text-[12px] break-words text-tx2">
            Running <span className="font-mono text-tx">{runningText(s)}</span> · channel{' '}
            <span className="text-tx">{channelLabel(s.channel)}</span> ·{' '}
            <span title={s.checked_at ? fullTime(s.checked_at) : undefined}>{checkText(s)}</span>
            {s.auto_apply ? ' · installs new versions by itself' : ''}
          </p>
          {check.error ? (
            <p role="alert" className="border-b border-bd px-4 py-2 text-[12px] break-words text-red">
              {errorMessage(check.error)}
            </p>
          ) : null}
          {s.error ? (
            <p role="alert" className="border-b border-bd px-4 py-2 text-[12px] break-words text-yellow">
              The last check failed: {s.error}
              {s.latest ? ' (showing what the check before found)' : ''}
            </p>
          ) : null}
          {s.available && s.latest ? (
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
                {s.apply.configured ? (
                  <Button
                    kind="primary"
                    className="ml-auto"
                    disabled={updating || apply.isPending}
                    onClick={() => setConfirm(true)}
                  >
                    Update now
                  </Button>
                ) : null}
              </div>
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
          ) : (
            <p className="border-b border-bd px-4 py-3 text-[13px] text-tx2" data-testid="master-update-current">
              {s.latest
                ? `Up to date: ${releaseLabel(s.latest)} is the newest on the ${channelLabel(s.channel)} channel.`
                : s.checked_at
                  ? `No release found on the ${channelLabel(s.channel)} channel.`
                  : 'No check yet: Check now looks for a newer release.'}
            </p>
          )}
          <ApplyLine status={s} error={apply.error} />
        </div>
      )}
      {confirm && s?.latest ? (
        <Dialog
          title={`Update VibeMachine to ${releaseLabel(s.latest)}?`}
          onClose={() => setConfirm(false)}
          actions={
            <>
              <Button onClick={() => setConfirm(false)}>Cancel</Button>
              <Button kind="primary" disabled={apply.isPending} onClick={() => apply.mutate(s.latest!.tag)}>
                {apply.isPending ? <LoaderCircle size={14} className="animate-spin" aria-hidden="true" /> : null} Update
                now
              </Button>
            </>
          }
        >
          <p className="text-[13px] text-tx2">
            The <span className={CODE}>{s.apply.pipeline}</span> pipeline backs the master up, starts image tag{' '}
            <span className={CODE}>{s.latest.tag}</span>, checks its health and rolls back to the backup and{' '}
            {s.current.tag ? <span className={CODE}>{s.current.tag}</span> : 'the running version'} if it fails. The
            master restarts in the middle: this page reconnects by itself.
          </p>
          {apply.error ? (
            <p role="alert" className="mt-2 text-[12px] break-words text-red">
              {errorMessage(apply.error)}
            </p>
          ) : null}
        </Dialog>
      ) : null}
    </Card>
  );
}

/** How Update now applies it: the pipeline's newest run, or why it is not available. */
function ApplyLine({ status: s, error }: { status: MasterUpdateStatus; error: unknown }) {
  const a = s.apply;
  return (
    <div className="flex flex-wrap items-center gap-2 px-4 py-2 text-[12px] text-tx2" data-testid="master-update-apply">
      {error ? (
        <span role="alert" className="min-w-0 break-words text-red">
          {errorMessage(error)}
        </span>
      ) : null}
      {a.run ? (
        <>
          <StatusPill status={a.run.status} />
          <span className="min-w-0 break-words">
            {a.run.status === 'waiting_approval'
              ? `Update to ${a.run.tag ?? '?'} waits for your approval in the inbox.`
              : ACTIVE.has(a.run.status)
                ? `Update${a.run.tag ? ` to ${a.run.tag}` : ''} ${a.run.status.replace('_', ' ')}, started ${ago(a.run.created_at)}`
                : `Last update${a.run.tag ? ` to ${a.run.tag}` : ''} ${a.run.status.replace('_', ' ')} ${ago(a.run.ended_at ?? a.run.created_at)}`}
            {a.run.error && a.run.status === 'failed' ? `: ${a.run.error}` : ''}
          </span>
          <Link to={`/pipelines/${a.pipeline}/runs/${a.run.id}`} className="ml-auto text-blue hover:underline">
            Open run
          </Link>
        </>
      ) : a.configured ? (
        <span>
          Update now runs the global <span className={CODE}>{a.pipeline}</span> pipeline: backup, update, health check,
          automatic rollback.
        </span>
      ) : (
        <span className="max-w-[72ch] min-w-0 break-words">
          <Pill tone="tx3">Update now unavailable</Pill> {a.reason}
          {a.install ? ` (installed with ${a.install.method}${a.install.dir ? ` in ${a.install.dir}` : ''})` : ''}
        </span>
      )}
    </div>
  );
}
