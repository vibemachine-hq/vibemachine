// Takeover (task 81): which runs offer Take over and which are taken over.
import { describe, expect, it } from 'vitest';
import { canTakeover, isTakenOver } from './RunTakeover.js';

describe('takeover (task 81)', () => {
  it('offers Take over on running work runs with a provider session only', () => {
    const run = { mode: 'dev', status: 'running', takeover: false, session_ref: 'S1' } as const;
    expect(canTakeover(run)).toBe(true);
    expect(canTakeover({ ...run, session_ref: null })).toBe(false);
    expect(canTakeover({ ...run, status: 'queued' })).toBe(false);
    expect(canTakeover({ ...run, mode: 'chat' })).toBe(false);
    expect(canTakeover({ ...run, takeover: true })).toBe(false);
  });

  it('a taken-over run takes messages until it ends', () => {
    expect(isTakenOver({ status: 'idle', takeover: true })).toBe(true);
    expect(isTakenOver({ status: 'running', takeover: true })).toBe(true);
    expect(isTakenOver({ status: 'stopped', takeover: true })).toBe(false);
    expect(isTakenOver({ status: 'running', takeover: false })).toBe(false);
  });
});
