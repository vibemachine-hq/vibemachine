/**
 * Node page › Resources: the table of the node's CPU, memory, disk and PIDs (DESIGN `NodeResources`, VM-2799) — one row
 * per resource with its bar, one column per number, memory and disk in GB with one decimal. Read-only: the values are
 * changed in one place, the node's Settings tab. The disk row also says what fills the disk and opens Free disk space
 * (VM-2822). In a narrow card (phones, a small window) each row is a block with its numbers three by three.
 */
import { reserveExplanation, type Node } from '@vibem/shared';
import { Pencil } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import { ago } from '../ui/format.js';
import { Card, CardHeader, Pill } from '../ui/kit.js';
import { useCatalogText } from '../ui/simple.js';
import { useLiveSearchParams } from '../ui/searchParams.js';
import { Button } from './controls.js';
import { FREE_DISK_PARAM, FreeDiskDialog, freeDiskBlocked } from './NodeFreeDisk.js';
import { type StackRow, resourceRows, nodeState, memoryCountedText, mb } from './nodeModel.js';

const UNIT: Record<StackRow['key'], string> = { cpus: 'cores', memory: 'GB', disk: 'GB', pids: '' };

/** A number of the table without its unit, which stands beside the row's name: `7.9`, `0.8`, `8192`; `–` for none. */
export function resourceNumber(key: StackRow['key'], v: number | null): string {
  if (v === null || !Number.isFinite(v)) return '–';
  if (key === 'pids') return String(Math.round(v));
  return (key === 'memory' ? v / 1024 : v).toFixed(1);
}

type Column = 'reserve' | 'allocatable' | 'perRunMax';
const STORED = { cpus: 'cpus', memory: 'memory_mb', disk: 'disk_gb', pids: 'pids' } as const;

/** Whether the owner set this number on the node; else it is the default or what the machine has. */
export function isResourceSet(resources: Node['resources'], col: Column, row: StackRow['key']): boolean {
  const section = col === 'perRunMax' ? resources.limits_per_run_max : resources[col];
  return (section as Record<string, number | undefined> | undefined)?.[STORED[row]] !== undefined;
}

const COLUMNS: readonly { label: string; get: (r: StackRow) => number | null; set?: Column }[] = [
  { label: 'Total', get: (r) => r.total },
  { label: 'Reserve', get: (r) => r.reserve, set: 'reserve' },
  { label: 'Allocatable', get: (r) => r.allocatable, set: 'allocatable' },
  { label: 'Requested', get: (r) => r.requested },
  { label: 'Used', get: (r) => r.used },
  { label: 'Per-run max', get: (r) => r.perRunMax, set: 'perRunMax' },
];

function ResourceStack({ row }: { row: StackRow }) {
  const scale = Math.max(row.total ?? 0, row.allocatable ?? 0, row.requested ?? 0, row.used ?? 0);
  const at = (v: number | null) => (v === null || scale <= 0 ? null : Math.min(100, (v / scale) * 100));
  const alloc = at(row.allocatable);
  const req = at(row.requested);
  const used = at(row.used);
  return (
    <div
      className="relative h-3 overflow-hidden rounded bg-s3"
      role="img"
      aria-label={`${row.label}: requested ${resourceNumber(row.key, row.requested)} of ${resourceNumber(row.key, row.allocatable)} ${UNIT[row.key]} allocatable`}
    >
      {req !== null && (
        <span
          className="absolute inset-y-0 left-0"
          style={{ width: `${req}%`, background: 'color-mix(in srgb, var(--ac) 45%, transparent)' }}
        />
      )}
      {used !== null && (
        <span className="absolute bottom-0 left-0 h-1.5" style={{ width: `${used}%`, background: 'var(--teal)' }} />
      )}
      {alloc !== null && (
        <span
          className="absolute inset-y-0 border-r-2 border-dashed border-tx2"
          style={{ left: 0, width: `${alloc}%` }}
        />
      )}
    </div>
  );
}

const NARROW_ROW =
  '@max-[620px]:grid @max-[620px]:grid-cols-3 @max-[620px]:gap-x-3 @max-[620px]:gap-y-2 @max-[620px]:px-4';
const NARROW_WIDE = '@max-[620px]:col-span-3 @max-[620px]:p-0';

