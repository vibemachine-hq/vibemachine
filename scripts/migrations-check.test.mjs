import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { journalProblems, MIGRATIONS, restamp, staleAgainstTarget } from './migrations-check.mjs';

/** A journal of `[tag, when]` pairs in journal order. */
const journal = (...entries) => ({ entries: entries.map(([tag, when], idx) => ({ idx, when, tag })) });

describe('migrations-check (VM-455)', () => {
  it('accepts the committed journal', () => {
    const real = JSON.parse(readFileSync(new URL(`../${MIGRATIONS}/meta/_journal.json`, import.meta.url), 'utf8'));
    const files = readdirSync(new URL(`../${MIGRATIONS}`, import.meta.url)).filter((f) => f.endsWith('.sql'));
    expect(journalProblems(real, files)).toEqual([]);
  });

  it('rejects an out-of-order journal', () => {
    const j = journal(['0000_a', 100], ['0001_b', 300], ['0002_c', 200]);
    expect(journalProblems(j, null)).toEqual([
      expect.stringContaining('0002_c (when 200) is not stamped after 0001_b'),
    ]);
    expect(journalProblems(journal(['0000_a', 100], ['0001_b', 100]), null)).toHaveLength(1);
  });

  it('rejects numbering gaps, duplicates and missing or stray files', () => {
    const j = journal(['0000_a', 1], ['0002_b', 2], ['0000_a', 3]);
    const problems = journalProblems(j, ['0000_a.sql', '0002_b.sql', '0005_stray.sql']);
    expect(problems).toEqual(
      expect.arrayContaining([
        expect.stringContaining('tag 0002_b, expected the prefix 0001_'),
        'tag 0000_a is listed twice',
        '0005_stray.sql is not in the journal',
      ]),
    );
    expect(journalProblems(journal(['0000_a', 1]), [])).toEqual(['0000_a.sql is missing']);
  });

  it("flags a branch's new migration stamped before the merge target's newest", () => {
    const target = journal(['0000_a', 100], ['0001_x', 500]);
    const head = journal(['0000_a', 100], ['0001_b', 300]);
    expect(staleAgainstTarget(head, target)).toEqual([expect.stringContaining('0001_b (when 300)')]);
    expect(staleAgainstTarget(journal(['0000_a', 100], ['0001_b', 600]), target)).toEqual([]);
  });

  it('--fix re-stamps entries after their predecessor', () => {
    const j = journal(['0000_a', 100], ['0001_x', 500], ['0002_b', 300], ['0003_c', 400]);
    expect(restamp(j)).toEqual(['0002_b', '0003_c']);
    expect(j.entries.map((e) => e.when)).toEqual([100, 500, 501, 502]);
    expect(journalProblems(j, null)).toEqual([]);
  });
});
