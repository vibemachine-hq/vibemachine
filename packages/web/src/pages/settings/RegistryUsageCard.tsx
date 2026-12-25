/**
 * Settings › Registry › Usage and cleanup (task VM-318, UI of VM-209; design docs/design/proposals/VM-248 artboards 05,
 * 06 and 10; SPEC §17.40): what the project images take in the registry (`GET /registry/usage`, measured by the
 * master, cached 5 min), the daily cleanup that keeps current + previous of every image (its last job, Run now) and
 * Prune… for keeping fewer: the dialog shows the master's preview (`POST /registry/cleanup` → 409
 * `confirmation_required`) and deletes only after the danger button that names the count. A table at desktop width,
 * one row per project on phones; long lists show 12 rows until "Show all".
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { RegistryImageVersion, RegistryUsage } from '@vibem/shared';
import { Play, RefreshCw, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import { api, ApiError, errorMessage } from '../../lib/api.js';
import { ago, fullTime } from '../../ui/format.js';
import { Card, CardHeader, Pill, type Tone, QueryLoadError, ErrorLine, Note } from '../../ui/kit.js';
import { Button, Dialog, Segmented } from '../controls.js';

export const REGISTRY_USAGE_KEY = ['registry', 'usage'] as const;
/** A note line inside a card. */
export const CARD_NOTE = 'max-w-[calc(72ch+2rem)] px-4 py-3 text-[12px] text-tx2';

/** Bytes as `1.2 GB` / `340 MB`; `–` when unknown. */
export function sizeText(b: number | null): string {
  if (b === null) return '–';
  return b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : `${Math.round(b / 1e6)} MB`;
}
/** Rows shown before "Show all". */
export const USAGE_ROWS = 12;

type Usage = RegistryUsage;
type ProjectRow = Usage['projects'][number];

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

const JOB_TONE: Record<string, Tone> = {
  succeeded: 'green',
  failed: 'red',
  running: 'blue',
  queued: 'blue',
  cancelled: 'tx3',
};

/** `20 projects · 32 images · 62 versions · 17.6 GB`. */
export function usageSummary(u: Usage): string {
  const images = u.projects.reduce((s, p) => s + p.images, 0);
  const versions = u.projects.reduce((s, p) => s + p.versions, 0);
  return [
    plural(u.projects.length, 'project'),
    plural(images, 'image'),
    plural(versions, 'version'),
    sizeText(u.total_bytes),
  ].join(' · ');
}

function useUsage() {
  return useQuery({
    queryKey: REGISTRY_USAGE_KEY,
    queryFn: () => api.ops.getRegistryUsage({ query: {} }) as Promise<Usage>,
    refetchInterval: (q) =>
      q.state.data?.last_cleanup && ['queued', 'running'].includes(q.state.data.last_cleanup.status) ? 5000 : false,
  });
}

/** The last cleanup: state, when, what it did (or why it failed), the job log. */
function LastCleanup({ c }: { c: NonNullable<Usage['last_cleanup']> }) {
  const at = c.ended_at ?? c.created_at;
  const did =
    c.status === 'succeeded'
      ? `deleted ${plural(c.deleted ?? 0, 'version')} · freed ${sizeText(c.freed_bytes ?? 0)}`
      : c.status === 'failed'
        ? `${c.error ?? 'failed'} · nothing deleted`
        : null;
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
      <Pill tone={JOB_TONE[c.status] ?? 'tx3'}>{c.status}</Pill>
      <span className="text-tx3" title={fullTime(at)}>
        {ago(at)}
      </span>
      {did ? (
        <span className={`min-w-0 break-words ${c.status === 'failed' ? 'text-red' : 'text-tx2'}`}>{did}</span>
      ) : null}
      <Link to={`/activity/jobs?job=${c.id}`} className="whitespace-nowrap text-blue hover:underline">
        Log
      </Link>
    </span>
  );
}

function SizeMeter({ bytes, max }: { bytes: number; max: number }) {
  const pct = max > 0 ? Math.max(2, Math.round((bytes / max) * 100)) : 0;
  return (
    <span className="flex items-center justify-end gap-2">
      <span className="h-1.5 w-11 overflow-hidden rounded-full bg-s3" aria-hidden="true">
        <span className="block h-full rounded-full bg-blue" style={{ width: `${pct}%` }} />
      </span>
      <span className="w-16 text-right font-mono text-[12px] whitespace-nowrap text-tx2">{sizeText(bytes)}</span>
    </span>
  );
}

