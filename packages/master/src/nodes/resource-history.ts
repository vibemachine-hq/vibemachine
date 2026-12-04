/**
 * Node resource history (task VM-310, SPEC §15 Metrics): every heartbeat's CPU, load, memory, disk, temperature and the
 * agent's own memory (VM-687) is folded into a `1m` and a `15m` bucket (`node_samples`); `GET /nodes/:id/history`
 * reads them, the `gc` job removes buckets past {@link NODE_HISTORY_KEEP_MS}.
 */
import {
  NODE_HISTORY_KEEP_MS,
  NODE_HISTORY_RESOLUTIONS,
  NODE_HISTORY_STEP_MS,
  nodeHistoryResolutionFor,
  type NodeHeartbeat,
  type NodeHistory,
  type NodeHistoryResolution,
} from '@vibem/shared';
import type { NodeSampleRepository, NodeSampleInput } from '../db/repositories/nodes.js';

/** Start of the `by` bucket that holds `ms`, ISO. */
export function bucketStart(ms: number, by: NodeHistoryResolution): string {
  const step = NODE_HISTORY_STEP_MS[by];
  return new Date(Math.floor(ms / step) * step).toISOString();
}

/** The history values of one heartbeat. */
export function sampleOf(hb: NodeHeartbeat): NodeSampleInput {
  const used = (r: { total_mb: number; free_mb: number } | undefined) =>
    r && Number.isFinite(r.total_mb) && Number.isFinite(r.free_mb) ? Math.max(0, r.total_mb - r.free_mb) : undefined;
  return {
    cpu: typeof hb.cpu === 'number' ? hb.cpu : undefined,
    load1: typeof hb.load?.[0] === 'number' ? hb.load[0] : undefined,
    mem_used_mb: used(hb.ram),
    mem_total_mb: hb.ram?.total_mb,
    disk_used_mb: used(hb.disk),
    disk_total_mb: hb.disk?.total_mb,
    temperature: typeof hb.temperature === 'number' ? hb.temperature : undefined,
    ...agentSample(hb.agent_memory),
  };
}

/**
 * The agent's own memory of one heartbeat (task VM-687): RSS, V8 heap, cgroup working set and file cache, limits.
 * Absent (older nodes): nothing is counted. With `with_master` it is the master's process and container.
 */
function agentSample(m: NodeHeartbeat['agent_memory']): Partial<NodeSampleInput> {
  if (!m || typeof m.rss_mb !== 'number') return {};
  const v = (n: number | null | undefined) => (typeof n === 'number' ? n : undefined);
  return {
    agent_rss_mb: m.rss_mb,
    agent_heap_used_mb: v(m.heap_used_mb),
    agent_heap_limit_mb: v(m.heap_limit_mb),
    agent_heap_live_mb: v(m.heap_live_mb),
    agent_used_mb: v(m.used_mb),
    agent_file_mb: v(m.file_mb),
    agent_limit_mb: v(m.limit_mb),
    agent_with_master: m.with_master === true,
  };
}

export interface NodeResourceHistoryOptions {
  repo: NodeSampleRepository;
  now?: () => number;
}

export class NodeResourceHistory {
  private readonly now: () => number;

  constructor(private readonly opts: NodeResourceHistoryOptions) {
    this.now = opts.now ?? Date.now;
  }

  /** Records one heartbeat, received at `at` (ISO; the master's clock). */
  record(nodeId: string, hb: NodeHeartbeat): void {
    const at = typeof hb.at === 'string' ? Date.parse(hb.at) : NaN;
    const ms = Number.isFinite(at) ? at : this.now();
    const sample = sampleOf(hb);
    for (const by of NODE_HISTORY_RESOLUTIONS) this.opts.repo.add(nodeId, by, bucketStart(ms, by), sample);
  }

  /** The buckets since `since` (default 24 h ago), at `by` (default: the finest resolution still kept for the range). */
  list(nodeId: string, query: { since?: string | undefined; by?: NodeHistoryResolution | undefined }): NodeHistory {
    const now = this.now();
    const parsed = query.since ? Date.parse(query.since) : NaN;
    const since = Number.isFinite(parsed) ? parsed : now - NODE_HISTORY_KEEP_MS['1m'];
    const by = query.by ?? nodeHistoryResolutionFor(since, now);
    // From the start of the bucket that holds `since`, so the first bucket is not cut off.
    const from = bucketStart(since, by);
    return {
      node_id: nodeId,
      by,
      step_s: NODE_HISTORY_STEP_MS[by] / 1000,
      since: new Date(since).toISOString(),
      samples: this.opts.repo.list(nodeId, by, from),
    };
  }

  /** Removes buckets past their resolution's retention; returns how many per resolution. */
  gc(): Record<NodeHistoryResolution, number> {
    const now = this.now();
    const out = {} as Record<NodeHistoryResolution, number>;
    for (const by of NODE_HISTORY_RESOLUTIONS) {
      out[by] = this.opts.repo.purge(by, new Date(now - NODE_HISTORY_KEEP_MS[by]).toISOString());
    }
    return out;
  }
}
