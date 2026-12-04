/**
 * Memory from data (task VM-442): the peak memory of the project's last runs per mode (p50/p95/max), the memory request
 * and limit the project uses now, and a suggestion (request p50 × 1.25, limit p95 × 1.25) applied with one click as
 * project overrides `resources.requests.memory_mb` / `resources.limits.memory_mb`.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ConfigDocument, PeakMemoryStats, Project, ProjectMemoryStats } from '@vibem/shared';
import { MEMORY_SUGGESTION_MIN_RUNS } from '@vibem/shared';
import { api, errorMessage } from '../../lib/api.js';
import { Card, CardHeader, Note, Pill } from '../../ui/kit.js';
import { Button } from '../controls.js';

const mbText = (v: number | null | undefined) =>
  v === null || v === undefined ? 'automatic' : v >= 1024 ? `${(v / 1024).toFixed(1)} GB` : `${Math.round(v)} MB`;

/** The memory request and limit the project's runs get now (effective config). */
export function currentMemory(doc: ConfigDocument | undefined): { request: number | null; limit: number | null } {
  const r = (
    doc?.effective as
      { resources?: { requests?: { memory_mb?: number | null }; limits?: { memory_mb?: number | null } } } | undefined
  )?.resources;
  return { request: r?.requests?.memory_mb ?? null, limit: r?.limits?.memory_mb ?? null };
}

function Row({ label, p }: { label: string; p: PeakMemoryStats }) {
  return (
    <tr className="border-t border-bd">
      <td className="py-1.5 pr-2 font-[600]">{label}</td>
      <td className="px-1.5 py-1.5 text-right font-mono whitespace-nowrap">{p.runs}</td>
      <td className="px-1.5 py-1.5 text-right font-mono whitespace-nowrap">{mbText(p.p50_mb)}</td>
      <td className="px-1.5 py-1.5 text-right font-mono whitespace-nowrap">{mbText(p.p95_mb)}</td>
      <td className="px-1.5 py-1.5 text-right font-mono whitespace-nowrap">{mbText(p.max_mb)}</td>
      <td className="py-1.5 pl-1.5 text-right">
        {p.oom ? (
          <Pill tone="red" title={`${p.oom} run(s) killed for their memory limit`}>
            {String(p.oom)}
          </Pill>
        ) : (
          '–'
        )}
      </td>
    </tr>
  );
}

export function MemoryStatsCard({ project, doc }: { project: Project; doc: ConfigDocument | undefined }) {
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: ['memory-stats', project.id],
    queryFn: () => api.ops.getProjectMemoryStats({ params: { id: project.id } }) as Promise<ProjectMemoryStats>,
  });
  const apply = useMutation({
    mutationFn: (s: { request_mb: number; limit_mb: number }) =>
      api.ops.patchProjectConfig(
        {
          params: { id: project.id },
          body: { resources: { requests: { memory_mb: s.request_mb }, limits: { memory_mb: s.limit_mb } } } as never,
        },
        doc ? { ifVersion: doc.version } : {},
      ),
    onSettled: () => void qc.invalidateQueries({ queryKey: ['config', 'project', project.id] }),
  });
  const now = currentMemory(doc);
  const s = q.data?.suggestion;
  const applied = !!s && now.request === s.request_mb && now.limit === s.limit_mb;
  return (
    <Card>
      <CardHeader
        title="Memory from data"
        right={q.data?.overall ? <span className="text-[12px] text-tx3">{`last ${q.data.last} runs`}</span> : null}
      />
      <div className="px-4 py-3 text-[13px]">
        {q.error ? (
          <Note tone="red">{errorMessage(q.error)}</Note>
        ) : !q.data ? (
          <Note>Loading…</Note>
        ) : !q.data.overall ? (
          // One sentence for the empty case (VM-427): not the same fact again as '0 of the last 0 ended runs'.
          <p className="text-tx2" data-testid="memory-stats-empty">
            {`No run of this project has measured its peak memory yet; a suggestion needs ${MEMORY_SUGGESTION_MIN_RUNS} such runs.`}
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table aria-label="Peak memory per mode" className="w-full text-left">
              <thead className="text-[11px] tracking-wide text-tx3 uppercase">
                <tr>
                  <th className="pr-2 pb-1 font-[600]">Mode</th>
                  <th className="px-1.5 pb-1 text-right font-[600]">Runs</th>
                  <th className="px-1.5 pb-1 text-right font-[600]">p50</th>
                  <th className="px-1.5 pb-1 text-right font-[600]">p95</th>
                  <th className="px-1.5 pb-1 text-right font-[600]">Max</th>
                  <th className="pb-1 pl-1.5 text-right font-[600]">OOM</th>
                </tr>
              </thead>
              <tbody>
                {q.data.modes.map((m) => (
                  <Row key={m.mode} label={m.mode} p={m} />
                ))}
                <Row label="All" p={q.data.overall} />
              </tbody>
            </table>
          </div>
        )}
        {q.data ? (
          <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-bd pt-3">
            <div className="min-w-0 flex-1 basis-[260px] text-tx2">
              <div>
                Now: request <b className="text-tx">{mbText(now.request)}</b>, limit{' '}
                <b className="text-tx">{mbText(now.limit)}</b>
              </div>
              {s ? (
                <div data-testid="memory-suggestion">
                  Suggested: request <b className="text-tx">{mbText(s.request_mb)}</b> (p50 × 1.25), limit{' '}
                  <b className="text-tx">{mbText(s.limit_mb)}</b> (p95 × 1.25)
                </div>
              ) : q.data.overall ? (
                <div className="text-tx3">{q.data.reason}</div>
              ) : null}
            </div>
            {s ? (
              <Button kind="primary" disabled={apply.isPending || applied || !doc} onClick={() => apply.mutate(s)}>
                {applied ? 'Applied' : 'Apply'}
              </Button>
            ) : null}
          </div>
        ) : null}
        {apply.error ? <p className="mt-2 text-[12px] text-red">{errorMessage(apply.error)}</p> : null}
      </div>
    </Card>
  );
}
