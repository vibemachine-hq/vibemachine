/**
 * "Clean up now" under Settings › General › Storage and retention (VM-2836, expert mode): queues the daily `gc` job
 * now, follows it, and says per kind what the last one removed, with a link to the job. While one is queued or running
 * the button waits for it (the master would answer with the same job anyway).
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Job, JobAccepted } from '@vibem/shared';
import { useEffect, useId, useRef } from 'react';
import { Link } from 'react-router';
import { useMe } from '../../auth/AuthGate.js';
import { api, errorMessage } from '../../lib/api.js';
import { ago, fullTime } from '../../ui/format.js';
import { Card, CardHeader, ErrorLine } from '../../ui/kit.js';
import { bytes } from '../containers/model.js';
import { Button } from '../controls.js';
import { STORAGE_USE_KEY } from './StorageUse.js';

export const GC_JOBS_KEY = ['jobs', 'gc'] as const;

const active = (j: Pick<Job, 'status'>) => j.status === 'queued' || j.status === 'running';
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const obj = (v: unknown): Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const sum = (v: unknown): number => Object.values(obj(v)).reduce<number>((n, x) => n + num(x), 0);

export interface CleanUpLine {
  label: string;
  count: number;
  /** The size where the job knows it (artifacts). */
  bytes?: number;
}

/** What a finished `gc` job removed, one line per kind; a kind it skipped (kept for good) is left out. */
export function cleanUpLines(result: Job['result']): CleanUpLine[] {
  const r = obj(result);
  const artifacts = obj(r['artifacts']);
  const transcripts = obj(r['transcripts']);
  const lines: (CleanUpLine | null)[] = [
    'events_purged' in r ? { label: 'Activity log entries', count: num(r['events_purged']) } : null,
    'history_purged' in r ? { label: 'Old versions in the history', count: sum(r['history_purged']) } : null,
    'transcripts' in r ? { label: 'Transcripts of runs', count: num(transcripts['removed']) } : null,
    'transcripts' in r ? { label: 'Provider sessions on nodes', count: num(transcripts['sessions_pruned']) } : null,
    'artifacts' in r
      ? { label: 'Expired artifacts', count: num(artifacts['removed']), bytes: num(artifacts['bytes']) }
      : null,
    'memory' in r ? { label: 'Retired memory entries', count: num(obj(r['memory'])['deleted']) } : null,
    {
      label: 'Old measurements (nodes, master, database)',
      count: sum(r['node_history_purged']) + sum(r['master_history_purged']) + sum(r['db_stats_purged']),
    },
    'idempotency_keys_purged' in r ? { label: 'Expired request keys', count: num(r['idempotency_keys_purged']) } : null,
  ];
  return lines.filter((l): l is CleanUpLine => l !== null);
}

/** What the clean-up left although it is past its limit, or null. */
export function cleanUpKept(result: Job['result']): string | null {
  const r = obj(result);
  const open = num(obj(r['artifacts'])['kept_for_open_tasks']) + num(obj(r['transcripts'])['kept_for_open_tasks']);
  const pending = num(obj(r['transcripts'])['sessions_pending']);
  const parts = [
    open ? `${open.toLocaleString('en-US')} kept for open tasks` : '',
    pending ? `${pending.toLocaleString('en-US')} provider sessions wait for their node` : '',
  ].filter(Boolean);
  return parts.length ? `${parts.join('; ')}.` : null;
}

