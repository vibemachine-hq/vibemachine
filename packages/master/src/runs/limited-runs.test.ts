// Limited runs (VM-1811): a wait split over the UTC days it covers, clipped to the period; a short period's rates.
import { describe, expect, it } from 'vitest';
import { limitedRuns } from './limited-runs.js';

describe('limitedRuns (VM-1811)', () => {
  it('splits a wait over the days it covers and clips it to the period', () => {
    const l = limitedRuns(
      { since: '2026-12-01T00:00:00.000Z', until: '2026-12-03T00:00:00.000Z' },
      {
        runs: [],
        waits: [
          // 23:00 → 01:30 the next day.
          {
            account_id: 'a',
            idle_at: '2026-12-01T23:00:00.000Z',
            resumed_at: '2026-12-02T01:30:00.000Z',
            ended_at: null,
          },
          // Ends after the period: counted up to its end.
          {
            account_id: 'a',
            idle_at: '2026-12-02T23:00:00.000Z',
            resumed_at: null,
            ended_at: '2026-12-03T05:00:00.000Z',
          },
          // Resumed before the period started: not counted.
          {
            account_id: 'a',
            idle_at: '2026-11-30T20:00:00.000Z',
            resumed_at: '2026-11-30T21:00:00.000Z',
            ended_at: null,
          },
        ],
      },
      Date.parse('2026-12-05T00:00:00.000Z'),
      false,
    );
    expect(l.waits).toBe(2);
    expect(l.waited_minutes).toBe(210);
    expect(l.by_day).toEqual([
      { day: '2026-12-01', ended: 0, limited: 0, waited_minutes: 60 },
      { day: '2026-12-02', ended: 0, limited: 0, waited_minutes: 150 },
    ]);
    expect(l.waited_minutes_per_day).toBe(105);
    expect(l).not.toHaveProperty('by_account');
  });

  it('a wait still going on counts up to now; rates per day and week of a 24 h period', () => {
    const l = limitedRuns(
      { since: '2026-12-01T12:00:00.000Z', until: '2026-12-02T12:00:00.000Z' },
      {
        runs: [
          { account_id: null, status: 'limited', ended_at: '2026-12-01T13:00:00.000Z' },
          { account_id: null, status: 'failed', ended_at: '2026-12-01T14:00:00.000Z' },
        ],
        waits: [{ account_id: null, idle_at: '2026-12-02T09:00:00.000Z', resumed_at: null, ended_at: null }],
      },
      Date.parse('2026-12-02T10:00:00.000Z'),
    );
    expect(l).toMatchObject({ ended: 2, limited: 1, rate: 0.5, per_day: 1, per_week: 7, waited_minutes: 60 });
    expect(l.by_day.map((d) => d.day)).toEqual(['2026-12-01', '2026-12-02']);
    expect(l.by_account).toEqual([{ account_id: null, ended: 2, limited: 1, waited_minutes: 60 }]);
  });
});
