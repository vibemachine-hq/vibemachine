/**
 * Memory from data (task VM-442): the peak memory of the project's last runs per mode (p50/p95/max), the memory request
 * and limit the project uses now, and a suggestion (request p50 × 1.25, limit p95 × 1.25) applied with one click as
 * project overrides `resources.requests.memory_mb` / `resources.limits.memory_mb`. VM-980: each mode's measured default
 * (VM-974: p50/p95 × 1.25 of that mode's runs, used while neither the project nor the global config sets the key) in a
 * "Default req / limit" column, and a line saying which layer overrides it when one does.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ConfigDocument, PeakMemoryStats, Project, ProjectMemoryStats } from '@vibem/shared';
import { MEMORY_SUGGESTION_MIN_RUNS } from '@vibem/shared';
import { api, errorMessage } from '../../lib/api.js';
import { Card, CardHeader, ErrorLine, Note, Pill } from '../../ui/kit.js';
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

export type MemorySource = 'project' | 'global' | null;

/** Which config layer sets the memory request and limit (VM-974: a set value wins over the measured default). */
export function memorySetBy(doc: ConfigDocument | undefined): { request: MemorySource; limit: MemorySource } {
  const src = (path: string): MemorySource => {
    const s = doc?.explain?.find((e) => e.path === path)?.source;
    return s === 'project' || s === 'global' ? s : null;
  };
  return { request: src('resources.requests.memory_mb'), limit: src('resources.limits.memory_mb') };
}

/** `The project config sets the request: runs of every mode get it instead of …` (null when neither is set). */
export function overrideText(set: { request: MemorySource; limit: MemorySource }): string | null {
  if (!set.request && !set.limit) return null;
  const what = set.request && set.limit ? 'request and limit' : set.request ? 'request' : 'limit';
  const lead =
    set.request && set.limit && set.request !== set.limit
      ? `The ${set.request} config sets the request, the ${set.limit} config the limit`
      : `The ${set.request ?? set.limit} config sets the ${what}`;
  const rest = set.request && set.limit ? '' : `; the measured ${set.request ? 'limit' : 'request'} still applies`;
  return `${lead}: runs of every mode get it instead of the measured ${what}${rest}.`;
}

type ModeSuggestion = { request_mb: number; limit_mb: number } | null | undefined;

function DefaultCell({ s, set }: { s: ModeSuggestion; set: { request: MemorySource; limit: MemorySource } }) {
  if (s === undefined) return <td className="px-1.5 py-1.5 text-right" />;
  if (s === null) {
    return (
      <td
        className="px-1.5 py-1.5 text-right text-tx3"
        title={`Fewer than ${MEMORY_SUGGESTION_MIN_RUNS} measured runs of this mode: the config's value applies`}
      >
        –
      </td>
    );
  }
  const part = (v: number, over: MemorySource) => (
    <span className={over ? 'text-tx3 line-through' : ''} title={over ? `Overridden by the ${over} config` : undefined}>
      {mbText(v)}
    </span>
  );
  return (
    <td className="px-1.5 py-1.5 text-right font-mono whitespace-nowrap">
      {part(s.request_mb, set.request)}
      <span className="text-tx3"> / </span>
      {part(s.limit_mb, set.limit)}
    </td>
  );
}

function Row({
  label,
  p,
  s,
  set,
}: {
  label: string;
  p: PeakMemoryStats;
  s: ModeSuggestion;
  set: { request: MemorySource; limit: MemorySource };
}) {
  return (
    <tr className="border-t border-bd">
      <td className="py-1.5 pr-2 font-[600]">{label}</td>
      <td className="px-1.5 py-1.5 text-right font-mono whitespace-nowrap">{p.runs}</td>
      <td className="px-1.5 py-1.5 text-right font-mono whitespace-nowrap">{mbText(p.p50_mb)}</td>
      <td className="px-1.5 py-1.5 text-right font-mono whitespace-nowrap">{mbText(p.p95_mb)}</td>
      <td className="px-1.5 py-1.5 text-right font-mono whitespace-nowrap">{mbText(p.max_mb)}</td>
      <DefaultCell s={s} set={set} />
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

/** A key the config leaves unset follows each mode's measured default; the shipped value is the fallback. */
function NowValue({ v, perMode }: { v: number | null; perMode: boolean }) {
  if (!perMode) return <b className="text-tx">{mbText(v)}</b>;
  return (
    <>
      <b className="text-tx">the mode&apos;s default</b>
      {` (else ${mbText(v)})`}
    </>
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
  const set = memorySetBy(doc);
  const override = overrideText(set);
  // Some mode has a measured default: an unset key follows it (VM-974).
  const measured = !!q.data?.modes.some((m) => m.suggestion);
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
            <table aria-label="Peak memory per mode" className="w-full text-start">
              <thead className="text-[11px] tracking-wide text-tx3 uppercase">
                <tr>
                  <th className="pr-2 pb-1 font-[600]">Mode</th>
                  <th className="px-1.5 pb-1 text-right font-[600]">Runs</th>
                  <th className="px-1.5 pb-1 text-right font-[600]">p50</th>
                  <th className="px-1.5 pb-1 text-right font-[600]">p95</th>
                  <th className="px-1.5 pb-1 text-right font-[600]">Max</th>
                  <th
                    className="px-1.5 pb-1 text-right font-[600] whitespace-nowrap"
                    title="What runs of this mode get while the config leaves the memory unset: p50 / p95 × 1.25"
                  >
                    Default req / limit
                  </th>
                  <th className="pb-1 pl-1.5 text-right font-[600]">OOM</th>
                </tr>
              </thead>
              <tbody>
                {q.data.modes.map((m) => (
                  <Row key={m.mode} label={m.mode} p={m} s={m.suggestion ?? null} set={set} />
                ))}
                <Row label="All" p={q.data.overall} s={undefined} set={set} />
              </tbody>
            </table>
          </div>
        )}
        {q.data ? (
          <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-bd pt-3">
            <div className="min-w-0 flex-1 basis-[260px] text-tx2">
              <div>
                Now: request <NowValue v={now.request} perMode={measured && !set.request} />, limit{' '}
                <NowValue v={now.limit} perMode={measured && !set.limit} />
              </div>
              {override && q.data.modes.some((m) => m.suggestion) ? (
                <div data-testid="memory-override">{override}</div>
              ) : null}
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
        {apply.error ? <ErrorLine className="mt-2 text-[12px]">{errorMessage(apply.error)}</ErrorLine> : null}
      </div>
    </Card>
  );
}