export function CleanUpCard() {
  const id = useId();
  const qc = useQueryClient();
  const scope = useMe().data?.scope;
  const jobs = useQuery({
    queryKey: GC_JOBS_KEY,
    queryFn: async () =>
      (await api.ops.listJobs({ query: { filter: { kind: { eq: 'gc' } }, limit: 10 } as never })).items as Job[],
    refetchInterval: (q) => (q.state.data?.some(active) ? 1500 : false),
  });
  const start = useMutation({
    mutationFn: () => api.ops.runGc({ body: {} }) as Promise<JobAccepted>,
    onSuccess: (r) => {
      qc.setQueryData<Job[]>(GC_JOBS_KEY, (old) => [r.job, ...(old ?? []).filter((j) => j.id !== r.job.id)]);
      void qc.invalidateQueries({ queryKey: GC_JOBS_KEY });
    },
  });
  const running = jobs.data?.find(active);
  const last = jobs.data?.find((j) => !active(j));
  // The "Now: …" lines of the settings above follow a clean-up that ended while the page was open.
  const wasRunning = useRef(false);
  useEffect(() => {
    if (wasRunning.current && !running) void qc.invalidateQueries({ queryKey: STORAGE_USE_KEY });
    wasRunning.current = !!running;
  }, [running, qc]);
  const refused = scope && scope !== 'owner' ? 'Only the owner starts a clean-up.' : null;
  const busy = start.isPending || !!running;
  const lines = last?.status === 'succeeded' ? cleanUpLines(last.result) : [];
  const removed = lines.filter((l) => l.count > 0);
  const kept = last?.status === 'succeeded' ? cleanUpKept(last.result) : null;
  const jobLink = (job: Job) => (
    <Link
      to={`/activity/jobs?job=${job.id}`}
      className="text-blue hover:underline max-md:inline-flex max-md:min-h-11 max-md:items-center"
    >
      Open job
    </Link>
  );
  return (
    <section aria-labelledby={`${id}-title`}>
      <Card>
        <CardHeader
          title={<span id={`${id}-title`}>Clean up now</span>}
          right={
            <Button disabled={busy || refused !== null || !jobs.data} onClick={() => start.mutate()}>
              {busy ? 'Cleaning up…' : 'Clean up now'}
            </Button>
          }
        />
        <div className="flex min-w-0 flex-col gap-2 px-4 py-3 text-[13px] text-tx2">
          <p className="max-w-[72ch] text-[12px] text-tx3">
            Removes what is past the saved limits above. It also runs by itself once a day. The database file does not
            shrink: the space inside it is used again.
          </p>
          {refused ? <p className="text-[12px]">{refused}</p> : null}
          {start.error ? <ErrorLine className="text-[12px]">{errorMessage(start.error)}</ErrorLine> : null}
          {jobs.error ? (
            <ErrorLine className="text-[12px]">{errorMessage(jobs.error)}</ErrorLine>
          ) : !jobs.data ? (
            <p className="text-tx3">Loading…</p>
          ) : null}
          {running ? (
            <p role="status" className="flex flex-wrap items-center gap-x-3">
              <span>
                {running.status === 'queued'
                  ? 'Waiting for other jobs to finish.'
                  : `Cleaning up: ${Math.round(running.progress.percent)}%${running.progress.message ? `, ${running.progress.message}` : ''}`}
              </span>
              {jobLink(running)}
            </p>
          ) : null}
          {last ? (
            <div className="flex min-w-0 flex-col gap-1.5">
              <p className="flex flex-wrap items-center gap-x-3" title={fullTime(last.ended_at ?? last.created_at)}>
                <span className={last.status === 'failed' ? 'text-red' : ''}>
                  {last.status === 'succeeded'
                    ? removed.length
                      ? `Removed ${ago(last.ended_at ?? last.created_at)}:`
                      : `Last clean-up ${ago(last.ended_at ?? last.created_at)}: nothing was past its limit.`
                    : `The last clean-up ${last.status === 'failed' ? 'failed' : 'was cancelled'} ${ago(last.ended_at ?? last.created_at)}.`}
                </span>
                {jobLink(last)}
              </p>
              {last.status === 'failed' && last.error ? (
                <p className="text-[12px] text-red [overflow-wrap:anywhere]">{last.error}</p>
              ) : null}
              {removed.length ? (
                <dl aria-label="Removed by the last clean-up" className="flex max-w-[420px] flex-col gap-1">
                  {removed.map((l) => (
                    <div key={l.label} className="flex min-w-0 justify-between gap-3">
                      <dt className="min-w-0">{l.label}</dt>
                      <dd className="shrink-0 text-tx tabular-nums">
                        {l.count.toLocaleString('en-US')}
                        {l.bytes ? ` · ${bytes(l.bytes)}` : ''}
                      </dd>
                    </div>
                  ))}
                </dl>
              ) : null}
              {kept ? <p className="text-[12px] text-tx3">{kept}</p> : null}
            </div>
          ) : jobs.data && !running ? (
            <p className="text-tx3">No clean-up has run on this master yet.</p>
          ) : null}
        </div>
      </Card>
    </section>
  );
}
