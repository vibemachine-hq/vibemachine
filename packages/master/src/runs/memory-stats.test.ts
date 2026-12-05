// Peak memory from data (task VM-442): percentiles per mode and overall, the suggestion, run stats groups.
import type { Run } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { peakMemory, peakPids, percentile, projectMemoryStats } from './memory-stats.js';
import { groupRuns } from './stamps.js';

let seq = 0;
const run = (mode: string, peak: number | null, over: Partial<Run> = {}): Run =>
  ({
    id: `R${++seq}`,
    mode,
    status: 'succeeded',
    created_at: `2026-12-01T10:${String(seq).padStart(2, '0')}:00.000Z`,
    ended_at: `2026-12-01T11:${String(seq).padStart(2, '0')}:00.000Z`,
    usage: { input: 0, output: 0, cache_read: 0, cache_write: 0, cost_usd: 0 },
    stamps: {},
    resources_used: peak === undefined ? null : { peak_memory_mb: peak, limit_mb: 4096, oom: false },
    ...over,
  }) as unknown as Run;

describe('peak memory (task VM-442)', () => {
  it('nearest-rank percentiles', () => {
    const v = [100, 200, 300, 400, 500, 600, 700, 800, 900, 1000];
    expect(percentile(v, 50)).toBe(500);
    expect(percentile(v, 95)).toBe(1000);
    expect(percentile([42], 95)).toBe(42);
    expect(percentile([], 50)).toBe(0);
  });

  it('skips runs without a measurement and counts OOM kills', () => {
    expect(peakMemory([run('dev', null, { resources_used: null })])).toBeNull();
    expect(
      peakMemory([
        run('dev', 1000),
        run('dev', null, { resources_used: { peak_memory_mb: null, limit_mb: 2048, oom: true } }),
        run('dev', 3000, { resources_used: { peak_memory_mb: 3000, limit_mb: 3072, oom: true } }),
      ]),
    ).toEqual({ runs: 2, p50_mb: 1000, p95_mb: 3000, max_mb: 3000, oom: 2 });
  });

  it('per mode, overall and a suggestion from enough measured runs; ended runs only, newest `last`', () => {
    const runs = [
      ...[900, 1000, 1100, 1200, 1300, 1400].map((p) => run('dev', p)),
      ...[500, 600].map((p) => run('test', p)),
      run('dev', 9000, { status: 'running', ended_at: null }),
      run('merge', null, { resources_used: null }),
    ];
    const s = projectMemoryStats(runs, 50);
    expect(s.modes).toEqual([
      { mode: 'dev', runs: 6, p50_mb: 1100, p95_mb: 1400, max_mb: 1400, oom: 0 },
      { mode: 'test', runs: 2, p50_mb: 500, p95_mb: 600, max_mb: 600, oom: 0 },
    ]);
    expect(s.overall).toEqual({ runs: 8, p50_mb: 1000, p95_mb: 1400, max_mb: 1400, oom: 0 });
    // request: 1000 × 1.25 = 1250 → 1280; limit: 1400 × 1.25 = 1750 → 1792.
    expect(s.suggestion).toEqual({ request_mb: 1280, limit_mb: 1792 });
    expect(s.reason).toBeNull();
    // Only the newest 3 ended runs: too few for a suggestion.
    const few = projectMemoryStats(runs, 3);
    expect(few.suggestion).toBeNull();
    expect(few.reason).toBe('2 of the last 3 ended runs measured their peak memory; a suggestion needs 5');
    expect(projectMemoryStats([], 50)).toMatchObject({ modes: [], overall: null, suggestion: null });
  });

  it('small peaks still get at least 256 MB', () => {
    const s = projectMemoryStats(
      [10, 20, 30, 40, 50].map((p) => run('dev', p)),
      50,
    );
    expect(s.suggestion).toEqual({ request_mb: 256, limit_mb: 256 });
  });

  it('run stats groups carry their peak pids and how many runs hit the limit (VM-758)', () => {
    const used = (pids_peak: number | null, pids_refused?: number) => ({
      resources_used: {
        peak_memory_mb: 100,
        limit_mb: 4096,
        oom: false,
        pids_peak,
        pids_limit: 1024,
        ...(pids_refused !== undefined ? { pids_refused } : {}),
      },
    });
    expect(peakPids([run('dev', 100), run('dev', null, { resources_used: null })])).toBeNull();
    expect(peakPids([run('dev', 1, used(300, 0)), run('dev', 1, used(1024, 5)), run('dev', 1, used(null, 1))])).toEqual(
      { runs: 2, p95: 1024, max: 1024, limit_hit: 2 },
    );
    const stats = groupRuns([run('test', 1, used(900, 2)), run('dev', 1000)], ['mode']);
    expect(stats.groups.find((g) => g.key.mode === 'test')!.peak_pids).toEqual({
      runs: 1,
      p95: 900,
      max: 900,
      limit_hit: 1,
    });
    expect(stats.groups.find((g) => g.key.mode === 'dev')!.peak_pids).toBeNull();
  });

  it('run stats groups carry their peak memory', () => {
    const stats = groupRuns(
      [run('dev', 1000), run('dev', 2000), run('test', null, { resources_used: null })],
      ['mode'],
    );
    expect(stats.groups.find((g) => g.key.mode === 'dev')!.peak_memory).toEqual({
      runs: 2,
      p50_mb: 1000,
      p95_mb: 2000,
      max_mb: 2000,
      oom: 0,
    });
    expect(stats.groups.find((g) => g.key.mode === 'test')!.peak_memory).toBeNull();
  });
});
