// Live events refetch each shown query once per burst and never twice at the same time (VM-2234).
import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { domainsOf } from './events.js';
import { FLUSH_MS, gapMs, HIDDEN_GAP_MS, LiveRefresh, MAX_GAP_MS, MIN_GAP_MS } from './live-refresh.js';

let client: QueryClient;
let refresh: LiveRefresh;
let hidden: boolean;
let offs: (() => void)[];

beforeEach(() => {
  vi.useFakeTimers();
  client = new QueryClient();
  hidden = false;
  refresh = new LiveRefresh(client, () => hidden);
  offs = [];
});
afterEach(() => {
  refresh.stop();
  for (const off of offs) off();
  client.clear();
  vi.useRealTimers();
});

/** A shown query whose load takes `ms`; `value` is read when the load starts, like a server that answers slowly. */
function shown(key: string[], ms: number, value: () => unknown = () => 0) {
  const stat = { loads: 0, active: 0, peak: 0 };
  const observer = new QueryObserver(client, {
    queryKey: key,
    queryFn: async () => {
      stat.loads++;
      stat.peak = Math.max(stat.peak, ++stat.active);
      const v = value();
      await new Promise((r) => setTimeout(r, ms));
      stat.active--;
      return v;
    },
  });
  offs.push(observer.subscribe(() => undefined));
  return stat;
}

describe('LiveRefresh (VM-2234)', () => {
  it('rests ≥ 2 s and nine times the load, at most 30 s; 30 s in a hidden tab', () => {
    expect(gapMs(5, false)).toBe(MIN_GAP_MS);
    expect(gapMs(1000, false)).toBe(9000);
    expect(gapMs(60_000, false)).toBe(MAX_GAP_MS);
    expect(gapMs(5, true)).toBe(HIDDEN_GAP_MS);
  });

  it('three streaming runs reload no list', async () => {
    const board = shown(['tasks', 'board', 'P'], 800);
    const runs = shown(['runs', 'live', 'P'], 50);
    await vi.advanceTimersByTimeAsync(1000);
    for (let i = 0; i < 360; i++) {
      refresh.touch(domainsOf(i % 4 ? 'run.event' : 'run.log'));
      await vi.advanceTimersByTimeAsync(55);
    }
    expect([board.loads, runs.loads]).toEqual([1, 1]);
  });

  it('a steady stream of task changes: no overlapping reloads, at most a tenth of the time, the last change shown', async () => {
    let version = 0;
    const board = shown(['tasks', 'board', 'P'], 800, () => version);
    await vi.advanceTimersByTimeAsync(1000);
    for (let i = 0; i < 600; i++) {
      version++;
      refresh.touch(domainsOf('task.updated'));
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(board.peak).toBe(1);
    expect(board.loads).toBeGreaterThan(5);
    expect(board.loads).toBeLessThanOrEqual(1 + 8);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(client.getQueryData(['tasks', 'board', 'P'])).toBe(600);
    const settled = board.loads;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(board.loads).toBe(settled);
  });

  it('a single event after a quiet spell refetches at once', async () => {
    const board = shown(['tasks', 'board', 'P'], 20);
    await vi.advanceTimersByTimeAsync(100);
    refresh.touch(['tasks']);
    await vi.advanceTimersByTimeAsync(FLUSH_MS);
    expect(board.loads).toBe(2);
  });

  it('an event during a load it did not start is not lost', async () => {
    let version = 1;
    const board = shown(['tasks', 'board', 'P'], 500, () => version);
    await vi.advanceTimersByTimeAsync(100); // the first load has read version 1
    version = 2;
    refresh.touch(['tasks']);
    await vi.advanceTimersByTimeAsync(500);
    expect(client.getQueryData(['tasks', 'board', 'P'])).toBe(1);
    await vi.advanceTimersByTimeAsync(6000);
    expect(client.getQueryData(['tasks', 'board', 'P'])).toBe(2);
    expect(board).toMatchObject({ loads: 2, peak: 1 });
  });

  it('a hidden tab rests 30 s and catches up when it is shown; other roots and unshown queries load nothing', async () => {
    const board = shown(['tasks', 'board', 'P'], 20);
    const nodes = shown(['nodes', 'list'], 20);
    client.setQueryData(['tasks', 'one', 'T'], 1);
    await vi.advanceTimersByTimeAsync(100);
    hidden = true;
    for (let i = 0; i < 20; i++) {
      refresh.touch(['tasks']);
      await vi.advanceTimersByTimeAsync(1000);
    }
    expect(board.loads).toBe(2);
    hidden = false;
    refresh.shown();
    await vi.advanceTimersByTimeAsync(50);
    expect(board.loads).toBe(3);
    expect(nodes.loads).toBe(1);
    expect(client.getQueryState(['tasks', 'one', 'T'])?.isInvalidated).toBe(true);
  });
});
