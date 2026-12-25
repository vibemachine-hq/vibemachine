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
  /**
   * Sibling containers' needs (task VM-860: a runbook's heavy test services): added to the requests after they are
   * capped at the limits (the services run beside the run container, not under its limits).
   */
  services?: { cpus: number; memory_mb: number; pids: number } | undefined;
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

/**
 * What a node's runs really use (VM-973, part of VM-947), for placement: live memory per run from the node's last
 * heartbeat (`run_stats`, measured at most every 30 s) while that heartbeat is fresh, and which runs are interactive
 * sessions waiting for input (controller/chat between turns). Absent = requests only (as before).
 */
export interface LiveMemory {
  /** The run's live memory (MB, page cache excluded); null when not measured or the heartbeat is stale. */
  usedMb(runId: string): number | null;
  /** The run is an interactive session whose turn ended (waiting for the owner): it holds only the idle baseline. */
  idle(run: Pick<Run, 'id' | 'mode'>): boolean;
  /** The node's free RAM from a fresh heartbeat (MB); null when unknown or stale. */
  freeMb: number | null;
  /** `capacity.min_free_ram_mb`: live free RAM must stay at least this after the new run's request. */
  minFreeMb: number;
  /** How active runs' memory counts (VM-1311); absent = `reserved`. */
  counting?: MemoryCounting | undefined;
}

/**
 * Placement memory mode of a node (VM-1311): `reserved` counts an active run's request (VM-973 rules); `used` counts
 * its peak live use over the window × (1 + headroom), at least the floor — a run not measured yet counts its request.
 */
export interface MemoryCounting {
  /** The mode configured for the node (node setting, else the project's config). */
  mode: 'reserved' | 'used';
  headroomPct: number;
  floorMb: number;
  windowMin: number;
  /** The run's highest live memory over the window (MB), or null when it was not measured there. */
  peakMb(runId: string): number | null;
  /** Why `used` counts as `reserved` now (a recent OOM kill on the node), or null. */
  fallback: string | null;
  /** In `used` mode: why the node is under memory pressure and takes no new run (swap use, memory PSI), or null. */
  pressure: string | null;
}

/** Whether active runs' memory counts by use (VM-1311): `used` mode and no OOM fallback. */
export function countsUsed(live: LiveMemory | undefined): boolean {
  return live?.counting?.mode === 'used' && !live.counting.fallback;
}

/** A heartbeat older than this says nothing about live memory any more (stats every 30 s, heartbeats more often). */
export const LIVE_STATS_MAX_AGE_MS = 90_000;
/** What an idle controller/chat session holds in placement instead of its request (VM-973): its live use, at least this. */
export const IDLE_SESSION_BASELINE_MB = 512;

type ActiveRun = Pick<Run, 'resources'> & Partial<Pick<Run, 'id' | 'mode'>>;

/**
 * The memory a run holds for placement (VM-973): max(live use, base); base = its request, or for an idle interactive
 * session the smaller of its request and {@link IDLE_SESSION_BASELINE_MB}. Without live data: the base.
 */
export function effectiveMemory(run: ActiveRun, live: LiveMemory | undefined): number {
  const request = run.resources?.requests.memory_mb ?? 0;
  if (!live || !run.id || !run.mode) return request;
  // Reserved test services (VM-860) may still be up while the session waits: they keep their share.
  const services = Math.min(run.resources?.services?.memory_mb ?? 0, request);
  const idle = live.idle({ id: run.id, mode: run.mode });
  if (!idle && countsUsed(live)) {
    // Used mode (VM-1311): the recent peak plus headroom, at least the floor; unmeasured = the full request. Sibling
    // test services are not in the run's measurement: they keep their reserved share.
    const peak = live.counting!.peakMb(run.id) ?? live.usedMb(run.id);
    if (peak === null) return request;
    return Math.max(Math.ceil(peak * (1 + live.counting!.headroomPct / 100)), live.counting!.floorMb) + services;
  }
  const base = idle ? Math.min(request - services, IDLE_SESSION_BASELINE_MB) + services : request;
  const used = live.usedMb(run.id);
  return used === null ? base : Math.max(used, base);
}

/**
 * What a node's active runs hold in memory for placement, by mode (VM-1311): `reserved` = summed requests, `counted` =
 * what placement counts ({@link heldBy}), `peak` = summed recent peaks of the measured runs (used mode) or live use.
 */
