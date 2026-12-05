import { describe, expect, it } from 'vitest';
import type { Run } from '@vibem/shared';
import { fetchActiveRuns, nodesRunSummary, runKpi, runSlots, slotUse, type ListRuns } from './slots.js';

describe('runSlots (task 398)', () => {
  const n = (max_runs: number, ready = true) => ({ capacity: { max_runs } as never, ready });
  it('is the smaller of the cluster cap and the ready nodes’ max runs', () => {
    expect(runSlots([n(1), n(2)], (x) => x.ready, 2)).toBe(2);
    expect(runSlots([n(1), n(4, false)], (x) => x.ready, 2)).toBe(1);
    expect(runSlots([n(1), n(2)], (x) => x.ready, undefined)).toBe(3);
    // No node: no slot, whatever the cap says.
    expect(runSlots([], () => true, 2)).toBe(0);
  });
  it("a run's test machine node adds no slot (task VM-535)", () => {
    const tm = { ...n(2), labels: { 'vibem.test-machine': 'abcd1234-1' } };
    expect(runSlots([n(1), tm], (x) => x.ready, undefined)).toBe(1);
    expect(runSlots([tm], (x) => x.ready, 4)).toBe(0);
  });
});

describe('Nodes run summary (VM-358)', () => {
  // The audit's moment: three dev/test runs and the global controller session on a node with max_runs 1.
  const runs = [
    { mode: 'dev', status: 'running' },
    { mode: 'controller', status: 'running' },
    { mode: 'dev', status: 'running' },
    { mode: 'test', status: 'running' },
    { mode: 'dev', status: 'succeeded' },
  ] as const;

  it('counts work runs against the work slots and the controller session apart, as the Dashboard KPI', () => {
    const k = runKpi(runs);
    expect(k).toEqual({ running: 3, waiting: 0, sessions: 1, unreachable: 0, cordoned: 0 });
    // Never more used than total (VM-609): the runs beyond the limit are named.
    const line = nodesRunSummary(k, 1);
    expect(`${line.value}${line.text}`).toBe('1/1 run slots in use · 2 over the limit · 1 session');
  });

  it('a lone controller session takes no slot', () => {
    const line = nodesRunSummary(runKpi([{ mode: 'controller', status: 'running' }]), 2);
    expect(`${line.value}${line.text}`).toBe('0/2 run slots in use · 1 session');
  });

  it('names waiting runs, unknown slots and no ready node', () => {
    const k = runKpi([...runs, { mode: 'merge', status: 'queued' }]);
    expect(Object.values(nodesRunSummary(k, 3)).join('')).toBe(
      '3/3 run slots in use · 1 starting or queued · 1 session',
    );
    expect(Object.values(nodesRunSummary(k, null)).join('')).toBe(
      '3/– run slots in use · 1 starting or queued · 1 session',
    );
    expect(Object.values(nodesRunSummary(k, 0)).join('')).toBe(
      '3 running · no run slots while no node is ready · 1 starting or queued · 1 session',
    );
  });
});

