/**
 * Placement engine (SPEC §8, task 91): filters the nodes a run may go to and scores the rest; every node gets a line
 * explaining why it was refused or how it scored, so `409 no_placement` and the `run.queued` event can say why.
 *
 * Filters (in order, the first failing one is the reason): status `ready`, connected, inside the node's work windows
 * (work runs), the wanted runtime (task 467),
 * `require` labels (config `placement.<mode>.require` + the task's `requirements.labels`; `arch` and `name` match the
 * node's own fields, `os` and `xcode` its system facts (VM-2167), when the owner set no such label), taints (`key=value:NoSchedule` / `NoExecute` refuse unless the
 * run requires exactly `key=value`; `PreferNoSchedule` only lowers the score), disk accepting runs, the run limit
 * (`capacity.max_runs`), free RAM ≥ `capacity.min_free_ram_mb`, 1-minute load ≤ cores × node setting
 * `max_load_per_core` (VM-1042), a heartbeat at most {@link HEARTBEAT_STALE_MS} old (a starved node agent, VM-1042),
 * temperature < `capacity.max_temp_c`, not throttled now, resource fit (§4.7.1), a usable account. Unknown telemetry
 * (no heartbeat yet) does not refuse. A run whose task
 * requires devices (`requirements.devices`, VM-2) goes only to a node that has each of them usable and free, checked
 * right after the taints; then the node's own required mounts of the run's scope that it reported missing (VM-226).
 *
 * Score (higher wins, ties by name): +10 per matching `prefer` label, +5 locality (the node ran this project recently,
 * so its mirrors and caches are warm), −3 per active run, −5 × load per core, −5 for a `PreferNoSchedule` taint.
 * Least waste (task VM-18), below the prefer labels: up to +3 for a tight fit (the share of the node's free allocatable
 * CPU or memory the run's requests take: best fit leaves big nodes for big runs), and −2 on a node with schedulable
 * GPUs for a run that asks for none (they stay free for GPU runs).
 * Node work windows (task VM-3) refuse work runs outside them; the thermal policy for running containers is
 * `nodes/thermal.ts`.
 *
 * Node settings (task VM-134) are a ceiling: `runtime.allowed_runtimes` and `runtime.allowed_modes` refuse other runs,
 * `max_runs_per_mode.<mode>` caps active runs of a mode, `thermal_policy: off` ignores the temperature, and
 * `preferred_projects` adds +8 for runs of those projects. A run with full machine access (task VM-36) only goes to a
 * node with `runtime.allow_full_access`.
 */
import {
  inWorkWindows,
  isTestNode,
  nodeDockerState,
  nodeSetting,
  type Node,
  type NodeRunMode,
  type Run,
} from '@vibem/shared';
import { LIVE_STATS_MAX_AGE_MS } from './resources.js';

/**
 * A connected node whose last heartbeat is older than this is not given new runs (VM-1042): heartbeats come every 10 s,
 * so missing them means the node agent is starved (an overloaded node) and its telemetry is stale. The same age as the
 * live memory's freshness (VM-973).
 */
export const HEARTBEAT_STALE_MS = LIVE_STATS_MAX_AGE_MS;

export interface PlacementCandidate {
  node: Node;
  /** Null when the node may take the run. */
  refused: string | null;
  score: number;
  /** Score parts (`prefer gpu=yes +10`, `2 runs −6`, …). */
  why: string[];
}

