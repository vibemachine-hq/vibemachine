import { describe, expect, it } from 'vitest';
import { draftsOf, withoutSaved } from './node-drafts.js';

describe('unsaved edits of a node card (VM-2594)', () => {
  it('a save settles what it sent; edits typed since stay, also on the same setting', () => {
    const now = { 'reserve.memory_mb': '2000', 'reserve.cpus': '2', 'runs.swap_mb': null };
    const sent = draftsOf(
      { 'reserve.memory_mb': '2000', 'reserve.cpus': '1', 'runs.swap_mb': null },
      Object.keys({ 'reserve.memory_mb': 2000, 'reserve.cpus': 1 }),
    );
    expect(withoutSaved(now, sent)).toEqual({ 'reserve.cpus': '2', 'runs.swap_mb': null });
    expect(withoutSaved(now, now)).toEqual({});
    expect(withoutSaved({ 'runs.swap_mb': null }, {})).toEqual({ 'runs.swap_mb': null });
  });
});
