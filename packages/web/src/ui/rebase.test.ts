import { describe, expect, it } from 'vitest';
import { rebase } from './rebase.js';

describe('rebase (VM-2589)', () => {
  it('keeps the edited fields and follows the new version in the others', () => {
    const prev = { a: 1, b: 1, c: 1 };
    expect(rebase({ a: 2, b: 1, c: 1 }, prev, { a: 1, b: 5, c: 1, d: 9 })).toEqual({
      next: { a: 2, b: 5, c: 1, d: 9 },
      clashes: [],
    });
    expect(rebase(prev, prev, { a: 7 })).toEqual({ next: { a: 7 }, clashes: [] });
  });

  it('keeps added and removed fields', () => {
    expect(rebase({ b: 1, x: 3 }, { a: 1, b: 1 }, { a: 1, b: 2 })).toEqual({ next: { b: 2, x: 3 }, clashes: [] });
  });

  it('names the edited fields the new version changed too, unless both say the same', () => {
    const got = rebase(
      { a: 'mine', b: 'same' },
      { a: 'old', b: 'old', c: 'old' },
      { a: 'theirs', b: 'same', c: 'new' },
    );
    expect(got).toEqual({ next: { a: 'mine', b: 'same' }, clashes: ['a', 'c'] });
  });
});