function BeyondPill({ p }: { p: ProjectRow }) {
  if (!p.beyond_policy) return null;
  return (
    <span title={`The next cleanup deletes ${plural(p.beyond_policy, 'version')} (${sizeText(p.beyond_policy_bytes)})`}>
      <Pill tone="yellow">{p.beyond_policy} beyond policy</Pill>
    </span>
  );
}

function ProjectLink({ p }: { p: ProjectRow }) {
  return (
    <Link to={`/projects/${p.slug}`} className="block min-w-0 truncate text-tx hover:underline" title={p.name}>
      {p.name}
    </Link>
  );
}

export function RegistryUsageCard() {
  const q = useUsage();
  const qc = useQueryClient();
  const [all, setAll] = useState(false);
  const [prune, setPrune] = useState(false);
  const refresh = useMutation({
    mutationFn: () => api.ops.getRegistryUsage({ query: { refresh: true } }) as Promise<Usage>,
    onSuccess: (u) => qc.setQueryData(REGISTRY_USAGE_KEY, u),
  });
  const runNow = useMutation({
    mutationFn: () => api.ops.cleanupRegistry({ body: {} }),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: REGISTRY_USAGE_KEY });
      void qc.invalidateQueries({ queryKey: ['jobs'] });
    },
  });
  const u = q.data;
  const rows = u ? (all ? u.projects : u.projects.slice(0, USAGE_ROWS)) : [];
  const max = u ? Math.max(0, ...u.projects.map((p) => p.size_bytes)) : 0;
  const beyond = u ? u.projects.reduce((s, p) => s + p.beyond_policy, 0) : 0;
  const running = !!u?.last_cleanup && ['queued', 'running'].includes(u.last_cleanup.status);
  return (
    <Card>
      <CardHeader
        title="Usage and cleanup"
        right={
          u?.configured ? (
            <Button kind="danger" onClick={() => setPrune(true)}>
              <Trash2 size={14} aria-hidden="true" />
              Prune…
            </Button>
          ) : null
        }
      />
      {q.error ? (
        <QueryLoadError what="the registry usage" q={q} />
      ) : !u ? (
        <div className="space-y-2 px-4 py-3" aria-label="Loading">
          {[0, 1, 2].map((i) => (
            <div key={i} className="h-4 animate-pulse rounded bg-s3" />
          ))}
        </div>
      ) : !u.configured ? (
        // The reason is spelled out once, at the registry settings above (VM-732).
        <p className={CARD_NOTE} title={u.message ?? u.reason ?? undefined}>
          Needs a usable registry (see Container registry above). Project images are stored and cleaned up once there is
          one; until then every node keeps the images it builds.
        </p>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-bd px-4 py-2 text-[12px]">
            <span className="text-tx">{usageSummary(u)}</span>
            {u.builtin ? (
              <span className="text-tx2" data-testid="registry-builtin-disk">
                {u.builtin.in_use === false
                  ? `built-in registry (not in use) still on disk: ${sizeText(u.builtin.bytes)}`
                  : `built-in registry on disk: ${sizeText(u.builtin.bytes)}`}
              </span>
            ) : null}
            <span className="text-tx3" title={fullTime(u.checked_at)}>
              measured {ago(u.checked_at)}
            </span>
            <button
              type="button"
              className="inline-flex items-center gap-1 text-blue hover:underline disabled:opacity-60 max-md:min-h-11"
              disabled={refresh.isPending}
              onClick={() => refresh.mutate()}
            >
              <RefreshCw size={12} aria-hidden="true" />
              {refresh.isPending ? 'Measuring…' : 'Measure again'}
            </button>
          </div>
          {u.error || refresh.error ? (
            <Note tone="red">
              {u.error ? `Measuring failed: ${u.error}` : errorMessage(refresh.error)}
              {u.projects.length ? ' The values below are the ones measured.' : ''}
            </Note>
          ) : null}
          <div className="flex flex-col gap-2 border-b border-bd px-4 py-3 text-[13px] md:flex-row md:items-start md:justify-between">
            <div className="min-w-0 space-y-1">
              <div className="text-tx">
                Cleanup <span className="text-tx2">daily at 03:30</span>
              </div>
              <div className="text-[12px] text-tx3">
                Keeps the current and the previous version of every image; older versions are deleted.
              </div>
              <div className="text-[12px]">
                {u.last_cleanup ? (
                  <span className="flex flex-wrap items-center gap-x-1.5">
                    <span className="text-tx3">Last run</span>
                    <LastCleanup c={u.last_cleanup} />
                  </span>
                ) : (
                  <span className="text-tx3">Not run yet.</span>
                )}
              </div>
              {beyond ? (
                <div className="text-[12px] text-tx2">
                  {plural(beyond, 'version')} beyond the policy — the next cleanup deletes{' '}
                  {beyond === 1 ? 'it' : 'them'}.
                </div>
              ) : null}
            </div>
            <div className="flex shrink-0 flex-col items-start gap-1 md:items-end">
              <Button disabled={runNow.isPending || running} onClick={() => runNow.mutate()}>
                <Play size={14} aria-hidden="true" />
                {running ? 'Running…' : 'Run now'}
              </Button>
              {runNow.error ? (
                <span role="alert" className="break-words text-[12px] text-red">
                  {errorMessage(runNow.error)}
                </span>
              ) : null}
              {runNow.data ? (
                <Link to={`/activity/jobs?job=${runNow.data.job_id}`} className="text-[12px] text-blue hover:underline">
                  Cleanup queued — open job
                </Link>
              ) : null}
            </div>
          </div>
          {u.projects.length === 0 ? (
            <Note>No project images in the registry yet.</Note>
          ) : (
            <>
              <table className="w-full table-fixed text-[13px] max-md:hidden">
                <colgroup>
                  <col />
                  <col className="w-[140px]" />
                  <col className="w-[80px]" />
                  <col className="w-[90px]" />
                  <col className="w-[150px]" />
                </colgroup>
                <thead>
                  <tr className="border-b border-bd text-[12px] text-tx3">
                    <th className="px-4 py-2 font-[550]">Project</th>
                    <th className="px-2 py-2 font-[550]" />
                    <th className="px-2 py-2 text-right font-[550]">Images</th>
                    <th className="px-2 py-2 text-right font-[550]">Versions</th>
                    <th className="px-4 py-2 text-right font-[550]">Size</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-bd">
                  {rows.map((p) => (
                    <tr key={p.project_id}>
                      <td className="px-4 py-2.5">
                        <ProjectLink p={p} />
                      </td>
                      <td className="px-2 py-2.5">
                        <BeyondPill p={p} />
                      </td>
                      <td className="px-2 py-2.5 text-right font-mono text-[12px] text-tx2">{p.images}</td>
                      <td className="px-2 py-2.5 text-right font-mono text-[12px] text-tx2">{p.versions}</td>
                      <td className="px-4 py-2.5">
                        <SizeMeter bytes={p.size_bytes} max={max} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <ul className="divide-y divide-bd md:hidden" aria-label="Registry usage">
                {rows.map((p) => (
                  <li key={p.project_id} className="flex flex-col gap-1 px-4 py-3 text-[13px]">
                    <div className="flex min-w-0 items-center justify-between gap-2">
                      <ProjectLink p={p} />
                      <span className="shrink-0 font-mono text-[12px] text-tx2">{sizeText(p.size_bytes)}</span>
                    </div>
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-tx3">
                      <span>{plural(p.images, 'image')}</span>
                      <span>{plural(p.versions, 'version')}</span>
                      <BeyondPill p={p} />
                    </div>
                  </li>
                ))}
              </ul>
              {u.projects.length > USAGE_ROWS ? (
                <button
                  type="button"
                  className="w-full border-t border-bd px-4 py-2 text-start text-[12px] text-blue hover:underline max-md:min-h-11"
                  onClick={() => setAll(!all)}
                >
                  {all ? 'Show fewer' : `Show all ${u.projects.length}`}
                </button>
              ) : null}
            </>
          )}
        </>
      )}
      {prune ? <PruneDialog onClose={() => setPrune(false)} /> : null}
    </Card>
  );
}

interface Preview {
  keep: number;
  versions: number;
  bytes: number;
  preview: RegistryImageVersion[];
}

/** The 409 `confirmation_required` of a cleanup below the policy, as a preview; anything else is an error. */
async function previewOf(keep: number): Promise<Preview | { queued: string }> {
  try {
    // keep < 2 without confirm_prune never deletes: the master answers with what would go.
    const res = await api.ops.cleanupRegistry({ body: { keep } });
    return { queued: res.job_id };
  } catch (err) {
    const d = err instanceof ApiError ? (err.details as Partial<Preview> & { reason?: string }) : undefined;
    if (d?.reason === 'confirmation_required') {
      return { keep, versions: d.versions ?? 0, bytes: d.bytes ?? 0, preview: d.preview ?? [] };
    }
    throw err;
  }
}

const KEEP_LABELS = { '1': 'Current only', '0': 'Nothing' } as const;

/** Prune beyond the policy: keep the current version only (or nothing), with the preview first. */
function PruneDialog({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient();
  const [keep, setKeep] = useState<'1' | '0'>('1');
  const preview = useQuery({
    queryKey: ['registry', 'prune-preview', keep],
    queryFn: () => previewOf(Number(keep)),
    gcTime: 0,
    staleTime: 0,
  });
  const del = useMutation({
    mutationFn: () => api.ops.cleanupRegistry({ body: { keep: Number(keep), confirm_prune: true } }),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: REGISTRY_USAGE_KEY });
      void qc.invalidateQueries({ queryKey: ['jobs'] });
    },
  });
  const p = preview.data && 'preview' in preview.data ? preview.data : null;
  const shown = p?.preview.slice(0, 50) ?? [];
  return (
    <Dialog
      title="Prune registry beyond the policy"
      size="wide"
      onClose={onClose}
      actions={
        del.data ? (
          <Button onClick={onClose}>Close</Button>
        ) : (
          <>
            <Button onClick={onClose}>Cancel</Button>
            <Button kind="danger" disabled={!p || p.versions === 0 || del.isPending} onClick={() => del.mutate()}>
              {p ? `Delete ${plural(p.versions, 'version')}` : 'Delete'}
            </Button>
          </>
        )
      }
    >
      <div className="space-y-3">
        <p>
          The cleanup keeps the current and the previous version of every image. Keeping fewer deletes versions a
          rollback would use; a later rollback rebuilds the image.
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-tx3">Keep per image</span>
          <Segmented
            label="Versions to keep per image"
            value={keep}
            options={['1', '0'] as const}
            labels={KEEP_LABELS}
            onChange={setKeep}
            disabled={del.isPending || !!del.data}
          />
        </div>
        {preview.error ? (
          <ErrorLine>{errorMessage(preview.error)}</ErrorLine>
        ) : !preview.data ? (
          <p className="text-tx3">Listing the registry…</p>
        ) : !p ? (
          <p className="text-tx3">Nothing beyond the policy.</p>
        ) : p.versions === 0 ? (
          <p className="text-tx3">Nothing to delete.</p>
        ) : (
          <>
            <ul className="divide-y divide-bd rounded-md border border-bd" aria-label="Versions to delete">
              {shown.map((v) => (
                <li
                  key={`${v.repository}@${v.digest}`}
                  className="flex min-w-0 items-center gap-2 px-3 py-2 text-[12px]"
                >
                  <span className="min-w-0 flex-1 truncate font-mono text-tx" title={`${v.repository}@${v.digest}`}>
                    {v.repository.split('/').at(-1)}
                    <span className="text-tx3"> · {v.tags.join(', ')}</span>
                  </span>
                  {v.created ? (
                    <span className="shrink-0 text-tx3 max-md:hidden" title={fullTime(v.created)}>
                      {ago(v.created)}
                    </span>
                  ) : null}
                  <span className="w-16 shrink-0 text-right font-mono text-tx2">{sizeText(v.size_bytes)}</span>
                </li>
              ))}
            </ul>
            {p.versions > shown.length ? (
              <p className="text-[12px] text-tx3">and {plural(p.versions - shown.length, 'more version')}</p>
            ) : null}
            <p className="text-[12px] text-tx2">
              {plural(p.versions, 'version')} · frees ≈ {sizeText(p.bytes)} · runs as a job
            </p>
          </>
        )}
        {del.error ? <ErrorLine>{errorMessage(del.error)}</ErrorLine> : null}
        {del.data ? (
          <p>
            <Link to={`/activity/jobs?job=${del.data.job_id}`} className="text-blue hover:underline">
              Prune queued — open job
            </Link>
          </p>
        ) : null}
      </div>
    </Dialog>
  );
}