export interface PlacementInput<A> {
  nodes: readonly Node[];
  connected: ReadonlySet<string>;
  runtime: 'docker' | 'host';
  require: Readonly<Record<string, string>>;
  prefer: Readonly<Record<string, string>>;
  /** Active (queued/starting/running) runs per node. */
  active: (nodeId: string) => readonly Run[];
  /** Counts toward `capacity.max_runs` (work runs only); absent = no run limit check. */
  countsTowardLimit?: (run: Run) => boolean;
  /** Resource fit (§4.7.1): null when the run fits. */
  resourceRefusal: (node: Node, active: readonly Run[]) => string | null;
  /** The account the run would use on the node; null = none usable. `undefined` = accounts are not checked. */
  account?: (node: Node) => A | null;
  /** Nodes that ran this project recently (locality). */
  recentNodes?: ReadonlySet<string>;
  /** Named in the account refusal (`no usable claude account`). */
  provider?: string;
  /** Why no account is usable on the node (VM-503: the mode's accounts and their state), added to the refusal. */
  accountWhy?: (node: Node) => string;
  /**
   * Node work windows (task VM-3): with it, a node with `work_windows` takes the run only inside one of them (owner
   * time zone). Absent for controller and chat sessions, which the owner starts by hand.
   */
  workWindows?: { now: number; timeZone: string };
  /** The run's mode (node settings `runtime.allowed_modes`, `max_runs_per_mode`, task VM-134). */
  mode?: NodeRunMode;
  /** The run's project slug (node setting `preferred_projects`). */
  projectSlug?: string;
  /** The run has full machine access (task VM-36): only nodes with `runtime.allow_full_access` take it. */
  fullAccess?: boolean;
  /**
   * The devices the run's task requires (VM-2): null when the node can give them all (exposed, plugged in, allowed for
   * the project, not locked by another run), else why not (`device "dvd": it is not plugged in`). Absent = none.
   */
  deviceRefusal?: (node: Node) => string | null;
  /**
   * The node's required mounts for this run (task VM-226): why the node cannot take it (a required mount source it
   * reported missing in its last heartbeat), else null. Unknown presence (an older node) does not refuse.
   */
  mountRefusal?: (node: Node) => string | null;
  /**
   * Least waste (task VM-18): the share (0–1) of the node's free allocatable CPU or memory the run's requests take,
   * null when unknown. Absent = no fit score.
   */
  fitShare?: (node: Node, active: readonly Run[]) => number | null;
  /** The run asks for no GPU: how many schedulable GPUs the node has (they should stay free for GPU runs). */
  spareGpus?: (node: Node) => number;
  /** Now (ms): a stale heartbeat refuses the node (VM-1042). Absent = heartbeat age is not checked. */
  now?: number;
}

export interface PlacementResult<A> {
  chosen: { node: Node; account: A | undefined } | null;
  candidates: PlacementCandidate[];
}

/** `key=value:Effect` (value optional). */
export function parseTaint(t: string): { key: string; value: string | null; effect: string } | null {
  const m = /^([^=:\s]+)(?:=([^:\s]*))?:(NoSchedule|PreferNoSchedule|NoExecute)$/.exec(t.trim());
  return m ? { key: m[1]!, value: m[2] ?? null, effect: m[3]! } : null;
}

/**
 * The node's labels plus `arch` and `name` from its own fields and, from its last system facts (VM-2167), `os` (the
 * node's platform: `linux`, `darwin`) and on a Mac with Xcode `xcode` (its version), so a task can target a Mac node
 * with `requirements.labels`. Owner labels win.
 */
export function nodeLabels(
  node: Pick<Node, 'labels' | 'arch' | 'name'> & { last_heartbeat?: Node['last_heartbeat'] },
): Record<string, string> {
  // Facts may be partial (an older node, a heartbeat without the collector's os block): read every level optionally.
  const system = node.last_heartbeat?.system as
    { os?: { platform?: string | null } | null; macos?: { xcode?: string | null } | null } | null | undefined;
  const facts: Record<string, string> = {};
  if (system?.os?.platform) facts.os = system.os.platform;
  if (system?.macos?.xcode) facts.xcode = system.macos.xcode;
  return { arch: node.arch, name: node.name, ...facts, ...node.labels };
}

/** Raspberry Pi `get_throttled` style flags: bit 2 = throttled now, bit 3 = soft temperature limit active. */
export function throttledNow(throttling: string | null | undefined): boolean {
  if (!throttling) return false;
  const v = Number.parseInt(throttling, 16);
  return Number.isFinite(v) && (v & 0xc) !== 0;
}

/** A node without Docker refuses a container run (VM-2705); the scheduler and the web UI know the text. */
export const NO_DOCKER_HERE = 'has no Docker (it takes host runtime runs only)';

