/**
 * Run resources (SPEC §4.7.1, tasks 212, VM-130, VM-303): requests/limits from the effective config, resolved per
 * node. CPU and memory limits that are null (the default) take the node's per-run max (or its per-run default) — not
 * shared with the node's other runs: limits may sum above the node's RAM (overcommit; the hard per-run limit and the
 * runs' OOM score protect the host, owner decision 2026-12-01). A configured limit above the per-run max is capped
 * with a note, never left waiting. Placement packs runs by their requests against the node's allocatable.
 */
import { nodeSetting, RUN_REQUEST_FALLBACK, type Config, type Node, type Run, type RunResources } from '@vibem/shared';

/** Runs that count toward a node's `capacity.max_runs` (as placement counts them); the rest are sessions. */
const WORK_MODES: ReadonlySet<string> = new Set(['dev', 'test', 'merge']);

const KEYS = ['cpus', 'memory_mb', 'pids', 'disk_gb'] as const;
type Key = (typeof KEYS)[number];
const MAX_KEYS = ['cpus', 'memory_mb', 'disk_gb'] as const;
const UNIT: Record<Key, string> = { cpus: ' CPUs', memory_mb: ' MB', pids: ' PIDs', disk_gb: ' GB' };
const fmt = (k: Key, n: number) => {
  const v = Math.round(n * 100) / 100;
  return `${v}${k === 'cpus' && v === 1 ? ' CPU' : UNIT[k]}`;
};
/** Resource names in messages; the unit comes with the amount (`memory 4096 MB > 3072 MB`, task 275). */
const LABEL: Record<Key, string> = { cpus: 'cpus', memory_mb: 'memory', pids: 'pids', disk_gb: 'disk' };

/** Limits of a run before placement: CPU/memory null = automatic (the node's per-run max, task VM-130). */
export interface WantedResources {
  limits: { cpus: number | null; memory_mb: number | null; pids: number; disk_gb: number };
  requests: Record<Key, number>;
  /** Where values came from (e.g. measured per-mode memory, task VM-974); copied into `resources.notes`. */
  notes?: string[] | undefined;
}

/**
 * Limits for nodes that do not report their per-run max yet (no heartbeat): the fixed defaults from before task
 * VM-130, so an automatic limit is still a hard one (CLAUDE.md hard rule 4).
 */
export const AUTO_LIMIT_UNKNOWN_NODE = { cpus: 2, memory_mb: 3072 } as const;

/**
 * Requests and limits of a run from the effective config: a missing request is the limit (or
 * {@link RUN_REQUEST_FALLBACK} under an automatic limit), a request above an explicit limit is capped at it (e.g. a
 * 2048 MB request under a project limit of 1024 MB).
 */
export function runResources(config: { resources: Pick<Config['resources'], 'limits' | 'requests'> }): WantedResources {
  const { limits, requests } = config.resources;
  const req = (k: Key) => {
    const limit = limits[k];
    const fallback = k === 'cpus' || k === 'memory_mb' ? RUN_REQUEST_FALLBACK[k] : null;
    const r = requests[k] ?? limit ?? fallback!;
    return limit === null ? r : Math.min(r, limit);
  };
  // GPUs are not a limit Docker enforces: placement and dispatch read `resources.limits.gpu` (task VM-271).
  const { cpus, memory_mb, pids, disk_gb } = limits;
  return {
    limits: { cpus, memory_mb, pids, disk_gb },
    requests: { cpus: req('cpus'), memory_mb: req('memory_mb'), pids: req('pids'), disk_gb: req('disk_gb') },
  };
}

/** Summed requests of runs (runs from before task 212 have none and count as 0). */
export function requestedBy(runs: readonly Pick<Run, 'resources'>[]): Record<Key, number> {
  const sum: Record<Key, number> = { cpus: 0, memory_mb: 0, pids: 0, disk_gb: 0 };
  for (const r of runs) for (const k of KEYS) sum[k] += r.resources?.requests[k] ?? 0;
  return sum;
}

/**
 * The resources a run gets on this node (tasks VM-130, VM-303). Explicit limits above the node's per-run max are
 * capped at it; automatic ones take the per-run max (or the node's per-run default), whatever other runs hold — only
 * requests reserve (placement). Requests never exceed the limit. `notes` say what was capped (run log,
 * `resources.notes`).
 */
export function resolveRunResources(
  node: Pick<Node, 'name' | 'effective_resources'> & Partial<Pick<Node, 'settings'>>,
  wanted: WantedResources,
): RunResources {
  const max = node.effective_resources.limits_per_run_max;
  const notes: string[] = [...(wanted.notes ?? [])];
  const auto: ('cpus' | 'memory_mb')[] = [];
  const limits = { ...wanted.limits } as Record<Key, number | null>;
  for (const k of MAX_KEYS) {
    const want = wanted.limits[k];
    const m = max[k];
    if (want === null) {
      const key = k as 'cpus' | 'memory_mb';
      auto.push(key);
      // The node's per-run default (task VM-134), never above its per-run max.
      const preset = nodeSetting(node.settings, `per_run_default.${key}`);
      limits[k] = preset !== null ? (m === null ? preset : Math.min(preset, m)) : (m ?? AUTO_LIMIT_UNKNOWN_NODE[key]);
      if (preset === null && m === null) {
        notes.push(`${LABEL[k]}: ${node.name} reports no per-run max yet, so ${fmt(k, limits[k]!)}`);
      }
    } else if (m !== null && want > m) {
      limits[k] = m;
      notes.push(`${LABEL[k]} limit ${fmt(k, want)} capped at ${node.name}'s per-run max ${fmt(k, m)}`);
    }
  }
  const resolved = limits as Record<Key, number>;
  const requests = Object.fromEntries(KEYS.map((k) => [k, Math.min(wanted.requests[k], resolved[k])])) as Record<
    Key,
    number
  >;
  return {
    limits: resolved,
    requests,
    ...(auto.length ? { auto } : {}),
    ...(notes.length ? { notes } : {}),
  };
}

