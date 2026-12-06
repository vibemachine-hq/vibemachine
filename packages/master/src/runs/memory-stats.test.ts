// Peak memory from data (task VM-442): percentiles per mode and overall, the suggestion, run stats groups.
import { resolveConfig, type Run } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import {
  measuredMemory,
  memorySetBy,
  peakMemory,
  peakPids,
  percentile,
  projectMemoryStats,
  withMeasuredMemory,
} from './memory-stats.js';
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
      // dev: p50 1100 × 1.25 = 1375 → 1408, p95 1400 × 1.25 = 1750 → 1792 (VM-974); test: too few runs.
      {
        mode: 'dev',
        runs: 6,
        p50_mb: 1100,
        p95_mb: 1400,
        max_mb: 1400,
        oom: 0,
        suggestion: { request_mb: 1408, limit_mb: 1792 },
      },
      { mode: 'test', runs: 2, p50_mb: 500, p95_mb: 600, max_mb: 600, oom: 0, suggestion: null },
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

  it('per mode the newest `last` of that mode; idle controller/chat sessions count (VM-974)', () => {
    const runs = [
      ...[700, 800, 900, 1000, 1100].map((p) => run('controller', p, { status: 'idle', ended_at: null })),
      ...Array.from({ length: 10 }, () => run('dev', 3000)),
    ];
    const s = projectMemoryStats(runs, 6);
    // Overall: the newest 6 runs are all dev; per mode the controller keeps its own window.
    expect(s.overall).toMatchObject({ runs: 6, p50_mb: 3000 });
    expect(s.modes.find((m) => m.mode === 'controller')).toMatchObject({
      runs: 5,
      p50_mb: 900,
      suggestion: { request_mb: 1152, limit_mb: 1408 },
    });
    expect(s.modes.find((m) => m.mode === 'dev')).toMatchObject({ runs: 6 });
  });

  it('measured defaults per mode, only where the config leaves memory unset (VM-974)', () => {
    const runs = [
      ...[1000, 1200, 1400, 1600, 2000].map((p) => run('chat', p)),
      ...[2000, 2400].map((p) => run('dev', p)),
      run('chat', 9000, { status: 'running', ended_at: null }),
    ];
    const chat = measuredMemory(runs, 'chat')!;
    // p50 1400 × 1.25 = 1750 → 1792; p95 2000 × 1.25 = 2500 → 2560; the running chat is not counted.
    expect(chat).toEqual({ mode: 'chat', runs: 5, p50_mb: 1400, p95_mb: 2000, request_mb: 1792, limit_mb: 2560 });
    expect(measuredMemory(runs, 'dev')).toBeNull();
    expect(measuredMemory(runs, 'controller')).toBeNull();

    const base = { limits: { memory_mb: null as number | null }, requests: { memory_mb: 2048 } };
    const unset = { request: false, limit: false };
    const both = withMeasuredMemory(base, unset, chat);
    expect(both).toMatchObject({ limits: { memory_mb: 2560 }, requests: { memory_mb: 1792 } });
    expect(both.notes?.[0]).toBe(
      'memory request 1792 MB, limit 2560 MB measured from 5 chat runs (p50 1400 / p95 2000 MB × 1.25)',
    );
    // Nothing measured: unchanged.
    expect(withMeasuredMemory(base, unset, null)).toBe(base);
    // A layer sets both: unchanged.
    const set = { limits: { memory_mb: 4096 }, requests: { memory_mb: 3072 } };
    expect(withMeasuredMemory(set, { request: true, limit: true }, chat)).toBe(set);
    // Only the limit set: the measured request, capped at the limit.
    const limited = { limits: { memory_mb: 1024 }, requests: { memory_mb: 1024 } };
    expect(withMeasuredMemory(limited, { request: false, limit: true }, chat)).toMatchObject(limited);
    // Only the request set: the measured limit, raised to a larger set request.
    const big = { limits: { memory_mb: null }, requests: { memory_mb: 3000 } };
    expect(withMeasuredMemory(big, { request: true, limit: false }, chat)).toMatchObject({
      limits: { memory_mb: 3000 },
      requests: { memory_mb: 3000 },
    });
    const small = { limits: { memory_mb: null }, requests: { memory_mb: 512 } };
    expect(withMeasuredMemory(small, { request: true, limit: false }, chat).notes).toEqual([
      'memory limit 2560 MB measured from 5 chat runs (p50 1400 / p95 2000 MB × 1.25)',
    ]);
  });

  it('a key counts as set when a layer above the defaults gives it, null included (VM-974)', () => {
    const at = (layers: Parameters<typeof resolveConfig>[0]) => memorySetBy(resolveConfig(layers).explain);
    expect(at({})).toEqual({ request: false, limit: false });
    expect(at({ project: { resources: { requests: { memory_mb: 1024 } } } })).toEqual({ request: true, limit: false });
    expect(at({ global: { resources: { limits: { memory_mb: null } } } })).toEqual({ request: false, limit: true });
    // The pre-212 key reads as the limit.
    expect(at({ project: { resources: { mem_limit_mb: 4096 } } as never })).toEqual({ request: false, limit: true });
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
