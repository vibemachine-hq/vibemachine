import { describe, expect, it } from 'vitest';
import { latestError } from './latestError.js';

describe('the error of the action started last (VM-2697)', () => {
  const refused = new Error('No node is ready for this run.');
  const idle = { submittedAt: 0, error: null };
  it('stays until another action starts, whichever comes first in the list', () => {
    expect(latestError(idle, { submittedAt: 5, error: refused })).toBe(refused);
    expect(latestError({ submittedAt: 9, error: null }, { submittedAt: 5, error: refused })).toBeNull();
    expect(latestError({ submittedAt: 5, error: refused }, { submittedAt: 9, error: null })).toBeNull();
    expect(latestError(idle, idle)).toBeNull();
  });
});
