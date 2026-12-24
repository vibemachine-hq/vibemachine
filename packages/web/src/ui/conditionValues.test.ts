// Condition values as text and back (VM-2616): what the field shows reads back as the stored value.
import { describe, expect, it } from 'vitest';
import { conditionValuesText, parseConditionValues } from './conditionValues.js';

describe('condition values (VM-2616)', () => {
  it.each([
    'dev',
    'done, but slow',
    '42',
    '-1.5',
    '2.10',
    '1e+21',
    'true',
    'null',
    '',
    ' padded ',
    ',',
    '"quoted"',
    'say "hi", twice',
    '"a", "b"',
    '"',
    'C:\\dir\\new',
    '"C:\\dir"',
    'two\nlines',
    'tab\there',
    42,
    -1.5,
    1e21,
    true,
    false,
    null,
  ])('%j reads back as it was, alone and in a list', (v) => {
    expect(parseConditionValues(conditionValuesText(v))).toEqual([v]);
    expect(parseConditionValues(conditionValuesText(['x', v, 7]))).toEqual(['x', v, 7]);
    expect(conditionValuesText([v, v])).not.toContain('\n');
  });

  it('quotes only what needs it', () => {
    expect(conditionValuesText(['succeeded', 3, 'say "hi"', '2.10'])).toBe('succeeded, 3, say "hi", 2.10');
    expect(conditionValuesText(['42', 'a, b', ''])).toBe('"42", "a, b", ""');
  });

  it('a missing value is null, also at the start and the end of a list', () => {
    for (const t of ['', ' ', 'a,', ',a', ',', 'a,,b', '"a", ']) expect(parseConditionValues(t)).toBeNull();
    // Typed by hand, not JSON: the text between the quotes.
    expect(parseConditionValues('"C:\\dir", "b')).toEqual(['C:\\dir', '"b']);
  });
});