export interface MemoryAccount {
  mode: 'reserved' | 'used';
  /** The configured mode was `used` but counts `reserved` now (a recent OOM kill), and why. */
  fallback: string | null;
  reserved_mb: number;
  counted_mb: number;
  /** Summed recent peak (used mode) or live use (reserved mode) of the runs that were measured; null = none. */
  used_mb: number | null;
  measured: number;
  headroom_pct: number | null;
}

export function memoryAccount(active: readonly ActiveRun[], live: LiveMemory | undefined): MemoryAccount {
  const used = countsUsed(live);
  let usedMb = 0;
  let measured = 0;
  for (const r of active) {
    if (!r.id || !live) continue;
    const mb = used ? (live.counting!.peakMb(r.id) ?? live.usedMb(r.id)) : live.usedMb(r.id);
    if (mb === null) continue;
    usedMb += mb;
    measured++;
  }
  return {
    mode: used ? 'used' : 'reserved',
    fallback: live?.counting?.mode === 'used' ? live.counting.fallback : null,
    reserved_mb: requestedBy(active).memory_mb,
    counted_mb: heldBy(active, live).memory_mb,
    used_mb: measured ? usedMb : null,
    measured,
    headroom_pct: used ? live!.counting!.headroomPct : null,
  };
}

/** Summed requests of runs (runs from before task 212 have none and count as 0). */
export function requestedBy(runs: readonly Pick<Run, 'resources'>[]): Record<Key, number> {
  const sum: Record<Key, number> = { cpus: 0, memory_mb: 0, pids: 0, disk_gb: 0 };
  for (const r of runs) for (const k of KEYS) sum[k] += r.resources?.requests[k] ?? 0;
  return sum;
}

/** {@link requestedBy} with memory as {@link effectiveMemory} (VM-973); plain requests without `live`. */
export function heldBy(runs: readonly ActiveRun[], live: LiveMemory | undefined): Record<Key, number> {
  const sum = requestedBy(runs);
  if (live) sum.memory_mb = runs.reduce((n, r) => n + effectiveMemory(r, live), 0);
  return sum;
}

