import { describe, expect, it } from 'vitest';
import { unifiedDiff } from './diff.js';

describe('unifiedDiff (task 25)', () => {
  it('is empty for equal texts', () => {
    expect(unifiedDiff('a\nb\n', 'a\nb\n')).toBe('');
  });

  it('shows a changed line with context and correct ranges', () => {
    const before = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10'].join('\n');
    const after = before.replace('5', 'five');
    expect(unifiedDiff(before, after, 'dev')).toBe(
      ['--- a/dev', '+++ b/dev', '@@ -2,7 +2,7 @@', ' 2', ' 3', ' 4', '-5', '+five', ' 6', ' 7', ' 8', ''].join('\n'),
    );
  });

  it('handles insertions, deletions, creation from empty and separate hunks', () => {
    expect(unifiedDiff('', 'a\nb\n')).toBe(
      ['--- a/prompt', '+++ b/prompt', '@@ -0,0 +1,2 @@', '+a', '+b', ''].join('\n'),
    );
    expect(unifiedDiff('a\nb\n', '')).toBe(
      ['--- a/prompt', '+++ b/prompt', '@@ -1,2 +0,0 @@', '-a', '-b', ''].join('\n'),
    );
    const lines = Array.from({ length: 30 }, (_, i) => `l${i}`);
    const changed = [...lines];
    changed[2] = 'X';
    changed.splice(25, 1);
    const diff = unifiedDiff(lines.join('\n'), changed.join('\n'));
    expect(diff.match(/^@@/gm)).toHaveLength(2);
    expect(diff).toContain('-l2\n+X');
    expect(diff).toContain('-l25');
    expect(diff).toContain('@@ -1,6 +1,6 @@');
  });

  it('applying the hunks reproduces the new text', () => {
    const before = 'alpha\nbeta\ngamma\ndelta\nepsilon\n';
    const after = 'alpha\nBETA\ngamma\ndelta\nzeta\nepsilon\n';
    const diff = unifiedDiff(before, after);
    const rebuilt = diff
      .split('\n')
      .slice(2)
      .filter((l) => l !== '' && !l.startsWith('@@') && !l.startsWith('-'))
      .map((l) => l.slice(1));
    expect(`${rebuilt.join('\n')}\n`).toBe(after);
  });
});
