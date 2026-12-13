// The work cycle of workflow.* (VM-1723) as the scheduler, lanes, tasks and prompts read it.
import { describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from './schema.js';
import { workCycle } from './workflow.js';

describe('workCycle (VM-1723)', () => {
  it('direct (default): no automatic parallel runs, a test pass runs alone, lanes capped by max_dev_runs', () => {
    expect(workCycle(DEFAULT_CONFIG)).toEqual({
      mode: 'direct',
      devRuns: 8,
      auto: false,
      testsBeside: false,
      testSessions: 2,
    });
  });

  it('parallel: dev runs up to the maximum with tests beside; one dev run means no automatic parallelism', () => {
    const w = { mode: 'parallel', max_dev_runs: 4, max_merge_test_runs: 3 } as const;
    expect(workCycle({ workflow: w })).toEqual({
      mode: 'parallel',
      devRuns: 4,
      auto: true,
      testsBeside: true,
      testSessions: 3,
    });
    expect(workCycle({ workflow: { ...w, max_dev_runs: 1 } }).auto).toBe(false);
  });
});
