import { describe, expect, it } from 'vitest';
import { runSlots } from './slots.js';

describe('runSlots (task 398)', () => {
  const n = (max_runs: number, ready = true) => ({ capacity: { max_runs } as never, ready });
  it('is the smaller of the cluster cap and the ready nodes’ max runs', () => {
    expect(runSlots([n(1), n(2)], (x) => x.ready, 2)).toBe(2);
    expect(runSlots([n(1), n(4, false)], (x) => x.ready, 2)).toBe(1);
    expect(runSlots([n(1), n(2)], (x) => x.ready, undefined)).toBe(3);
    // No node: no slot, whatever the cap says.
    expect(runSlots([], () => true, 2)).toBe(0);
  });
});
