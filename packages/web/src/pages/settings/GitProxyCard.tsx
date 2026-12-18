/**
 * Settings › Diagnostics: load of the master's git proxy (task VM-857) from `GET /system/git-proxy` — clones, fetches
 * and pushes of runs running and waiting for a slot, the limits (config `git.proxy_*`) and counters since the master
 * started. Refreshes every 5 s while open.
 */
import { EntityLink } from '../../ui/EntityLink.js';
import { useQuery } from '@tanstack/react-query';
import type { GitProxyStats } from '@vibem/shared';
import { api, errorMessage } from '../../lib/api.js';
import { ago, fullTime } from '../../ui/format.js';
import { Card, CardHeader, Note, Pill } from '../../ui/kit.js';

export const GIT_PROXY_KEY = ['system', 'git-proxy'] as const;

/** `1.4 MiB`, `312 KiB`, `12 B`. */
export function byteSize(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KiB`;
  if (n < 1024 ** 3) return `${(n / 1024 / 1024).toFixed(1)} MiB`;
  return `${(n / 1024 ** 3).toFixed(2)} GiB`;
}

const seconds = (s: number) =>
  s < 60
    ? `${s} s`
    : s < 3600
      ? `${Math.floor(s / 60)} min ${s % 60} s`
      : `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`;

function Stat({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="min-w-0" title={hint}>
      <div className="text-[11px] uppercase tracking-wide text-tx3">{label}</div>
      <div className="font-mono text-[15px] text-tx">{value}</div>
    </div>
  );
}

export function GitProxyCard() {
  const q = useQuery({
    queryKey: GIT_PROXY_KEY,
    queryFn: () => api.ops.getGitProxyStats({}) as Promise<GitProxyStats>,
    refetchInterval: 5000,
  });
  const s = q.data;
  const busy = s ? s.active >= s.limits.max_active : false;
  return (
    <Card>
      <CardHeader
        title="Git proxy"
        right={
          s ? (
            <Pill tone={s.queued > 0 ? 'yellow' : busy ? 'blue' : 'green'}>
              {s.queued > 0 ? `${s.queued} waiting` : busy ? 'all slots in use' : 'free slots'}
            </Pill>
          ) : null
        }
      />
      {q.error ? (
        <Note tone="red">{errorMessage(q.error)}</Note>
      ) : !s ? (
        <Note>Loading…</Note>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-3 px-4 py-3 sm:grid-cols-4">
            <Stat
              label="Active"
              value={`${s.active} / ${s.limits.max_active}`}
              hint="Clones, fetches and pushes running now / git.proxy_max_active"
            />
            <Stat
              label="Queued"
              value={`${s.queued} / ${s.limits.max_queued}`}
              hint="Operations waiting for a slot / git.proxy_max_queued"
            />
            <Stat label="Served" value={String(s.totals.served)} hint={`Finished since ${fullTime(s.since)}`} />
            <Stat
              label="Sent"
              value={byteSize(s.bytes_down)}
              hint={`To runs since ${fullTime(s.since)}; ${byteSize(s.bytes_up)} received`}
            />
          </div>
          {s.operations.length ? (
            <ul className="divide-y divide-bd border-t border-bd">
              {s.operations.map((o) => (
                <li key={o.id} className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2 text-[13px]">
                  <Pill tone={o.state === 'active' ? 'blue' : 'yellow'}>
                    {o.state === 'active' ? 'running' : 'waiting'}
                  </Pill>
                  {/* The project and the run are links of their own (VM-2163; the old `/runs/<id>` had no page). */}
                  <span className="min-w-0 font-mono break-all">
                    <EntityLink to={{ kind: 'project', slug: o.project }}>{o.project}</EntityLink>
                    {`/${o.repo}`}
                  </span>
                  <span className="text-tx3">{o.service === 'receive-pack' ? 'push' : 'clone/fetch'}</span>
                  <EntityLink
                    to={{ kind: 'run', project: o.project, id: o.run_id }}
                    className="font-mono text-[12px] text-blue"
                    title={o.run_id}
                  >
                    {o.run_id.slice(-8)}
                  </EntityLink>
                  <span className="ml-auto font-mono text-[12px] text-tx3" title={fullTime(o.since)}>
                    {`${seconds(o.seconds)}${o.state === 'active' ? ` · ${byteSize(o.bytes_down + o.bytes_up)}` : ''}`}
                  </span>
                </li>
              ))}
            </ul>
          ) : null}
          <p className="border-t border-bd px-4 py-2 text-[12px] text-tx3">
            <span className="block max-w-[72ch]">
              {`Since the master started ${ago(s.since)}: peak ${s.peak_active} running, ${s.peak_queued} waiting; ` +
                `longest wait ${seconds(Math.round(s.wait_ms.max / 1000))}; ${s.totals.rejected_full + s.totals.wait_timeouts} refused as busy, ` +
                `${s.totals.op_timeouts} over ${s.limits.op_timeout_min} min, ${s.totals.errors} failed. Limits: git.proxy_* settings.`}
            </span>
          </p>
        </>
      )}
    </Card>
  );
}
