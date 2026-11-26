// Live run usage for the heartbeat (task 277): CPU from deltas of Docker's one-shot stats, memory without page cache.
import { describe, expect, it } from 'vitest';
import { MetricsCollector } from './metrics.js';
import { RunStatsCollector } from './run-stats.js';

function engine(samples: Record<string, { total: number; system: number; usage: number; cache: number }[]>) {
  const calls: string[] = [];
  const containers = [
    { Id: 'c1', Labels: { 'vibem.run': 'R1', 'vibem.node': 'N1' } },
    { Id: 'c2', Labels: { 'vibem.run': 'R2', 'vibem.node': 'N2' } }, // another node sharing the daemon
    { Id: 'c3', Labels: {} }, // no run label
  ];
  return {
    calls,
    json: (_method: string, path: string) => {
      calls.push(path);
      if (path.startsWith('/containers/json')) return Promise.resolve(containers);
      const id = /\/containers\/([^/]+)\/stats/.exec(path)![1]!;
      const s = samples[id]!.shift()!;
      return Promise.resolve({
        cpu_stats: { cpu_usage: { total_usage: s.total }, system_cpu_usage: s.system, online_cpus: 4 },
        memory_stats: { usage: s.usage, stats: { inactive_file: s.cache } },
      });
    },
  };
}

describe('RunStatsCollector (task 277)', () => {
  it('CPU % from the previous sample (100 = one core), memory without cache, only this node’s runs', async () => {
    const MB = 1024 * 1024;
    const e = engine({
      c1: [
        { total: 1e9, system: 100e9, usage: 600 * MB, cache: 100 * MB },
        { total: 3e9, system: 120e9, usage: 700 * MB, cache: 100 * MB },
      ],
    });
    const c = new RunStatsCollector(e as never, 'N1');
    expect(await c.collect()).toEqual({ R1: { cpu_pct: null, memory_mb: 500 } });
    // 2e9 of 20e9 system ns on 4 CPUs = 0.1 × 4 × 100 = 40 %.
    expect(await c.collect()).toEqual({ R1: { cpu_pct: 40, memory_mb: 600 } });
    expect(e.calls[0]).toContain(encodeURIComponent('vibem.kind=run'));
    expect(e.calls.filter((p) => p.includes('/stats')).every((p) => p.includes('one-shot=true'))).toBe(true);
  });

  it('the heartbeat carries the latest finished measurement, refreshed at most every statsEveryMs', async () => {
    let n = 0;
    let clock = 0;
    const m = new MetricsCollector({
      runStats: () => Promise.resolve({ R1: { cpu_pct: ++n, memory_mb: 10 } }),
      statsEveryMs: 30_000,
      now: () => clock,
      probe: {
        cpuTimes: () => [],
        loadavg: () => [0, 0, 0],
        memory: () => ({ total: 0, free: 0 }),
        disk: () => Promise.reject(new Error('n/a')),
        readFile: () => Promise.reject(new Error('n/a')),
        readdir: () => Promise.resolve([]),
        exec: () => Promise.reject(new Error('n/a')),
        dockerPing: () => Promise.resolve(false),
      },
    });
    expect((await m.collect()).run_stats).toBeUndefined(); // the first measurement is still running
    await m.statsSettled();
    expect((await m.collect()).run_stats).toEqual({ R1: { cpu_pct: 1, memory_mb: 10 } });
    clock += 31_000;
    await m.collect();
    await m.statsSettled();
    expect((await m.collect()).run_stats?.R1?.cpu_pct).toBe(2);
  });
});
