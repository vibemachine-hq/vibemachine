/** What other pages show about nodes, apart from the Nodes page itself (VM-3085). */
import { useNodesQuery } from '../ui/nodeDown.js';
import { type Node } from '@vibem/shared';
import { plural } from '../ui/format.js';
import { toneVar } from '../ui/kit.js';
import { useNodeText } from '../ui/simple.js';

export const NODES_KEYS = {
  list: ['nodes', 'list'] as const,
  detail: (id: string) => ['nodes', 'detail', id] as const,
};

/** A heartbeat older than this shows the node as unreachable. */
export const HEARTBEAT_STALE_MS = 120_000;

/** Displayed state: the stored status, or `unreachable` when the last heartbeat is missing or older than 2 min. */
export function nodeState(node: Pick<Node, 'status' | 'last_heartbeat'>, now = Date.now()): string {
  const at = node.last_heartbeat?.at;
  if (!at || now - Date.parse(at) > HEARTBEAT_STALE_MS) return 'unreachable';
  return node.status;
}

export type StackRow = {
  key: 'cpus' | 'memory' | 'disk' | 'pids';
  label: string;
  total: number | null;
  reserve: number | null;
  allocatable: number | null;
  requested: number | null;
  used: number | null;
  perRunMax: number | null;
};

/**
 * How placement counts the node's run memory (VM-1311), under the Memory row: `Placement counts 2.0 GB of 12.0 GB
 * reserved · used mode: peak 0.8 GB + 30 %`; null without active runs or from older masters.
 */
export function memoryCountedText(node: Pick<Node, 'runs_resources'>): string | null {
  const m = node.runs_resources?.memory;
  if (!m || node.runs_resources?.active_runs === 0) return null;
  const gb = (v: number) => `${(v / 1024).toFixed(1)} GB`;
  const how =
    m.mode === 'used'
      ? `used mode${m.used_mb !== null ? `: peak ${gb(m.used_mb)} + ${m.headroom_pct ?? 0} %` : ''}`
      : m.fallback
        ? `reserved mode for now: ${m.fallback}`
        : 'reserved mode';
  return `Placement counts ${gb(m.counted_mb)} of ${gb(m.reserved_mb)} reserved · ${how}`;
}

/**
 * Resource rows of a node (DESIGN `ResourceStack`): memory in MB, disk in GB. Used CPU = heartbeat CPU % of the
 * detected cores; used memory = total − free; used disk = what VibeMachine uses on the node (heartbeat `disk_usage`).
 */
export function resourceRows(
  node: Pick<Node, 'effective_resources' | 'runs_resources' | 'last_heartbeat'>,
): StackRow[] {
  const e = node.effective_resources;
  const req = node.runs_resources?.requested;
  const hb = node.last_heartbeat;
  const cpuUsed = hb?.cpu !== undefined && e.totals.cpus !== null ? (hb.cpu / 100) * e.totals.cpus : null;
  return [
    {
      key: 'cpus',
      label: 'CPU',
      total: e.totals.cpus,
      reserve: e.reserve.cpus,
      allocatable: e.allocatable.cpus,
      requested: req?.cpus ?? null,
      used: cpuUsed,
      perRunMax: e.limits_per_run_max.cpus,
    },
    {
      key: 'memory',
      label: 'Memory',
      total: e.totals.memory_mb,
      reserve: e.reserve.memory_mb,
      allocatable: e.allocatable.memory_mb,
      requested: req?.memory_mb ?? null,
      used: hb?.ram ? hb.ram.total_mb - hb.ram.free_mb : null,
      perRunMax: e.limits_per_run_max.memory_mb,
    },
    {
      key: 'disk',
      label: 'Disk',
      total: e.totals.disk_gb,
      reserve: e.reserve.disk_gb,
      allocatable: e.allocatable.disk_gb,
      requested: req?.disk_gb ?? null,
      used: e.disk.used_mb !== null ? e.disk.used_mb / 1024 : null,
      perRunMax: e.limits_per_run_max.disk_gb,
    },
    {
      key: 'pids',
      label: 'PIDs',
      total: e.totals.pids,
      reserve: null,
      allocatable: e.allocatable.pids,
      requested: req?.pids ?? null,
      used: null,
      perRunMax: null,
    },
  ];
}

/**
 * `2.5` cores, `5.0 GB` (from MB), `120 GB`, `8192`. Memory and disk share one style (task 349): zero is `0 GB`, from
 * 10 GB on whole gigabytes (a 448.8 GB budget and 449 GB allocatable read the same).
 */
export function amount(key: StackRow['key'], v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  switch (key) {
    case 'cpus':
      return `${Number(v.toFixed(1))}`;
    case 'memory':
      if (v === 0) return '0 GB';
      if (v < 1024) return `${Math.round(v)} MB`;
      return v >= 10 * 1024 ? `${Math.round(v / 1024)} GB` : `${(v / 1024).toFixed(1)} GB`;
    case 'disk':
      return `${Number(v.toFixed(v >= 10 ? 0 : 1))} GB`;
    default:
      return String(Math.round(v));
  }
}

/** MB → `1.2 GB` / `350 MB`. */
export function mb(v: number | null | undefined): string {
  return amount('memory', v);
}

export function useNodeList() {
  return useNodesQuery();
}

/**
 * Work runs against `capacity.max_runs` and the sessions beside them (task VM-490: controller and chat sessions do not
 * take a run slot). An older master without `work_runs` counts every run as work.
 */
export function nodeRunCounts(n: Pick<Node, 'runs_resources' | 'last_heartbeat'>): { work: number; sessions: number } {
  const total = n.runs_resources?.active_runs ?? n.last_heartbeat?.running_runs?.length ?? 0;
  const work = n.runs_resources?.work_runs ?? total;
  return { work, sessions: Math.max(0, total - work) };
}

/** `3` or `3 runs`, plus `· 1 session` when sessions run beside them. */
export function nodeRunsText(n: Pick<Node, 'runs_resources' | 'last_heartbeat'>, unit = false): string {
  const { work, sessions } = nodeRunCounts(n);
  return `${unit ? plural(work, 'run') : work}${sessions ? ` · ${plural(sessions, 'session')}` : ''}`;
}

/** Overview (VM-220): the glance — health, load, runs, updates — then live meters, runs, pending updates, self-test. */
export const PROBLEM_TONE = { error: 'red', warning: 'yellow', info: 'blue' } as const;

/**
 * The node's most serious problem as one short line (Nodes list, task VM-469; Dashboard Nodes card, VM-608); its message
 * as the tooltip.
 */
export function MainProblem({ node: n, className = '' }: { node: Node; className?: string }) {
  const nodeText = useNodeText();
  const p = n.problems?.[0];
  if (!p) return null;
  return (
    <div
      className={`mt-1 max-w-[260px] truncate text-[11.5px] font-medium ${className}`}
      style={{ color: toneVar(PROBLEM_TONE[p.severity]) }}
      title={nodeText(p.message)}
    >
      {nodeText(p.title)}
      {n.problems!.length > 1 ? <span className="text-tx3">{` · +${n.problems!.length - 1} more`}</span> : null}
    </div>
  );
}
