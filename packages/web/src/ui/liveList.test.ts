// Live lists never reorder under the pointer (VM-691): new items above shown rows wait while hovered.
import { describe, expect, it } from 'vitest';
import { admitLive } from './liveList.js';

const id = (s: string) => s;

describe('admitLive', () => {
  it('not hovered: every new item comes in and is reported as admitted', () => {
    expect(admitLive(['n1', 'a', 'b'], id, new Set(['a', 'b']), false)).toEqual({
      shown: ['n1', 'a', 'b'],
      admitted: ['n1'],
      held: 0,
    });
  });

  it('hovered: items above a shown row wait; shown rows stay in their order', () => {
    expect(admitLive(['n1', 'n2', 'a', 'n3', 'b'], id, new Set(['a', 'b']), true)).toEqual({
      shown: ['a', 'b'],
      admitted: [],
      held: 3,
    });
  });

  it('hovered: items below every shown row (Load more) come in at once', () => {
    expect(admitLive(['n1', 'a', 'b', 'c', 'd'], id, new Set(['a', 'b']), true)).toEqual({
      shown: ['a', 'b', 'c', 'd'],
      admitted: ['c', 'd'],
      held: 1,
    });
  });

  it('a removed row goes even while hovered (an answered item must vanish)', () => {
    expect(admitLive(['a', 'c'], id, new Set(['a', 'b', 'c']), true)).toEqual({
      shown: ['a', 'c'],
      admitted: [],
      held: 0,
    });
  });
});