/**
 * Why the node cannot take a run with these resources, or null when it fits. `active` = the node's queued, starting
 * and running runs. Limits never refuse a run (task VM-130: they are capped at the per-run max); the requests must
 * fit the node's allocatable minus what its active runs request. Unknown node amounts (no heartbeat yet) are not
 * checked.
 */
export function resourceRefusal(
  node: Pick<Node, 'name' | 'effective_resources'> & Partial<Pick<Node, 'settings'>>,
  wanted: WantedResources,
  active: readonly Pick<Run, 'resources'>[],
  /** The owner starts it anyway (task VM-177): only the per-run max refuses, not the requests sum. */
  overcommit = false,
): string | null {
  const resources = resolveRunResources(node, wanted);
  return overcommit ? null : resourceShortfall(node, resources, active);
}

/**
 * What the node's allocatable resources lack for this run on top of its active runs (`not enough allocatable
 * resources (…)`), or null when they suffice — the refusal a forced start overrides (task VM-177).
 */
export function resourceShortfall(
  node: Pick<Node, 'effective_resources'>,
  resources: RunResources,
  active: readonly Pick<Run, 'resources'>[],
): string | null {
  const alloc = node.effective_resources.allocatable;
  const used = requestedBy(active);
  const short = KEYS.filter((k) => alloc[k] !== null && used[k] + resources.requests[k] > alloc[k]);
  if (short.length > 0) {
    return `not enough allocatable resources (${short
      .map(
        (k) =>
          `${LABEL[k]}: ${fmt(k, used[k])} requested by ${active.length} active run${active.length === 1 ? '' : 's'} + ${fmt(k, resources.requests[k])} > ${fmt(k, alloc[k]!)}`,
      )
      .join(', ')})`;
  }
  return null;
}

/**
 * How tightly the run fits the node (task VM-18, least waste): the largest share of the node's free allocatable CPU or
 * memory (allocatable minus its active runs' requests) that the run's requests take, 0–1. Null when the node reports
 * neither amount or nothing is free (the fit check refuses such a node anyway).
 */
export function requestShare(
  node: Pick<Node, 'effective_resources'>,
  resources: Pick<RunResources, 'requests'>,
  active: readonly Pick<Run, 'resources'>[],
): number | null {
  const alloc = node.effective_resources.allocatable;
  const used = requestedBy(active);
  let share: number | null = null;
  for (const k of ['cpus', 'memory_mb'] as const) {
    const a = alloc[k];
    if (a === null) continue;
    const free = a - used[k];
    if (free <= 0) continue;
    share = Math.max(share ?? 0, Math.min(1, resources.requests[k] / free));
  }
  return share;
}

/**
 * Why no online node offers these explicit run limits (task VM-117: checked when run limits are saved), or null when
 * one does — or when the limits are automatic, no node is online or none reports its per-run max (nothing to judge).
 * Runs are capped at the per-run max of their node and never wait for it (task VM-130); this only tells the owner.
 */
export function noNodeFits(
  nodes: readonly Pick<Node, 'name' | 'effective_resources'>[],
  wanted: WantedResources,
): string | null {
  const keys = MAX_KEYS.filter((k) => wanted.limits[k] !== null);
  if (keys.length === 0) return null;
  const judged = nodes.filter((n) => {
    const m = n.effective_resources.limits_per_run_max;
    return m.cpus !== null || m.memory_mb !== null || m.disk_gb !== null;
  });
  if (judged.length === 0) return null;
  const why: string[] = [];
  for (const n of judged) {
    const max = n.effective_resources.limits_per_run_max;
    if (keys.every((k) => max[k] === null || wanted.limits[k]! <= max[k])) return null;
    why.push(
      `${n.name} (max ${MAX_KEYS.filter((k) => max[k] !== null)
        .map((k) => fmt(k, max[k]!))
        .join(', ')})`,
    );
  }
  return `no online node fits these run limits (${keys
    .map((k) => `${LABEL[k]} ${fmt(k, wanted.limits[k]!)}`)
    .join(', ')}): per-run max of ${why.join('; ')}; runs get at most the per-run max of their node`;
}

/**
 * What a node's active runs hold (task 277): summed requests (as placement counts them) and per run its requests,
 * limits and live usage from the node's last heartbeat (`run_stats` CPU/memory, `run_disk_mb`).
 */
export function nodeRunResources(
  node: Pick<Node, 'last_heartbeat'>,
  active: readonly Pick<Run, 'id' | 'project_id' | 'status' | 'resources' | 'mode'>[],
): NonNullable<Node['runs_resources']> {
  const stats = node.last_heartbeat?.run_stats ?? {};
  const disk = node.last_heartbeat?.run_disk_mb ?? {};
  return {
    active_runs: active.length,
    work_runs: active.filter((r) => WORK_MODES.has(r.mode)).length,
    requested: requestedBy(active),
    runs: active.map((r) => {
      const s = stats[r.id];
      const d = disk[r.id];
      return {
        run_id: r.id,
        project_id: r.project_id,
        status: r.status,
        mode: r.mode,
        requests: r.resources?.requests ?? null,
        limits: r.resources?.limits ?? null,
        usage:
          s || d !== undefined
            ? { cpu_pct: s?.cpu_pct ?? null, memory_mb: s?.memory_mb ?? null, disk_mb: d ?? null }
            : null,
      };
    }),
  };
}
