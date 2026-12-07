// The Usage page's node section (task VM-1011): history rows and runs folded into the range's buckets.
import { describe, expect, it } from 'vitest';
import type { NodeSampleRaw } from '../db/repositories/nodes.js';
import { foldRuns, foldSamples, toSamples } from './nodes.js';

const H = 3_600_000;
const T0 = Date.parse('2026-11-25T00:00:00Z');
const iso = (ms: number) => new Date(ms).toISOString();

const raw = (at: number, cpu: number, mem: number, extra: Partial<NodeSampleRaw> = {}): NodeSampleRaw => ({
  node_id: 'n',
  at: iso(at),
  cpu_sum: cpu,
  cpu_n: 1,
  cpu_max: cpu,
  mem_used_sum: mem,
  mem_n: 1,
  mem_used_max: mem,
  mem_total_mb: 8000,
  disk_used_sum: 100,
  disk_n: 1,
  disk_total_mb: 1000,
  ...extra,
});

describe('foldSamples', () => {
  it('averages over the heartbeats of the longer bucket, keeps the peaks and the last totals', () => {
    const b = new Map();
    foldSamples(b, [raw(T0, 10, 1000), raw(T0 + 15 * 60_000, 30, 3000, { mem_total_mb: 7900 })], H);
    const [s] = toSamples(b, H);
    expect(s).toMatchObject({
      at: iso(T0),
      cpu_pct: 20,
      cpu_max_pct: 30,
      memory_used_mb: 2000,
      memory_max_mb: 3000,
      memory_total_mb: 7900,
      disk_used_mb: 100,
      disk_total_mb: 1000,
      reserved_mb: 0,
      runs: 0,
    });
  });
});

describe('foldRuns', () => {
  it('weights reserved memory by time, keeps its peak and counts active and concurrent runs', () => {
    const b = new Map();
    foldSamples(b, [raw(T0, 10, 1000), raw(T0 + H, 10, 1000)], H);
    foldRuns(
      b,
      [
        // The whole first hour, 2 GB.
        { started_at: iso(T0), ended_at: iso(T0 + H), memory_mb: 2000 },
        // Half of the first hour beside it, 1 GB; ends at once into the next hour's run.
        { started_at: iso(T0 + H / 2), ended_at: iso(T0 + H), memory_mb: 1000 },
        // Still running in the second hour (no end), no recorded request.
        { started_at: iso(T0 + H), ended_at: null, memory_mb: null },
      ],
      T0,
      T0 + 2 * H,
      H,
    );
    const [first, second] = toSamples(b, H);
    expect(first).toMatchObject({ reserved_mb: 2500, reserved_max_mb: 3000, runs: 2, runs_max: 2 });
    // Runs ending exactly at the bucket edge do not count in the next bucket.
    expect(second).toMatchObject({ reserved_mb: 0, reserved_max_mb: 0, runs: 1, runs_max: 1 });
  });

  it('clips runs to the range and adds buckets without heartbeats', () => {
    const b = new Map();
    foldRuns(b, [{ started_at: iso(T0 - 5 * H), ended_at: iso(T0 + H / 4), memory_mb: 4000 }], T0, T0 + H, H);
    const s = toSamples(b, H);
    expect(s).toHaveLength(1);
    expect(s[0]).toMatchObject({ at: iso(T0), reserved_mb: 1000, reserved_max_mb: 4000, runs: 1, cpu_pct: null });
  });
});
