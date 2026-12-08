// The master's own memory history (task VM-723): process samples folded into 1m/15m buckets, read back by range,
// pruned by the gc job.
import type { ProcessMemory } from '@vibem/node';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MasterDatabase } from '../db/index.js';
import { gcRunner } from '../jobs/gc.js';
import { memoryDb } from '../../test/db.js';
import { MasterResourceHistory, masterSampleOf } from './master-history.js';

const T0 = Date.parse('2026-12-05T10:00:00.000Z');
const MIN = 60_000;
let clock = T0;
let mdb: MasterDatabase;
let next: ProcessMemory;
let history: MasterResourceHistory;

const mem = (rss: number, extra: Partial<ProcessMemory> = {}): ProcessMemory => ({
  rss_mb: rss,
  heap_used_mb: rss / 2,
  heap_limit_mb: 1024,
  used_mb: rss + 100,
  file_mb: 50,
  peak_mb: rss + 200,
  limit_mb: 2048,
  ...extra,
});

beforeEach(() => {
  clock = T0;
  mdb = memoryDb();
  next = mem(200);
  history = new MasterResourceHistory({
    repo: mdb.repos.masterSamples,
    sample: async () => next,
    withNode: false,
    now: () => clock,
  });
});
afterEach(() => mdb.close());

describe('MasterResourceHistory', () => {
  it('folds samples into 1m and 15m buckets: averages, maxima, limits as last sampled', async () => {
    next = mem(200, { heap_live_mb: 80 });
    clock = T0 + 5_000;
    await history.tick();
    next = mem(300, { heap_live_mb: 100, heap_limit_mb: 1500, limit_mb: null, file_mb: null });
    clock = T0 + 20_000;
    await history.tick();
    next = mem(400);
    clock = T0 + MIN + 1;
    await history.tick();
    next = mem(100);
    clock = T0 + 16 * MIN;
    await history.tick();
    clock = T0 + 20 * MIN;

    const minute = history.list({ since: new Date(T0).toISOString(), by: '1m' });
    expect(minute).toMatchObject({ by: '1m', step_s: 60, since: new Date(T0).toISOString() });
    expect(minute.samples.map((s) => s.at)).toEqual([
      '2026-12-05T10:00:00.000Z',
      '2026-12-05T10:01:00.000Z',
      '2026-12-05T10:16:00.000Z',
    ]);
    expect(minute.samples[0]).toEqual({
      at: '2026-12-05T10:00:00.000Z',
      samples: 2,
      rss_mb: 250,
      rss_max_mb: 300,
      heap_used_mb: 125,
      heap_max_mb: 150,
      heap_limit_mb: 1500,
      heap_live_mb: 90,
      used_mb: 350,
      used_max_mb: 400,
      // The second sample had no file cache: the average is over the one that had it.
      file_mb: 50,
      // As last sampled: the limit was lifted.
      limit_mb: null,
      with_node: false,
      // No event-loop probe here (VM-892).
      loop_p50_ms: null,
      loop_p99_ms: null,
      loop_p99_max_ms: null,
      handles: null,
      handles_max: null,
    });
    // No live heap before the first major GC: null, not 0.
    expect(minute.samples[1]!.heap_live_mb).toBeNull();

    const quarter = history.list({ since: new Date(T0).toISOString(), by: '15m' });
    expect(quarter.samples.map((s) => [s.at, s.samples, s.rss_max_mb])).toEqual([
      ['2026-12-05T10:00:00.000Z', 3, 400],
      ['2026-12-05T10:15:00.000Z', 1, 100],
    ]);
    // Default range: the last 24 h at 1m.
    expect(history.list({}).by).toBe('1m');
    expect(history.list({ since: new Date(T0 - 3 * 24 * 3600_000).toISOString() }).by).toBe('15m');
  });

  it('marks samples of a master that hosts the in-process node; a failing sample is reported and skipped', async () => {
    const errors: unknown[] = [];
    let fail = false;
    const h = new MasterResourceHistory({
      repo: mdb.repos.masterSamples,
      sample: async () => {
        if (fail) throw new Error('no /proc');
        return mem(10);
      },
      withNode: true,
      now: () => clock,
      onError: (e) => errors.push(e),
    });
    await h.tick();
    fail = true;
    await h.tick();
    const s = h.list({ since: new Date(T0).toISOString(), by: '1m' }).samples;
    expect(s).toHaveLength(1);
    expect(s[0]).toMatchObject({ samples: 1, rss_mb: 10, with_node: true });
    expect(errors).toHaveLength(1);
  });

  it('starts sampling at once, then every everyMs, and stops', async () => {
    let calls = 0;
    const h = new MasterResourceHistory({
      repo: mdb.repos.masterSamples,
      sample: async () => (calls++, mem(10)),
      withNode: false,
      everyMs: 20,
      now: () => clock,
    });
    h.start();
    h.start();
    await new Promise((r) => setTimeout(r, 70));
    await h.stop();
    const after = calls;
    expect(after).toBeGreaterThanOrEqual(2);
    await new Promise((r) => setTimeout(r, 50));
    expect(calls).toBe(after);
  });

  it('gc job removes buckets past their retention', async () => {
    clock = T0;
    await history.tick();
    clock = T0 + 2 * 24 * 3600_000;
    await history.tick();
    const out = await gcRunner(
      mdb.repos,
      () => clock,
      undefined,
      undefined,
      undefined,
      history,
    )({
      progress: () => undefined,
      log: () => undefined,
      signal: new AbortController().signal,
    } as never);
    expect(out).toMatchObject({ master_history_purged: { '1m': 1, '15m': 0 } });
    expect(history.list({ since: new Date(T0).toISOString(), by: '1m' }).samples).toHaveLength(1);
    expect(history.list({ since: new Date(T0).toISOString(), by: '15m' }).samples).toHaveLength(2);
  });

  it('folds the event-loop delay and handles of each sample in (VM-892)', async () => {
    const loops = [
      { loop_p50_ms: 2, loop_p99_ms: 10, handles: 20 },
      { handles: 30 }, // the probe had not measured a window yet: no delay values
      { loop_p50_ms: 4, loop_p99_ms: 30, handles: 40 },
    ];
    let i = 0;
    const withLoop = new MasterResourceHistory({
      repo: mdb.repos.masterSamples,
      sample: async () => next,
      withNode: false,
      loop: () => loops[i++]!,
      now: () => clock,
    });
    for (let n = 0; n < 3; n++) {
      clock = T0 + n * 15_000;
      await withLoop.tick();
    }
    const [bucket] = withLoop.list({ since: new Date(T0).toISOString(), by: '1m' }).samples;
    expect(bucket).toMatchObject({
      samples: 3,
      loop_p50_ms: 3,
      loop_p99_ms: 20,
      loop_p99_max_ms: 30,
      handles: 30,
      handles_max: 40,
    });
  });

  it('masterSampleOf maps nulls to absent values', () => {
    expect(masterSampleOf(mem(5, { used_mb: null, file_mb: null, limit_mb: null }), false)).toEqual({
      rss_mb: 5,
      heap_used_mb: 2.5,
      heap_limit_mb: 1024,
      heap_live_mb: undefined,
      used_mb: undefined,
      file_mb: undefined,
      limit_mb: undefined,
      with_node: false,
    });
  });
});
