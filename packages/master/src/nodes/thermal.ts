/**
 * Thermal policy (SPEC §8, task VM-3): a hot node stops accepting runs (placement refuses it: temperature ≥
 * `capacity.max_temp_c` or Pi "throttled now") and lowers the CPU quota of its running containers. On every heartbeat
 * the monitor checks the node; when it turns hot, each running docker run on it gets half its CPU limit (at least
 * {@link THERMAL_MIN_CPUS}) through the normal run control (`run.control`, actor `thermal`); once the node is
 * {@link THERMAL_HYSTERESIS_C} °C below its limit and not throttled, the runs get their limits back. The limit to give
 * back is stored on the run (`runs.thermal_cpus`, VM-2388), so an episode goes on after a master restart. Each episode
 * is one `node.thermal` event. Host runs have no live limits and are left alone.
 */
import {
  nodeSetting,
  type JsonObject,
  type Node,
  type NodeHeartbeat,
  type Run,
  type RunControlAction,
} from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import type { EventBus } from '../events/index.js';
import { throttledNow } from '../runs/placement.js';

/** Cooling below `max_temp_c` by this much ends an episode (no flapping around the limit). */
export const THERMAL_HYSTERESIS_C = 5;
/** Smallest CPU limit the policy sets. */
export const THERMAL_MIN_CPUS = 0.5;

export interface ThermalMonitorOptions {
  repos: Pick<Repositories, 'runs'>;
  events?: EventBus;
  /** Live limits of a running run (RunService.control). */
  control: (run: Run, action: RunControlAction, actor: string) => Promise<unknown>;
  onError?: (err: unknown) => void;
}

/** The CPU limit of a hot node's run: half of what it has (rounded down to 0.1), at least {@link THERMAL_MIN_CPUS}. */
export function thermalCpus(cpus: number): number {
  return Math.max(THERMAL_MIN_CPUS, Math.floor((cpus / 2) * 10) / 10);
}

/** `hot` (policy on), `cool` (episode over) or `same` (inside the hysteresis band, or no telemetry). */
export function thermalState(
  node: Pick<Node, 'capacity'> & Partial<Pick<Node, 'settings'>>,
  hb: Pick<NodeHeartbeat, 'temperature' | 'throttling'>,
  hot: boolean,
): 'hot' | 'cool' | 'same' {
  // Only the `throttle` policy lowers running runs' CPU (task VM-134); `refuse` and `off` end an episode.
  if (nodeSetting(node.settings, 'thermal_policy') !== 'throttle') return hot ? 'cool' : 'same';
  const temp = typeof hb.temperature === 'number' ? hb.temperature : null;
  const throttled = throttledNow(hb.throttling);
  if (throttled || (temp !== null && temp >= node.capacity.max_temp_c)) return 'hot';
  if (!hot) return 'same';
  return temp === null || temp <= node.capacity.max_temp_c - THERMAL_HYSTERESIS_C ? 'cool' : 'same';
}

export class NodeThermalMonitor {
  /** Hot nodes → the runs throttled in this episode with the CPU limit to restore. */
  private readonly hot = new Map<string, Map<string, number>>();
  /** Nodes whose episode from before this process started was looked up. */
  private readonly resumed = new Set<string>();

  constructor(private readonly opts: ThermalMonitorOptions) {}

  /** Whether the node is in a hot episode (tests, UI). */
  isHot(nodeId: string): boolean {
    return this.hot.has(nodeId);
  }

  /** Called with every heartbeat; resolves when the control messages went out (tests await it). */
  async onHeartbeat(node: Node, hb: NodeHeartbeat): Promise<void> {
    this.resume(node.id);
    const episode = this.hot.get(node.id);
    const state = thermalState(node, hb, episode !== undefined);
    if (state === 'hot') await this.cool(node, hb, episode);
    else if (state === 'cool' && episode) await this.restore(node, hb, episode);
  }

  /** Once per node and process: runs still lowered by the previous process mean its episode is not over (VM-2388). */
  private resume(nodeId: string): void {
    if (this.resumed.has(nodeId)) return;
    this.resumed.add(nodeId);
    const limits = this.opts.repos.runs.thermalLimits(nodeId);
    if (limits.size === 0) return;
    // Without a live limit the lowering never reached the run: it counts as not throttled yet.
    for (const run of this.running(nodeId)) if (run.control?.cpus == null) limits.delete(run.id);
    if (limits.size > 0) this.hot.set(nodeId, limits);
  }

