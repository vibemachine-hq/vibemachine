// An editor refreshed by live events still saves against the version its text is based on (VM-2550).
import { expect, it } from 'vitest';
import { ApiError } from './api.js';
import { nextBase, REOPEN_WAY, saveErrorText } from './baseVersion.js';

it('follows the loaded version without edits and keeps its base with edits', () => {
  expect(nextBase(3, 4, false)).toBe(4);
  expect(nextBase(3, 4, true)).toBe(3);
  // Nothing saved before: the first version that appears is the base.
  expect(nextBase(undefined, 1, true)).toBe(1);
  expect(nextBase(undefined, undefined, true)).toBeUndefined();
  // Deleted elsewhere: a clean editor has no base any more.
  expect(nextBase(3, undefined, false)).toBeUndefined();
});

it('a conflict says how to go on, any other failure keeps its own words', () => {
  const stale = new ApiError(409, 'version_conflict', 'stale version', { current: { version: 4 } });
  expect(saveErrorText(stale)).toBe(
    'Not saved: changed elsewhere to v4 while you edited. Discard shows that version, Save again replaces it.',
  );
  expect(saveErrorText(stale, REOPEN_WAY)).toBe(
    'Not saved: changed elsewhere to v4 while you edited. Cancel and open Edit again to see that version, Save again replaces it.',
  );
  expect(saveErrorText(new Error('boom'))).toMatch(/boom/i);
});
