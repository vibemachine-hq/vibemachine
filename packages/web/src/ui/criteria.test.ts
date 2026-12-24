// Acceptance criteria with several lines survive an edit of the text field (task VM-2687).
import { describe, expect, it } from 'vitest';
import { criteriaText, parseCriteria } from './criteria.js';

describe('acceptance criteria as text (VM-2687)', () => {
  it('changing one criterion leaves one with several lines whole', () => {
    const text = criteriaText(['One\nsub line', 'Two']);
    expect(text).toBe('One\n  sub line\nTwo');
    expect(parseCriteria(`${text}!`)).toEqual(['One\nsub line', 'Two!']);
  });

  it.each([
    [['a', 'b']],
    [['Points:\n- x\n  - deeper\n\t- tab\n- y', 'b']],
    [['a\n\nafter a blank line', 'b\n\n\nc']],
    [[]],
  ])('comes back as it was: %j', (criteria) => {
    expect(parseCriteria(criteriaText(criteria))).toEqual(criteria);
  });

  it('plain lines are criteria: blank lines, a stray space and a list pasted with an indent change nothing', () => {
    expect(parseCriteria('one\n\n two \r\nthree\n')).toEqual(['one', 'two', 'three']);
    expect(parseCriteria('  - a\n  - b\n    more of b')).toEqual(['- a', '- b\nmore of b']);
    expect(parseCriteria(' \n')).toEqual([]);
  });
});