/** Summed live memory of the runs that were measured, and how many were (VM-973: `used` in refusals). */
function liveUsed(runs: readonly ActiveRun[], live: LiveMemory): { mb: number; measured: number } {
  let mb = 0;
  let measured = 0;
  for (const r of runs) {
    const used = r.id ? live.usedMb(r.id) : null;
    if (used === null) continue;
    mb += used;
    measured++;
  }
  return { mb, measured };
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
  const services = wanted.services;
  const extra = (k: Key) => (services && k !== 'disk_gb' ? services[k] : 0);
  const requests = Object.fromEntries(
    KEYS.map((k) => [k, Math.min(wanted.requests[k], resolved[k]) + extra(k)]),
  ) as Record<Key, number>;
  return {
    limits: resolved,
    requests,
    ...(auto.length ? { auto } : {}),
    ...(notes.length ? { notes } : {}),
    ...(services ? { services: { ...services } } : {}),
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
  active: readonly ActiveRun[],
  /** The owner starts it anyway (task VM-177): only the per-run max refuses, not the requests sum. */
  overcommit = false,
  live?: LiveMemory,
): string | null {
  const resources = resolveRunResources(node, wanted);
  return overcommit ? null : resourceShortfall(node, resources, active, live);
}

/**
 * What the node's allocatable resources lack for this run on top of its active runs (`not enough allocatable
 * resources (…)`), or null when they suffice — the refusal a forced start overrides (task VM-177).
 */
export function resourceShortfall(
  node: Pick<Node, 'effective_resources'>,
  resources: RunResources,
  active: readonly ActiveRun[],
  /**
   * Live use (VM-973): memory counts as {@link effectiveMemory} (idle sessions at their baseline, runs above their
   * request at their use), and the node's live free RAM must keep `min_free_ram_mb` after the run's request.
   */
  live?: LiveMemory,
): string | null {
  const alloc = node.effective_resources.allocatable;
  const held = heldBy(active, live);
  const short = KEYS.filter((k) => alloc[k] !== null && held[k] + resources.requests[k] > alloc[k]);
  const runs = `${active.length} active run${active.length === 1 ? '' : 's'}`;
  const part = (k: Key) => {
    if (k === 'memory_mb' && countsUsed(live))
      return `memory, ${usedModeLine(active, resources, alloc[k]!, live!, '>')}`;
    if (k === 'memory_mb' && live) {
      // `reserved 5120 / used 427`: what the runs requested and what they use now, beside what placement counted.
      const reserved = requestedBy(active).memory_mb;
      const used = liveUsed(active, live);
      // Nothing measured yet and nothing idle: the counted memory is the requests, said as before.
      if (!used.measured && Math.round(held[k]) === Math.round(reserved)) {
        return `memory: ${fmt(k, held[k])} requested by ${runs} + ${fmt(k, resources.requests[k])} > ${fmt(k, alloc[k]!)}`;
      }
      const detail = used.measured
        ? `reserved ${Math.round(reserved)} / used ${Math.round(used.mb)} MB`
        : `reserved ${Math.round(reserved)} MB`;
      // No `; ` in here: it separates the nodes of a placement refusal (VM-2485).
      const fallback = live.counting?.fallback ? `, reserved mode: ${live.counting.fallback}` : '';
      return `memory: ${fmt(k, held[k])} held by ${runs} (${detail}${fallback}) + ${fmt(k, resources.requests[k])} > ${fmt(k, alloc[k]!)}`;
    }
    return `${LABEL[k]}: ${fmt(k, held[k])} requested by ${runs} + ${fmt(k, resources.requests[k])} > ${fmt(k, alloc[k]!)}`;
  };
  if (short.length > 0) return `not enough allocatable resources (${short.map(part).join(', ')})`;
  // Used mode never places onto a node under memory pressure (VM-1311).
  if (countsUsed(live) && live!.counting!.pressure) return `memory pressure (used mode): ${live!.counting!.pressure}`;
  // Live headroom (VM-973): what the node has free now, beyond the reservations (other processes, runs above request).
  if (live?.freeMb != null && live.freeMb - resources.requests.memory_mb < live.minFreeMb) {
    return (
      `not enough free memory now (free ${Math.round(live.freeMb)} MB − ${fmt('memory_mb', resources.requests.memory_mb)} ` +
      `< capacity.min_free_ram_mb ${live.minFreeMb} MB)`
    );
  }
  return null;
}

const GB = (mb: number) => `${Math.round((mb / 1024) * 10) / 10} GB`;

/**
 * The used-mode memory line of a placement (VM-1311), e.g. `used mode: held 1.1 GB by 4 active runs (peak 864 MB +
 * 30 %, reserved 12 GB) + 3 GB ≤ 13.7 GB`.
 */
function usedModeLine(
  active: readonly ActiveRun[],
  resources: Pick<RunResources, 'requests'>,
  allocMb: number,
  live: LiveMemory,
  op: '>' | '≤',
): string {
  const acc = memoryAccount(active, live);
  const runs = `${active.length} active run${active.length === 1 ? '' : 's'}`;
  const unmeasured = active.length - acc.measured;
  const detail = [
    acc.used_mb !== null ? `peak ${Math.round(acc.used_mb)} MB + ${acc.headroom_pct} %` : null,
    unmeasured ? `${unmeasured} unmeasured at their request` : null,
    `reserved ${GB(acc.reserved_mb)}`,
  ]
    .filter(Boolean)
    .join(', ');
  return `used mode: held ${GB(acc.counted_mb)} by ${runs} (${detail}) + ${GB(resources.requests.memory_mb)} ${op} ${GB(allocMb)}`;
}

/**
 * How the run's memory fit was counted on the chosen node (VM-1311), for its run log: the used-mode line, or why a node
 * configured for used counts reserved now; null in reserved mode or when the node reports no allocatable memory.
 */
export function memoryFitNote(
  node: Pick<Node, 'name' | 'effective_resources'>,
  resources: Pick<RunResources, 'requests'>,
  active: readonly ActiveRun[],
  live: LiveMemory | undefined,
): string | null {
  const alloc = node.effective_resources.allocatable.memory_mb;
  if (alloc === null || !live?.counting || live.counting.mode !== 'used') return null;
  if (live.counting.fallback) return `memory on ${node.name} counted as reserved: ${live.counting.fallback}`;
  return `memory on ${node.name}, ${usedModeLine(active, resources, alloc, live, '≤')}`;
}

/**
 * How tightly the run fits the node (task VM-18, least waste): the largest share of the node's free allocatable CPU or
 * memory (allocatable minus its active runs' requests) that the run's requests take, 0–1. Null when the node reports
 * neither amount or nothing is free (the fit check refuses such a node anyway).
 */
export function requestShare(
  node: Pick<Node, 'effective_resources'>,
  resources: Pick<RunResources, 'requests'>,
  active: readonly ActiveRun[],
  live?: LiveMemory,
): number | null {
  const alloc = node.effective_resources.allocatable;
  const used = heldBy(active, live);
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
