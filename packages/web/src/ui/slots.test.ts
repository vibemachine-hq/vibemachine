import { describe, expect, it } from 'vitest';
import { nodesRunSummary, runKpi, runSlots, slotUse } from './slots.js';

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
