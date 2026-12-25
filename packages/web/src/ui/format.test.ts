import { describe, expect, it, vi } from 'vitest';
import {
  chatDayLabel,
  fullTime,
  messageFullTime,
  messageTime,
  plural,
  readableSummary,
  sameDay,
  shortDay,
  shortId,
  splitIds,
} from './format.js';

it('shortDay names the year only when it is another one (VM-2692)', () => {
  const now = new Date(2026, 11, 24, 12).getTime();
  expect(shortDay(new Date(2026, 11, 2, 9).toISOString(), now)).toBe('2 Dec');
  expect(shortDay(new Date(2025, 11, 2, 9).toISOString(), now)).toBe('2 Dec 2025');
});

describe('readableSummary (task 342)', () => {
  it('turns ISO timestamps into a local day and clock time', () => {
    const out = readableSummary('budget hold until 2026-11-26T20:03:11.100Z');
    expect(out).not.toContain('2026-11-26T');
    expect(out).toMatch(/^budget hold until \w{3} \d{1,2} \w{3} \d{2}:\d{2}/);
  });

  it('humanises a trailing list of changed fields', () => {
    expect(readableSummary('SHO-2 updated (milestone_id)')).toBe('SHO-2 updated (milestone)');
    expect(readableSummary('repo app updated (merge_to, project_ids, title)')).toBe(
      'repo app updated (merge to, projects, title)',
    );
  });

  it('leaves other text alone', () => {
    expect(readableSummary('SHO-2 created (Add a greeting)')).toBe('SHO-2 created (Add a greeting)');
    expect(readableSummary('run 01J started')).toBe('run 01J started');
  });
});

describe('fullTime and plural (task 347)', () => {
  it('formats a readable local date-time, never the raw ISO string', () => {
    const out = fullTime('2026-11-26T21:04:00.000Z');
    expect(out).toMatch(/2026/);
    expect(out).not.toContain('T21');
    expect(fullTime(null)).toBe('');
  });
  it('picks singular or plural', () => {
    expect(plural(1, 'tool')).toBe('1 tool');
    expect(plural(0, 'tool')).toBe('0 tools');
    expect(plural(2, 'entry', 'entries')).toBe('2 entries');
  });
});

describe('chat message times and day separators (task VM-72)', () => {
  // Local wall-clock instants, so the tests hold in any time zone.
  const at = (y: number, mo: number, d: number, h = 12, mi = 0, s = 0) =>
    new Date(y, mo - 1, d, h, mi, s).toISOString();

  it('message time is HH:mm:ss in 24 h; the tooltip has the full date and time', () => {
    expect(messageTime(at(2026, 11, 29, 22, 43, 16))).toBe('22:43:16');
    expect(messageTime(at(2026, 11, 30, 0, 0, 5))).toBe('00:00:05');
    expect(messageTime(at(2026, 11, 30, 9, 4, 0))).toBe('09:04:00');
    expect(messageFullTime(at(2026, 11, 29, 22, 43, 16))).toBe('Sun, 29 November 2026, 22:43:16');
  });

  it('day labels around midnight: Today, Yesterday, then the date', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date(2026, 10, 30, 0, 0, 10)); // ten seconds after midnight
      expect(chatDayLabel(at(2026, 11, 30, 0, 0, 1))).toBe('Today');
      expect(chatDayLabel(at(2026, 11, 29, 23, 59, 59))).toBe('Yesterday');
      expect(chatDayLabel(at(2026, 11, 29, 0, 0, 0))).toBe('Yesterday');
      expect(chatDayLabel(at(2026, 11, 28, 23, 59, 59))).toBe('28 November');
      expect(chatDayLabel(at(2026, 3, 22))).toBe('22 March');
      vi.setSystemTime(new Date(2026, 10, 30, 23, 59, 59)); // a second before midnight
      expect(chatDayLabel(at(2026, 11, 30, 0, 0, 0))).toBe('Today');
      expect(chatDayLabel(at(2026, 11, 29, 0, 0, 0))).toBe('Yesterday');
    } finally {
      vi.useRealTimers();
    }
  });

  it('across a new year: yesterday is last year, older dates carry their year', () => {
    const now = new Date(2027, 0, 1, 0, 30).getTime();
    expect(chatDayLabel(at(2027, 1, 1, 0, 1), now)).toBe('Today');
    expect(chatDayLabel(at(2026, 12, 31, 23, 59, 59), now)).toBe('Yesterday');
    expect(chatDayLabel(at(2026, 12, 25), now)).toBe('25 December 2026');
    expect(chatDayLabel(at(2025, 12, 25), new Date(2026, 5, 1).getTime())).toBe('25 December 2025');
    // A day-of-month that is "yesterday" in a different month (1 March after 28 February).
    expect(chatDayLabel(at(2027, 2, 28), new Date(2027, 2, 1, 8).getTime())).toBe('Yesterday');
  });

  it('sameDay compares local calendar days', () => {
    expect(sameDay(at(2026, 11, 29, 0, 0, 0), at(2026, 11, 29, 23, 59, 59))).toBe(true);
    expect(sameDay(at(2026, 11, 29, 23, 59, 59), at(2026, 11, 30, 0, 0, 0))).toBe(false);
  });
});

describe('ids and raw API failures in activity summaries (VM-1243)', () => {
  const id = '01M99NC3DDKRNXR716W4TCQVAC';
  it('reads a raw API failure as its message with the HTTP status', () => {
    expect(
      readableSummary(
        `owner via controller proposal ${id}: failed: PATCH /projects/shop/config → 400 validation_failed: invalid project config`,
      ),
    ).toBe(`owner via controller proposal ${id}: failed: HTTP 400: invalid project config`);
  });

  it('turns kind:<id> into words before the id', () => {
    expect(readableSummary(`secret INTEGRATION_PLANE_TRACKER_TOKEN created for integration:${id}`)).toBe(
      `secret INTEGRATION_PLANE_TRACKER_TOKEN created for integration ${id}`,
    );
    // Not an id: left alone.
    expect(readableSummary('policy merge:auto set')).toBe('policy merge:auto set');
  });

  it('splits text around ULIDs; the short id is the last 8 characters in lower case', () => {
    expect(splitIds(`chat request ${id} cancelled: dismissed`)).toEqual([
      'chat request ',
      { id },
      ' cancelled: dismissed',
    ]);
    expect(splitIds('no ids here')).toEqual(['no ids here']);
    expect(splitIds(id)).toEqual([{ id }]);
    expect(splitIds('SHO-12 done')).toEqual(['SHO-12 done']);
    expect(shortId(id)).toBe('w4tcqvac');
  });
});