describe('runs on nodes whose slots are not counted (VM-609)', () => {
  // The audit's moment: one ready node (max_runs 1) and an unreachable node still holding 3 running runs.
  const states: Record<string, string> = { R: 'ready', U: 'unreachable', C: 'cordoned' };
  const runs = [
    { mode: 'dev', status: 'running', node_id: 'R' },
    { mode: 'dev', status: 'running', node_id: 'U' },
    { mode: 'test', status: 'running', node_id: 'U' },
    { mode: 'merge', status: 'running', node_id: 'U' },
    { mode: 'controller', status: 'running', node_id: 'R' },
  ] as const;

  it('counts them apart and never reports more used than total', () => {
    const k = runKpi(runs, (id) => states[id]);
    expect(k).toEqual({ running: 1, waiting: 0, sessions: 1, unreachable: 3, cordoned: 0 });
    const line = nodesRunSummary(k, 1);
    expect(`${line.value}${line.text}`).toBe('1/1 run slots in use · 3 on unreachable nodes · 1 session');
    // Without node states (older callers) every running work run counts.
    expect(runKpi(runs).running).toBe(4);
  });

  it('cordoned and draining nodes, unknown nodes, no ready node', () => {
    const k = runKpi(
      [
        { mode: 'dev', status: 'running', node_id: 'C' },
        { mode: 'dev', status: 'running', node_id: 'U' },
        { mode: 'dev', status: 'running', node_id: 'gone' },
        { mode: 'dev', status: 'running', node_id: null },
      ],
      (id) => states[id],
    );
    expect(k).toMatchObject({ running: 2, unreachable: 1, cordoned: 1 });
    expect(slotUse(k, 4)).toEqual({ used: 2, note: ' · 1 on unreachable node · 1 on cordoned node' });
    expect(slotUse(k, 1)).toEqual({
      used: 1,
      note: ' · 1 over the limit · 1 on unreachable node · 1 on cordoned node',
    });
    const none = runKpi([{ mode: 'dev', status: 'running', node_id: 'U' }], (id) => states[id]);
    expect(Object.values(nodesRunSummary(none, 0)).join('')).toBe(
      '0 running · no run slots while no node is ready · 1 on unreachable node',
    );
  });
});

describe('fetchActiveRuns (VM-695)', () => {
  // The audit's master: 3 active runs created before 400 later runs that ended (index 337+ of the newest-first list).
  const all = [
    ...Array.from({ length: 400 }, (_, i) => ({ id: `ended-${i}`, mode: 'dev', status: 'succeeded' })),
    { id: 'shop-dev', mode: 'dev', status: 'running' },
    { id: 'music-dev', mode: 'dev', status: 'running' },
    { id: 'flat-test', mode: 'test', status: 'running' },
    { id: 'ctl', mode: 'controller', status: 'running' },
    ...Array.from({ length: 30 }, (_, i) => ({ id: `old-${i}`, mode: 'dev', status: 'failed' })),
  ] as unknown as Run[];
  /** `GET /runs` as the master answers it: newest first, `filter[status]` any-of, `limit`, keyset cursor. */
  const fakeList =
    (rows: Run[], calls: Record<string, string | number>[]): ListRuns =>
    async (query) => {
      calls.push(query);
      const wanted = typeof query['filter[status]'] === 'string' ? query['filter[status]'].split(',') : null;
      const hits = rows.filter((r) => !wanted || wanted.includes(r.status));
      const from = query.cursor ? Number(query.cursor) : 0;
      const end = from + Number(query.limit ?? 100);
      return { items: hits.slice(from, end), next_cursor: end < hits.length ? String(end) : null };
    };

  it('counts every active run however many newer runs ended (the newest 50 had none)', async () => {
    const calls: Record<string, string | number>[] = [];
    const runs = await fetchActiveRuns(fakeList(all, calls));
    expect(calls[0]!['filter[status]']).toBe('queued,starting,running');
    expect(runs.map((r) => r.id)).toEqual(['shop-dev', 'music-dev', 'flat-test', 'ctl']);
    expect(runKpi(runs)).toMatchObject({ running: 3, waiting: 0, sessions: 1 });
    // What the overview read before: the newest 50 runs, no active one among them.
    expect(runKpi(all.slice(0, 50)).running).toBe(0);
  });

  it('follows next_cursor past a full page and stops when there is none', async () => {
    const many = Array.from({ length: 1200 }, (_, i) => ({
      id: `r${i}`,
      mode: 'dev',
      status: 'queued',
    })) as unknown as Run[];
    const calls: Record<string, string | number>[] = [];
    expect(await fetchActiveRuns(fakeList(many, calls))).toHaveLength(1200);
    expect(calls.map((c) => c.cursor ?? null)).toEqual([null, '500', '1000']);
  });
});
