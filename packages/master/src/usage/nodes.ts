/**
 * The Usage page's node section (task VM-1011, SPEC §17.8): per node the resource history (`node_samples` 15-minute
 * buckets, VM-310) rolled up to the range's step — CPU, memory used, disk — next to the memory the runs placed on it
 * reserved (their memory request, time-weighted per bucket, and the peak) and how many runs were active, plus the
 * runs themselves so the page can say which ones were active in a bucket.
 */
import {
  NODE_USAGE_MAX_RUNS,
  type Node,
  type NodeUsage,
  type NodeUsageQuery,
  type NodeUsageRange,
  type NodeUsageReport,
  type NodeUsageRun,
  type NodeUsageSample,
} from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import type { NodeSampleRaw } from '../db/repositories/nodes.js';
import type { NodeRunRow } from '../db/repositories/usage-insights.js';
import { historyWindow } from './period.js';

const MIN = 60_000;
const HOUR = 60 * MIN;
const RANGES: Record<NodeUsageRange, { span: number; step: number }> = {
  '24h': { span: 24 * HOUR, step: 15 * MIN },
  '7d': { span: 7 * 24 * HOUR, step: HOUR },
  '30d': { span: 30 * 24 * HOUR, step: 4 * HOUR },
};

const floorTo = (ms: number, step: number) => Math.floor(ms / step) * step;

export interface NodeUsageOptions {
  repos: Pick<Repositories, 'nodes' | 'nodeSamples' | 'usageInsights'>;
  now?: () => number;
}

/** A bucket being filled. */
interface Acc {
  cpu_sum: number;
  cpu_n: number;
  cpu_max: number | null;
  mem_sum: number;
  mem_n: number;
  mem_max: number | null;
  mem_total: number | null;
  disk_sum: number;
  disk_n: number;
  disk_total: number | null;
  /** Reserved MB × ms (time-weighted). */
  reserved_ms: number;
  reserved_max: number;
  runs: number;
  runs_max: number;
}

const emptyAcc = (): Acc => ({
  cpu_sum: 0,
  cpu_n: 0,
  cpu_max: null,
  mem_sum: 0,
  mem_n: 0,
  mem_max: null,
  mem_total: null,
  disk_sum: 0,
  disk_n: 0,
  disk_total: null,
  reserved_ms: 0,
  reserved_max: 0,
  runs: 0,
  runs_max: 0,
});

const hi = (a: number | null, b: number | null) => (a === null ? b : b === null ? a : Math.max(a, b));

/** Folds one node's history rows into `step` buckets (sums and counts add up, maxima stay, totals as last seen). */
export function foldSamples(buckets: Map<number, Acc>, rows: readonly NodeSampleRaw[], step: number): void {
  for (const r of rows) {
    const at = floorTo(Date.parse(r.at), step);
    let b = buckets.get(at);
    if (!b) buckets.set(at, (b = emptyAcc()));
    b.cpu_sum += r.cpu_sum;
    b.cpu_n += r.cpu_n;
    b.cpu_max = hi(b.cpu_max, r.cpu_max);
    b.mem_sum += r.mem_used_sum;
    b.mem_n += r.mem_n;
    b.mem_max = hi(b.mem_max, r.mem_used_max);
    b.mem_total = r.mem_total_mb ?? b.mem_total;
    b.disk_sum += r.disk_used_sum;
    b.disk_n += r.disk_n;
    b.disk_total = r.disk_total_mb ?? b.disk_total;
  }
}

/**
 * Folds one node's runs into `step` buckets of `[from, to)`: each run counts in every bucket it was active in; the
 * reserved memory is swept over time (a level between consecutive starts/ends) into a time-weighted sum and the
 * bucket's peak, as is the number running at once.
 */
