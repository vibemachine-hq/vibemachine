import { describe, expect, it } from 'vitest';
import { csvName, toCsv } from './csv.js';

describe('toCsv (VM-1012)', () => {
  it('quotes where needed, leaves blanks for null and guards formulas', () => {
    expect(
      toCsv([
        ['name', 'cost', 'note'],
        ['a, b', 1.5, null],
        ['say "hi"', 0, 'two\nlines'],
        ['=SUM(A1)', -3, '@x'],
        [true, Number.NaN, undefined],
      ]),
    ).toBe('name,cost,note\r\n"a, b",1.5,\r\n"say ""hi""",0,"two\nlines"\r\n\'=SUM(A1),-3,\'@x\r\ntrue,,\r\n');
  });

  it('names files safely', () => {
    expect(csvName('usage', 'Breakdown', 'by project', '2026-12-01-2026-12-07')).toBe(
      'usage-breakdown-by-project-2026-12-01-2026-12-07.csv',
    );
    expect(csvName('', '')).toBe('export.csv');
  });
});
