/**
 * Run resources (SPEC §4.7.1, task 212): requests/limits from the effective config, and whether a node can take them —
 * limits within the node's `limits_per_run_max`, requests within its allocatable minus what its active runs request.
 */
import type { Config, Node, Run, RunResources } from '@vibem/shared';

const KEYS = ['cpus', 'memory_mb', 'pids', 'disk_gb'] as const;
type Key = (typeof KEYS)[number];
const UNIT: Record<Key, string> = { cpus: ' CPUs', memory_mb: ' MB', pids: ' PIDs', disk_gb: ' GB' };
const fmt = (k: Key, n: number) => `${Math.round(n * 100) / 100}${UNIT[k]}`;
/** Resource names in messages; the unit comes with the amount (`memory 4096 MB > 3072 MB`, task 275). */
const LABEL: Record<Key, string> = { cpus: 'cpus', memory_mb: 'memory', pids: 'pids', disk_gb: 'disk' };

/**
 * Requests and limits of a run from the effective config: a missing request is the limit, a request above the limit
 * is capped at it (e.g. the default 2048 MB request under a project limit of 1024 MB).
 */
export function runResources(config: Pick<Config, 'resources'>): RunResources {
  const { limits, requests } = config.resources;
  const req = (k: Key) => Math.min(requests[k] ?? limits[k], limits[k]);
  return {
    limits: { ...limits },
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
 * Why the node cannot take a run with these resources, or null when it fits. `active` = the node's queued, starting
 * and running runs. Unknown node amounts (no heartbeat yet) are not checked.
 */
export function resourceRefusal(
  node: Pick<Node, 'effective_resources'>,
  resources: RunResources,
  active: readonly Pick<Run, 'resources'>[],
  /** The owner starts it anyway (task VM-177): only the per-run max refuses, not the requests sum. */
  overcommit = false,
): string | null {
  const max = node.effective_resources.limits_per_run_max;
  const over = (['cpus', 'memory_mb', 'disk_gb'] as const).filter(
    (k) => max[k] !== null && resources.limits[k] > max[k],
  );
  if (over.length > 0) {
    return `run limits above the node's per-run max (${over
      .map((k) => `${LABEL[k]} ${fmt(k, resources.limits[k])} > ${fmt(k, max[k]!)}`)
      .join(', ')})`;
  }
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
 * Why no online node can take a run with these limits at all (task VM-117: checked when run limits are saved), or
 * null when one can — or when no node is online or none reports its per-run max (nothing to judge).
 */
export function noNodeFits(
  nodes: readonly Pick<Node, 'name' | 'effective_resources'>[],
  resources: RunResources,
): string | null {
  const judged = nodes.filter((n) => {
    const m = n.effective_resources.limits_per_run_max;
    return m.cpus !== null || m.memory_mb !== null || m.disk_gb !== null;
  });
  if (judged.length === 0) return null;
  const why: string[] = [];
  for (const n of judged) {
    const refusal = resourceRefusal(
      {
        effective_resources: {
          ...n.effective_resources,
          allocatable: { cpus: null, memory_mb: null, pids: null, disk_gb: null },
        },
      },
      resources,
      [],
    );
    if (!refusal) return null;
    const max = n.effective_resources.limits_per_run_max;
    why.push(
      `${n.name} (max ${(['cpus', 'memory_mb', 'disk_gb'] as const)
        .filter((k) => max[k] !== null)
        .map((k) => fmt(k, max[k]!))
        .join(', ')})`,
    );
  }
  return `no online node fits these run limits (${(['cpus', 'memory_mb', 'disk_gb'] as const)
    .map((k) => `${LABEL[k]} ${fmt(k, resources.limits[k])}`)
    .join(', ')}): per-run max of ${why.join('; ')}`;
}

/**
 * What a node's active runs hold (task 277): summed requests (as placement counts them) and per run its requests,
 * limits and live usage from the node's last heartbeat (`run_stats` CPU/memory, `run_disk_mb`).
 */
export function nodeRunResources(
  node: Pick<Node, 'last_heartbeat'>,
  active: readonly Pick<Run, 'id' | 'project_id' | 'status' | 'resources'>[],
): NonNullable<Node['runs_resources']> {
  const stats = node.last_heartbeat?.run_stats ?? {};
  const disk = node.last_heartbeat?.run_disk_mb ?? {};
  return {
    active_runs: active.length,
    requested: requestedBy(active),
    runs: active.map((r) => {
      const s = stats[r.id];
      const d = disk[r.id];
      return {
        run_id: r.id,
        project_id: r.project_id,
        status: r.status,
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