export function ResourcesCard({ node }: { node: Node }) {
  const words = useCatalogText();
  const rows = resourceRows(node);
  // The live "used" share of an unreachable node is an old heartbeat: greyed like the meters (task 342).
  const stale = nodeState(node) === 'unreachable';
  const settings = `/nodes/${encodeURIComponent(node.id)}/settings?section=`;
  const counted = memoryCountedText(node);
  const anySet = rows.some((r) => COLUMNS.some((c) => c.set && isResourceSet(node.resources, c.set, r.key)));
  return (
    <Card>
      <CardHeader
        title="Resources"
        right={
          <>
            <span className="flex flex-wrap gap-x-2 max-md:hidden">
              <span style={{ color: 'var(--ac)' }}>■ requested</span>
              <span style={{ color: 'var(--teal)' }}>■ used</span>
              <span>┊ allocatable</span>
            </span>
            <Link
              to={`${settings}capacity`}
              className="inline-flex h-8 items-center gap-1.5 rounded-md border border-bd bg-s2 px-3 text-[12px] font-medium text-tx hover:bg-s3 max-md:h-11"
            >
              <Pencil size={13} aria-hidden="true" /> Edit in Settings
            </Link>
          </>
        }
      />
      <div className="@container">
        <table className="w-full text-[13px] @max-[620px]:block" aria-label="Resources">
          <thead className="text-[12px] text-tx3 @max-[620px]:hidden">
            <tr className="border-b border-bd">
              <th className="py-2 pr-2 pl-4 text-start font-normal">Resource</th>
              {COLUMNS.map((c) => (
                <th
                  key={c.label}
                  className="w-[78px] px-2 py-2 text-end font-normal whitespace-nowrap last:w-[106px] last:pr-4"
                >
                  {c.label}
                </th>
              ))}
            </tr>
          </thead>
          {rows.map((r) => (
            <tbody key={r.key} className="border-b border-bd last:border-b-0 @max-[620px]:block @max-[620px]:py-3">
              <tr className={NARROW_ROW}>
                <th scope="row" className={`py-3 pr-4 pl-4 text-start font-normal ${NARROW_WIDE}`}>
                  <span className="mb-1.5 flex flex-wrap items-center gap-x-2 gap-y-1">
                    <span>
                      <span className="font-[650]">{r.label}</span>
                      {UNIT[r.key] ? <span className="text-[12px] text-tx3">{`, ${UNIT[r.key]}`}</span> : null}
                    </span>
                    {r.key === 'disk' ? <DiskPills node={node} /> : null}
                  </span>
                  <span
                    className={`block ${stale ? 'opacity-60 grayscale' : ''}`}
                    title={stale ? 'last heartbeat' : undefined}
                  >
                    <ResourceStack row={r} />
                  </span>
                </th>
                {COLUMNS.map((c) => {
                  const set = !!c.set && isResourceSet(node.resources, c.set, r.key);
                  return (
                    <td
                      key={c.label}
                      title={set ? words('set on this node') : undefined}
                      className={`px-2 py-3 text-end font-mono text-[12px] whitespace-nowrap tabular-nums last:pr-4 @max-[620px]:p-0 @max-[620px]:text-start @max-[620px]:last:pr-0 ${set ? 'font-semibold text-tx' : 'text-tx2'}`}
                    >
                      <span className="block font-sans font-normal text-tx3 @min-[620px]:hidden">{c.label}</span>
                      {resourceNumber(r.key, c.get(r))}
                    </td>
                  );
                })}
              </tr>
              {(r.key === 'memory' && counted) || r.key === 'disk' ? (
                <tr className={NARROW_ROW}>
                  <td colSpan={COLUMNS.length + 1} className={`px-4 pb-3 ${NARROW_WIDE} @max-[620px]:pt-2`}>
                    {r.key === 'disk' ? (
                      <DiskDetails node={node} />
                    ) : (
                      <p className="text-[12px] break-words text-tx2" data-testid="memory-counted">
                        {counted}
                      </p>
                    )}
                  </td>
                </tr>
              ) : null}
            </tbody>
          ))}
        </table>
      </div>
      <p className="border-t border-bd px-4 py-2.5 text-[12px] text-tx3" data-testid="reserve-explanation">
        {anySet ? words('Bold numbers are set on this node. ') : null}
        Reserve: {words(reserveExplanation(node.resources))}{' '}
        <Link to={`${settings}per_run`} className="text-blue hover:underline">
          Per-run limits
        </Link>
      </p>
    </Card>
  );
}

