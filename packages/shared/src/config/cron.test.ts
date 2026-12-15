import { describe, expect, it } from 'vitest';
import { cronProblem, nextCronTime, nextCronTimes, parseCron } from './cron.js';

const at = (iso: string) => Date.parse(iso);
const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

describe('cron (task 104)', () => {
  it('parses fields, lists, ranges, steps, names and shortcuts', () => {
    const c = parseCron('*/15 9-17/4 1,15 jan-mar mon-fri');
    expect([...c.minutes]).toEqual([0, 15, 30, 45]);
    expect([...c.hours]).toEqual([9, 13, 17]);
    expect([...c.days]).toEqual([1, 15]);
    expect([...c.months]).toEqual([1, 2, 3]);
    expect([...c.weekdays]).toEqual([1, 2, 3, 4, 5]);
    expect([...parseCron('0 0 * * 7').weekdays]).toEqual([0]);
    expect([...parseCron('5/20 * * * *').minutes]).toEqual([5, 25, 45]);
    expect(parseCron('@daily')).toEqual(parseCron('0 0 * * *'));
    expect(cronProblem('0 3 * * *')).toBeNull();
    expect(cronProblem('0 3 * *')).toMatch(/5 fields/);
    expect(cronProblem('60 * * * *')).toMatch(/minute: 60 is outside 0-59/);
    expect(cronProblem('0 * * * mo')).toMatch(/weekday: "mo"/);
    expect(cronProblem('0 5-1 * * *')).toMatch(/backwards/);
    expect(cronProblem('*/0 * * * *')).toMatch(/step/);
  });

  it('finds the next fire time in UTC and in a timezone', () => {
    expect(iso(nextCronTime('0 3 * * *', at('2026-11-27T02:59:30Z')))).toBe('2026-11-27T03:00:00.000Z');
    // Strictly after: at the fire minute itself the next one is a day later.
    expect(iso(nextCronTime('0 3 * * *', at('2026-11-27T03:00:00Z')))).toBe('2026-11-28T03:00:00.000Z');
    expect(iso(nextCronTime('30 9 * * mon', at('2026-11-27T12:00:00Z')))).toBe('2026-11-30T09:30:00.000Z');
    expect(iso(nextCronTime('@monthly', at('2026-11-27T12:00:00Z')))).toBe('2026-12-01T00:00:00.000Z');
    // Europe/Lisbon is UTC+0 in winter, UTC+1 in summer.
    expect(iso(nextCronTime('0 3 * * *', at('2026-07-01T00:00:00Z'), 'Europe/Lisbon'))).toBe(
      '2026-07-01T02:00:00.000Z',
    );
    expect(iso(nextCronTime('0 9 * * *', at('2026-11-27T12:00:00Z'), 'Asia/Tokyo'))).toBe('2026-11-28T00:00:00.000Z');
    // Day-of-month OR weekday when both are restricted (classic cron).
    expect(iso(nextCronTime('0 0 13 * fri', at('2026-11-27T12:00:00Z')))).toBe('2026-12-04T00:00:00.000Z');
    // Never: 30 February.
    expect(nextCronTime('0 0 30 2 *', at('2026-11-27T12:00:00Z'))).toBeNull();
  });

  it('skips the missing hour of a DST change and lists the next times', () => {
    // Lisbon springs forward on 2027-03-28 at 01:00 → 02:00: 01:30 does not exist that day.
    expect(iso(nextCronTime('30 1 * * *', at('2027-03-27T12:00:00Z'), 'Europe/Lisbon'))).toBe(
      '2027-03-29T00:30:00.000Z',
    );
    expect(nextCronTimes('0 */12 * * *', at('2026-11-27T13:00:00Z')).map(iso)).toEqual([
      '2026-11-28T00:00:00.000Z',
      '2026-11-28T12:00:00.000Z',
      '2026-11-29T00:00:00.000Z',
    ]);
  });
});

describe('cron across DST (VM-2039, found by bug hunt VM-1993)', () => {
  it('a repeated hour fires once: 30 2 * * * in Europe/Berlin on 2026-10-25 (02:00-02:59 happens twice)', () => {
    // 02:30 CEST = 00:30Z; the clocks go back at 03:00 CEST (01:00Z) to 02:00 CET; 02:30 CET = 01:30Z the same day.
    expect(nextCronTimes('30 2 * * *', at('2026-10-24T12:00:00Z'), 'Europe/Berlin').map(iso)).toEqual([
      '2026-10-25T00:30:00.000Z',
      '2026-10-26T01:30:00.000Z',
      '2026-10-27T01:30:00.000Z',
    ]);
  });

  it('every 15 min skips the second pass of the repeated hour', () => {
    const fires = nextCronTimes('*/15 * * * *', at('2026-10-25T00:40:00Z'), 'Europe/Berlin', 3).map(iso);
    // 02:45 CEST, then 03:00 CET (02:00Z): the repeated 02:00-02:45 CET are skipped.
    expect(fires).toEqual(['2026-10-25T00:45:00.000Z', '2026-10-25T02:00:00.000Z', '2026-10-25T02:15:00.000Z']);
  });

  it('a gap skips the missing minutes: 30 2 * * * in Europe/Berlin on 2027-03-28 has no 02:30', () => {
    expect(iso(nextCronTime('30 2 * * *', at('2027-03-27T12:00:00Z'), 'Europe/Berlin'))).toBe(
      '2027-03-29T00:30:00.000Z',
    );
  });

  it('the Monday after a spring-forward Sunday keeps its midnight fire: 0 0 * * 1 in Europe/Berlin', () => {
    // 2027-03-28 is a Sunday with 23 h. Monday 2027-03-29 00:00 CEST = 2027-03-28T22:00Z.
    expect(iso(nextCronTime('0 0 * * 1', at('2027-03-27T12:00:00Z'), 'Europe/Berlin'))).toBe(
      '2027-03-28T22:00:00.000Z',
    );
  });

  it('same in America/New_York: 0 0 * * 1-5 fires on Monday 2027-03-15 (DST starts Sunday 2027-03-14)', () => {
    expect(iso(nextCronTime('0 0 * * 1-5', at('2027-03-13T17:00:00Z'), 'America/New_York'))).toBe(
      '2027-03-15T04:00:00.000Z',
    );
  });

  it('a zone whose midnight is missing on its spring-forward day skips only that day', () => {
    // America/Santiago moves 00:00 → 01:00 on 2026-09-06: that day has no 00:00 (a gap skips missing minutes); every
    // other day fires once at its midnight.
    const fires = nextCronTimes('0 0 * * *', at('2026-09-01T12:00:00Z'), 'America/Santiago', 10);
    expect(fires).toHaveLength(10);
    const gaps = fires.slice(1).map((f, i) => Math.round((f - fires[i]!) / 3_600_000));
    expect(gaps.filter((g) => g < 23 || g > 25)).toEqual([47]);
    expect(fires.map(iso)).toContain('2026-09-07T03:00:00.000Z');
  });
});
