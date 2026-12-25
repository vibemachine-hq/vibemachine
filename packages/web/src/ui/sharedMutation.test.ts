import { describe, expect, it } from 'vitest';
import { lastRuns } from './sharedMutation.js';

const run = (submittedAt: number, status: 'pending' | 'success' | 'error') => ({ submittedAt, status });

describe('a mutation shown in two layouts (VM-3032)', () => {
  it('the last one sent counts, whichever layout sent it', () => {
    const [old, last] = [run(10, 'success'), run(20, 'error')];
    expect(lastRuns([last, old], 5)).toEqual({ last, answered: old });
    expect(lastRuns([old, run(30, 'pending')], 5)).toEqual({ last: run(30, 'pending'), answered: old });
  });

  it('nothing from before the component appeared', () => {
    expect(lastRuns([run(10, 'success'), run(11, 'pending')], 12)).toEqual({ last: undefined, answered: undefined });
  });
});
