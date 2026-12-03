// Test machines at run end (task VM-689): onRunEnded runs detached from the run.ended event and must never reject.
import { describe, expect, it } from 'vitest';
import { TestMachines, type TestMachinesDeps } from './test-machines.js';

describe('TestMachines.onRunEnded (VM-689)', () => {
  it('logs a failing sweep instead of rejecting (the database closed under it)', async () => {
    const logs: string[] = [];
    const closed = () => {
      throw new TypeError('The database connection is not open');
    };
    const deps = {
      repos: { runs: { list: closed } },
      nodes: { connectedNodeIds: () => [] },
      bound: () => [{ run_id: 'R1', id: 'tm1' }],
      onRemoved: async () => undefined,
      log: (m: string) => logs.push(m),
    } as unknown as TestMachinesDeps;
    const tm = new TestMachines(deps);
    await expect(tm.onRunEnded({ id: 'R1', project_id: 'P1', status: 'succeeded' })).resolves.toBeUndefined();
    expect(logs).toEqual(['test machines after run R1: The database connection is not open']);
  });
});