export function placeRun<A>(input: PlacementInput<A>): PlacementResult<A> {
  const candidates: PlacementCandidate[] = [];
  const accounts = new Map<string, A | null>();
  for (const node of input.nodes) {
    const why: string[] = [];
    const refuse = (reason: string) => candidates.push({ node, refused: reason, score: 0, why });
    const hb = node.last_heartbeat;
    const labels = nodeLabels(node);
    const active = input.active(node.id);
    if (node.status !== 'ready') {
      refuse(node.status);
      continue;
    }
    if (!input.connected.has(node.id)) {
      refuse('not connected');
      continue;
    }
    if (input.workWindows) {
      const { now, timeZone } = input.workWindows;
      let open: boolean | string;
      try {
        open = inWorkWindows(now, node.work_windows, timeZone);
      } catch (err) {
        open = err instanceof Error ? err.message : String(err);
      }
      if (open !== true) {
        refuse(open === false ? `outside its work windows (${node.work_windows.join(', ')})` : open);
        continue;
      }
    }
    // A run's test machine joined as a node (task VM-535) takes no runs at all, whatever a run requires.
    if (isTestNode(node)) {
      refuse("a run's test machine (taint vibem.test-machine)");
      continue;
    }
    if (!(hb?.runtimes ?? ['docker']).includes(input.runtime)) {
      refuse(`no ${input.runtime} runtime`);
      continue;
    }
    if (input.runtime === 'docker' && nodeDockerState(node) === 'host_only') {
      // Every node lists the docker runtime; one that never had Docker cannot run it (VM-2705).
      refuse(NO_DOCKER_HERE);
      continue;
    }
    if (!nodeSetting(node.settings, 'runtime.allowed_runtimes').includes(input.runtime)) {
      refuse(`runtime ${input.runtime} not allowed (node setting runtime.allowed_runtimes)`);
      continue;
    }
    if (input.fullAccess && !nodeSetting(node.settings, 'runtime.allow_full_access')) {
      refuse('full machine access not allowed (node setting runtime.allow_full_access)');
      continue;
    }
    if (input.runtime === 'host' && nodeSetting(node.settings, 'runtime.network_ceiling') !== 'full') {
      // Host runs cannot enforce a narrower network (task 467): such a node takes no host runs.
      refuse(`host runs cannot keep its network ceiling ${nodeSetting(node.settings, 'runtime.network_ceiling')}`);
      continue;
    }
    if (input.mode) {
      if (!nodeSetting(node.settings, 'runtime.allowed_modes').includes(input.mode)) {
        refuse(`${input.mode} runs not allowed (node setting runtime.allowed_modes)`);
        continue;
      }
      const cap = nodeSetting(node.settings, `max_runs_per_mode.${input.mode}`);
      const same = active.filter((r) => r.mode === input.mode).length;
      if (cap !== null && same >= cap) {
        refuse(`at its ${input.mode} run limit (max_runs_per_mode.${input.mode} ${cap})`);
        continue;
      }
    }
    const missing = Object.entries(input.require).filter(([k, v]) => labels[k] !== v);
    if (missing.length) {
      refuse(`labels: needs ${missing.map(([k, v]) => `${k}=${v}`).join(', ')}`);
      continue;
    }
    const taints = node.taints.map(parseTaint).filter((t) => t !== null);
    // A run tolerates a taint by requiring its key (and value): only runs that ask for such a node go there.
    const untolerated = taints.filter(
      (t) =>
        t.effect !== 'PreferNoSchedule' &&
        !(t.key in input.require && (t.value === null || input.require[t.key] === t.value)),
    );
    if (untolerated.length) {
      refuse(
        `tainted ${untolerated.map((t) => `${t.key}${t.value !== null ? `=${t.value}` : ''}:${t.effect}`).join(', ')}`,
      );
      continue;
    }
    const deviceShort = input.deviceRefusal?.(node) ?? null;
    if (deviceShort !== null) {
      refuse(deviceShort);
      continue;
    }
    const mountShort = input.mountRefusal?.(node) ?? null;
    if (mountShort !== null) {
      refuse(mountShort);
      continue;
    }
    if (!node.effective_resources.disk.accepting_runs) {
      refuse('not accepting runs (disk)');
      continue;
    }
    if (input.countsTowardLimit) {
      const busy = active.filter(input.countsTowardLimit).length;
      if (busy >= node.capacity.max_runs) {
        refuse(`at its run limit (capacity.max_runs ${node.capacity.max_runs})`);
        continue;
      }
    }
    // An overloaded node (VM-1042): a starved agent sends no heartbeat, so its last numbers are stale.
    const seen = hb?.at ? Date.parse(hb.at) : Number.NaN;
    if (input.now !== undefined && Number.isFinite(seen) && input.now - seen > HEARTBEAT_STALE_MS) {
      refuse(`no heartbeat for ${Math.round((input.now - seen) / 1000)} s (overloaded?)`);
      continue;
    }
    if (hb?.ram && hb.ram.free_mb < node.capacity.min_free_ram_mb) {
      refuse(`free RAM ${Math.round(hb.ram.free_mb)} MB < ${node.capacity.min_free_ram_mb} MB`);
      continue;
    }
    const perCore = nodeSetting(node.settings, 'max_load_per_core');
    const cpuCores = hb?.cpus ?? node.effective_resources.totals.cpus ?? 0;
    const load1 = hb?.load?.[0];
    if (perCore > 0 && typeof load1 === 'number' && cpuCores > 0 && load1 > cpuCores * perCore) {
      const free = hb?.ram ? `, ${Math.round(hb.ram.free_mb)} MB free` : '';
      refuse(
        `overloaded: load ${load1.toFixed(1)}/${Math.round(cpuCores * perCore * 10) / 10}${free} ` +
          `(max_load_per_core ${perCore} × ${cpuCores} cores)`,
      );
      continue;
    }
    const thermal = nodeSetting(node.settings, 'thermal_policy') !== 'off';
    if (thermal && typeof hb?.temperature === 'number' && hb.temperature >= node.capacity.max_temp_c) {
      refuse(`too hot (${Math.round(hb.temperature)} °C ≥ ${node.capacity.max_temp_c} °C)`);
      continue;
    }
    if (thermal && throttledNow(hb?.throttling)) {
      refuse(`throttled (${hb!.throttling})`);
      continue;
    }
    const fit = input.resourceRefusal(node, active);
    if (fit !== null) {
      refuse(fit);
      continue;
    }
    if (input.account) {
      const account = input.account(node);
      accounts.set(node.id, account);
      if (account === null) {
        const why = input.accountWhy?.(node);
        refuse(`no usable ${input.provider ? `${input.provider} ` : ''}account${why ? ` (${why})` : ''}`);
        continue;
      }
    }
    // Score.
    let score = 0;
    for (const [k, v] of Object.entries(input.prefer)) {
      if (labels[k] === v) {
        score += 10;
        why.push(`prefer ${k}=${v} +10`);
      }
    }
    const share = input.fitShare?.(node, active) ?? null;
    if (share !== null) {
      const bonus = Math.round(3 * share * 10) / 10;
      if (bonus > 0) {
        score += bonus;
        why.push(`fit ${Math.round(share * 100)}% of free +${bonus}`);
      }
    }
    const gpus = input.spareGpus?.(node) ?? 0;
    if (gpus > 0) {
      score -= 2;
      why.push(`keeps ${gpus} GPU${gpus === 1 ? '' : 's'} free −2`);
    }
    if (input.projectSlug && nodeSetting(node.settings, 'preferred_projects').includes(input.projectSlug)) {
      score += 8;
      why.push('preferred project +8');
    }
    if (input.recentNodes?.has(node.id)) {
      score += 5;
      why.push('ran this project recently +5');
    }
    if (active.length) {
      score -= 3 * active.length;
      why.push(`${active.length} active run(s) −${3 * active.length}`);
    }
    const cores = hb?.cpus ?? node.effective_resources.totals.cpus ?? 0;
    const load = hb?.load?.[0];
    if (typeof load === 'number' && cores > 0) {
      const penalty = Math.round(((5 * load) / cores) * 10) / 10;
      if (penalty > 0) {
        score -= penalty;
        why.push(`load ${load.toFixed(2)}/${cores} cores −${penalty}`);
      }
    }
    if (taints.some((t) => t.effect === 'PreferNoSchedule')) {
      score -= 5;
      why.push('PreferNoSchedule taint −5');
    }
    candidates.push({ node, refused: null, score: Math.round(score * 10) / 10, why });
  }
  const ok = candidates
    .filter((c) => c.refused === null)
    .sort((a, b) => b.score - a.score || a.node.name.localeCompare(b.node.name));
  const best = ok[0];
  return {
    chosen: best ? { node: best.node, account: accounts.get(best.node.id) ?? undefined } : null,
    candidates,
  };
}

/** One line per node: `pi: chosen, score 7 (prefer speed=fast +10, 1 active run(s) −3)` / `x86: refused — too hot`. */
export function explainPlacement(result: PlacementResult<unknown>): string[] {
  return result.candidates.map((c) => {
    if (c.refused !== null) return `${c.node.name}: ${c.refused}`;
    const tag = result.chosen?.node.id === c.node.id ? 'chosen' : 'eligible';
    return `${c.node.name}: ${tag}, score ${c.score}${c.why.length ? ` (${c.why.join(', ')})` : ''}`;
  });
}
