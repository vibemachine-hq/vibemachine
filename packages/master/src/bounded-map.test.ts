import { describe, expect, it } from 'vitest';
import { boundedSet } from './bounded-map.js';

describe('boundedSet (VM-688)', () => {
  it('keeps the most recently set entries only', () => {
    const m = new Map<string, number>();
    for (const k of ['a', 'b', 'c']) boundedSet(m, k, 1, 3);
    // Setting `a` again makes it the newest: `b` is the oldest now.
    boundedSet(m, 'a', 2, 3);
    boundedSet(m, 'd', 1, 3);
    expect([...m.keys()]).toEqual(['c', 'a', 'd']);
    expect(m.get('a')).toBe(2);
  });
});