function DiskPills({ node: n }: { node: Node }) {
  const d = n.effective_resources.disk;
  return (
    <>
      {d.accepting_runs ? null : <Pill tone="red">no new runs</Pill>}
      {d.pressure ? (
        <Pill tone="yellow">GC pressure</Pill>
      ) : d.below_floor ? (
        <Pill tone="red">host disk low</Pill>
      ) : null}
    </>
  );
}

/** MB of 1024² bytes as Docker's command line writes a size: `119.5 GB`. */
export const dockerSize = (mib: number) => {
  const mb = (mib * 1024 * 1024) / 1e6;
  return mb >= 1000 ? `${(mb / 1000).toFixed(1)} GB` : `${mb.toFixed(1)} MB`;
};

/** Under the disk row: what of the disk is free on the host, what VibeMachine's part is made of, Free disk space. */
function DiskDetails({ node: n }: { node: Node }) {
  const free = n.effective_resources.disk.host_free_pct;
  const u = n.last_heartbeat?.disk_usage;
  const parts: [string, string][] = [['Host free', free !== null ? `${free}%` : '–']];
  if (u) {
    const sizes: [string, number | undefined][] = [
      ['Images', u.images_mb],
      ['Caches', u.caches_mb],
      ['Workspaces', u.workspaces_mb],
      ['Project files', u.project_files_mb],
      ['Nix store', u.nix_mb],
    ];
    for (const [label, v] of sizes) if (v !== undefined) parts.push([label, mb(v)]);
  }
  const docker: [string, number][] = u?.docker
    ? [
        ['All of Docker', u.docker.total_mb],
        ['Docker images', u.docker.images_mb],
        ['Build cache', u.docker.build_cache_mb],
        ['Containers', u.docker.containers_mb],
        ['Volumes', u.docker.volumes_mb],
      ]
    : [];
  // In the URL (VM-2822): the disk problem and the self-test link straight to the dialog.
  const [params, setParams] = useLiveSearchParams();
  const setOpen = (open: boolean) =>
    setParams(
      (p) => {
        const next = new URLSearchParams(p);
        if (open) next.set(FREE_DISK_PARAM, 'disk');
        else next.delete(FREE_DISK_PARAM);
        return next;
      },
      { replace: true },
    );
  const blocked = freeDiskBlocked(n, nodeState(n));
  // Open stays open: a heartbeat that comes late must not take the result away.
  const [opened, setOpened] = useState(false);
  const wanted = params.get(FREE_DISK_PARAM) === 'disk';
  const open = wanted && (opened || !blocked);
  if (open !== opened) setOpened(open);
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 text-[12px]">
      <div className="min-w-0">
        <dl className="flex flex-wrap gap-x-4 gap-y-1">
          {parts.map(([label, value]) => (
            <div key={label} className="flex gap-1.5">
              <dt className="text-tx3">{label}</dt>
              <dd className="font-mono text-tx2">{value}</dd>
            </div>
          ))}
        </dl>
        {docker.length ? (
          <dl className="mt-1 flex flex-wrap gap-x-4 gap-y-1" data-testid="docker-usage">
            {docker.map(([label, v]) => (
              <div key={label} className="flex gap-1.5">
                <dt className="text-tx3">{label}</dt>
                <dd className="font-mono text-tx2">{mb(v)}</dd>
              </div>
            ))}
          </dl>
        ) : null}
        {u?.docker ? (
          // Sizes here have 1024 MB to the GB, Docker's command line 1000: without this line the two seem to disagree.
          <p className="mt-0.5 text-tx3">{`docker system df shows ${dockerSize(u.docker.total_mb)} in total (1 GB = 1000 MB there)`}</p>
        ) : null}
        {u ? <p className="mt-0.5 text-tx3">{`Measured ${ago(u.measured_at)}`}</p> : null}
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        {blocked ? <p className="text-tx3">{blocked}</p> : null}
        <Button disabled={blocked !== null} onClick={() => setOpen(true)}>
          Free disk space…
        </Button>
      </div>
      {open ? <FreeDiskDialog node={n} onClose={() => setOpen(false)} /> : null}
    </div>
  );
}
