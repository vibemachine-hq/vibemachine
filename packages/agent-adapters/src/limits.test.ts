// Reset times a few minutes in the past (VM-2033, found by bug hunt VM-1993): provider texts give the reset to the
// minute, so a limit hit again right after it means "about now", never the same time tomorrow (SPEC §6.4).
import { describe, expect, it } from 'vitest';
import { limitFromText, RESET_BACKOFF_MS, resetFromText } from './limits.js';

const TEXT =
  'You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit ' +
  'https://chatgpt.com/settings/usage to purchase more credits or try again at 9:19 PM.';
const at = (iso: string) => new Date(iso);

describe('resetFromText: a reset that just passed (VM-2033)', () => {
  it('37 s after the shown reset: now plus a short backoff, not tomorrow', () => {
    const now = at('2026-12-14T21:19:37.000Z');
    const hit = limitFromText(TEXT, now);
    expect(hit?.reason).toBe('usage');
    expect(Date.parse(hit!.resetAt!) - now.getTime()).toBe(RESET_BACKOFF_MS);
  });

  it('exactly at the shown minute and up to 10 min after it: the backoff', () => {
    for (const iso of ['2026-12-14T21:19:00.000Z', '2026-12-14T21:29:00.000Z']) {
      expect(resetFromText(TEXT, at(iso))).toBe(new Date(Date.parse(iso) + RESET_BACKOFF_MS).toISOString());
    }
  });

  it('longer ago it is the next day; ahead it is today', () => {
    expect(resetFromText(TEXT, at('2026-12-14T21:30:00.000Z'))).toBe('2026-12-15T21:19:00.000Z');
    expect(resetFromText(TEXT, at('2026-12-14T21:18:00.000Z'))).toBe('2026-12-14T21:19:00.000Z');
  });

  it('a calendar date that just passed is the backoff too, not next year', () => {
    const now = at('2026-12-06T09:00:30.000Z');
    expect(resetFromText('try again at Dec 6th, 9:00 AM', now)).toBe(
      new Date(now.getTime() + RESET_BACKOFF_MS).toISOString(),
    );
  });
});