  private running(nodeId: string): Run[] {
    return (this.opts.repos.runs.list({ node_id: nodeId, status: 'running' }) as Run[]).filter(
      (r) => r.runtime !== 'host',
    );
  }

  /** Lowers the CPU limit of running runs not yet throttled in this episode (runs that started while hot too). */
  private async cool(node: Node, hb: NodeHeartbeat, episode: Map<string, number> | undefined): Promise<void> {
    const started = !episode;
    const throttled = episode ?? new Map<string, number>();
    this.hot.set(node.id, throttled);
    const lowered: string[] = [];
    const stored = this.opts.repos.runs.thermalLimits(node.id);
    for (const run of this.running(node.id)) {
      if (throttled.has(run.id)) continue;
      const cpus = run.control?.cpus ?? run.resources?.limits.cpus;
      if (!cpus) continue;
      const before = stored.get(run.id);
      if (before !== undefined && cpus === thermalCpus(before)) {
        // Still lowered: giving its limit back failed after the last episode. Never halve it twice.
        throttled.set(run.id, before);
        continue;
      }
      const target = thermalCpus(cpus);
      throttled.set(run.id, cpus);
      if (target >= cpus) continue;
      this.opts.repos.runs.setThermalLimit(run.id, cpus);
      try {
        await this.opts.control(run, { action: 'limits', cpus: target }, 'thermal');
        lowered.push(`${run.id} ${cpus}→${target} CPUs`);
      } catch (err) {
        this.opts.repos.runs.setThermalLimit(run.id, null);
        this.opts.onError?.(err);
      }
    }
    if (started || lowered.length) {
      this.publish(
        node,
        hb,
        'hot',
        `node ${node.name} is hot (${why(node, hb)}): no new runs` +
          (lowered.length ? `; CPU lowered for ${lowered.join(', ')}` : ''),
        lowered,
      );
    }
  }

  private async restore(node: Node, hb: NodeHeartbeat, episode: Map<string, number>): Promise<void> {
    this.hot.delete(node.id);
    const restored: string[] = [];
    const running = new Map(this.running(node.id).map((r) => [r.id, r]));
    for (const [runId, cpus] of episode) {
      const run = running.get(runId);
      // Ended runs need nothing; one whose limit the owner changed meanwhile keeps the owner's value.
      if (!run || run.control?.cpus !== thermalCpus(cpus)) {
        this.opts.repos.runs.setThermalLimit(runId, null);
        continue;
      }
      try {
        await this.opts.control(run, { action: 'limits', cpus }, 'thermal');
        this.opts.repos.runs.setThermalLimit(runId, null);
        restored.push(`${run.id} ${cpus} CPUs`);
      } catch (err) {
        this.opts.onError?.(err);
      }
    }
    this.publish(
      node,
      hb,
      'cool',
      `node ${node.name} cooled down${typeof hb.temperature === 'number' ? ` (${Math.round(hb.temperature)} °C)` : ''}` +
        (restored.length ? `; CPU restored for ${restored.join(', ')}` : ''),
      restored,
    );
  }

  private publish(node: Node, hb: NodeHeartbeat, state: 'hot' | 'cool', summary: string, runs: string[]): void {
    this.opts.events?.publish({
      type: 'node.thermal',
      actor: 'thermal',
      node_id: node.id,
      summary,
      data: {
        node_id: node.id,
        state,
        temperature: hb.temperature ?? null,
        throttling: hb.throttling ?? null,
        max_temp_c: node.capacity.max_temp_c,
        runs,
      } as unknown as JsonObject,
    });
  }
}

function why(node: Pick<Node, 'capacity'>, hb: Pick<NodeHeartbeat, 'temperature' | 'throttling'>): string {
  if (throttledNow(hb.throttling)) return `throttled ${hb.throttling}`;
  return `${Math.round(hb.temperature as number)} °C ≥ ${node.capacity.max_temp_c} °C`;
}