export function foldRuns(
  buckets: Map<number, Acc>,
  runs: readonly Pick<NodeRunRow, 'started_at' | 'ended_at' | 'memory_mb'>[],
  from: number,
  to: number,
  step: number,
): void {
  const events: { t: number; mem: number; n: number }[] = [];
  for (const r of runs) {
    const start = Math.max(from, Date.parse(r.started_at));
    const endRaw = r.ended_at ? Date.parse(r.ended_at) : to;
    const end = Math.min(to, Number.isFinite(endRaw) ? endRaw : to);
    if (!Number.isFinite(start) || end < start) continue;
    const mem = typeof r.memory_mb === 'number' && r.memory_mb > 0 ? r.memory_mb : 0;
    // Active in every bucket from its start's to its end's (a run of no duration still counts in its bucket).
    for (let at = floorTo(start, step); at <= floorTo(Math.max(start, end - 1), step); at += step) {
      let b = buckets.get(at);
      if (!b) buckets.set(at, (b = emptyAcc()));
      b.runs += 1;
    }
    events.push({ t: start, mem, n: 1 }, { t: end, mem: -mem, n: -1 });
  }
  // Ends before starts at the same moment: a run replaced by the next is not counted twice.
  events.sort((a, b) => a.t - b.t || a.n - b.n);
  let level = 0;
  let running = 0;
  for (let i = 0; i < events.length; i++) {
    const e = events[i]!;
    level += e.mem;
    running += e.n;
    const next = events[i + 1]?.t ?? e.t;
    // Nothing running, or more events at this moment (only the level after all of them holds).
    if (running <= 0 || next <= e.t) continue;
    // The level holds over [e.t, next): add it to every bucket the segment touches.
    for (let at = floorTo(e.t, step); at <= floorTo(next - 1, step); at += step) {
      const b = buckets.get(at);
      if (!b) continue;
      const overlap = Math.max(0, Math.min(next, at + step) - Math.max(e.t, at));
      b.reserved_ms += level * overlap;
      b.reserved_max = Math.max(b.reserved_max, level);
      b.runs_max = Math.max(b.runs_max, running);
    }
  }
}

const round = (n: number) => Math.round(n * 10) / 10;
const avg = (sum: number, n: number) => (n > 0 ? round(sum / n) : null);

/** The filled buckets as samples, oldest first. */
export function toSamples(buckets: Map<number, Acc>, step: number): NodeUsageSample[] {
  return [...buckets.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([at, b]) => ({
      at: new Date(at).toISOString(),
      cpu_pct: avg(b.cpu_sum, b.cpu_n),
      cpu_max_pct: b.cpu_max,
      memory_used_mb: avg(b.mem_sum, b.mem_n),
      memory_max_mb: b.mem_max,
      memory_total_mb: b.mem_total,
      reserved_mb: round(b.reserved_ms / step),
      reserved_max_mb: b.reserved_max,
      disk_used_mb: avg(b.disk_sum, b.disk_n),
      disk_total_mb: b.disk_total,
      runs: b.runs,
      runs_max: b.runs_max,
    }));
}

export class NodeUsageReporter {
  private readonly now: () => number;

  constructor(private readonly opts: NodeUsageOptions) {
    this.now = opts.now ?? Date.now;
  }

  /** `GET /usage/nodes`. */
  report(query: NodeUsageQuery = {}): NodeUsageReport {
    // A preset range back from now, or a custom period (VM-1012).
    const { range, sinceMs, untilMs: now, step } = historyWindow(query, RANGES, '24h', this.now());
    const since = new Date(sinceMs).toISOString();
    const until = new Date(now).toISOString();
    const samples = new Map<string, NodeSampleRaw[]>();
    for (const r of this.opts.repos.nodeSamples.raw('15m', since)) {
      if (r.at >= until) continue;
      const list = samples.get(r.node_id) ?? [];
      list.push(r);
      samples.set(r.node_id, list);
    }
    const allRuns = this.opts.repos.usageInsights.nodeRuns(since, until);
    const runsBy = new Map<string, NodeRunRow[]>();
    for (const r of allRuns) {
      const list = runsBy.get(r.node_id) ?? [];
      list.push(r);
      runsBy.set(r.node_id, list);
    }
    const nodes: NodeUsage[] = (this.opts.repos.nodes.list() as Node[])
      .slice()
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((n) => {
        const buckets = new Map<number, Acc>();
        foldSamples(buckets, samples.get(n.id) ?? [], step);
        foldRuns(buckets, runsBy.get(n.id) ?? [], sinceMs, now, step);
        return { id: n.id, name: n.name, status: n.status, samples: toSamples(buckets, step) };
      });
    const runs: NodeUsageRun[] = allRuns.slice(0, NODE_USAGE_MAX_RUNS).map((r) => ({
      id: r.id,
      node_id: r.node_id,
      project_id: r.project_id,
      mode: r.mode,
      status: r.status,
      task_key: r.task_key,
      task_count: r.task_count ?? 0,
      started_at: r.started_at,
      ended_at: r.ended_at,
      memory_mb: typeof r.memory_mb === 'number' ? r.memory_mb : null,
    }));
    return {
      range,
      since,
      until,
      step_s: step / 1000,
      nodes,
      runs,
      runs_truncated: allRuns.length > NODE_USAGE_MAX_RUNS,
    };
  }
}
