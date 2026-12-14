import { describe, expect, it } from 'vitest';
import { validateConfigOverrides } from './merge.js';
import {
  addActiveMinutes,
  inWorkWindows,
  isQuietTime,
  isValidTimeZone,
  localMinuteOfDay,
  minuteInRange,
  ownerTimeZone,
  parseTimeRange,
  parseWorkWindow,
} from './schedule.js';

const at = (iso: string) => Date.parse(iso);
const iso = (ms: number) => new Date(ms).toISOString();

describe('owner time (task 176, SPEC §17.24)', () => {
  it('validates timezones and falls back to UTC (VM-1736)', () => {
    expect(isValidTimeZone('Europe/Lisbon')).toBe(true);
    expect(isValidTimeZone('UTC')).toBe(true);
    expect(isValidTimeZone('Mars/Olympus')).toBe(false);
    expect(ownerTimeZone('Asia/Tokyo')).toBe('Asia/Tokyo');
    expect(ownerTimeZone(null)).toBe('UTC');
    expect(ownerTimeZone('Mars/Olympus')).toBe('UTC');
    expect(validateConfigOverrides({ schedule: { timezone: 'Europe/Kyiv' } }).ok).toBe(true);
    const bad = validateConfigOverrides({ schedule: { timezone: 'Nowhere/Land' } });
    expect(bad.ok).toBe(false);
    expect(bad.ok ? [] : bad.errors.map((e) => e.path)).toEqual(['schedule.timezone']);
  });

  it('reads the local minute of the day in a timezone', () => {
    const t = at('2026-11-25T22:30:00Z');
    expect(localMinuteOfDay(t, 'UTC')).toBe(22 * 60 + 30);
    expect(localMinuteOfDay(t, 'Asia/Tokyo')).toBe(7 * 60 + 30); // UTC+9, next day
    expect(localMinuteOfDay(t, 'America/New_York')).toBe(17 * 60 + 30); // UTC-5 in November
    expect(localMinuteOfDay(at('2026-07-01T00:00:00Z'), 'Europe/Lisbon')).toBe(60); // WEST, UTC+1
  });

  it('parses ranges, including ranges past midnight', () => {
    expect(parseTimeRange('23:00-08:00')).toEqual({ start: 1380, end: 480 });
    expect(() => parseTimeRange('24:00-08:00')).toThrow();
    const night = parseTimeRange('23:00-08:00');
    expect(minuteInRange(23 * 60, night)).toBe(true);
    expect(minuteInRange(3 * 60, night)).toBe(true);
    expect(minuteInRange(8 * 60, night)).toBe(false);
    expect(minuteInRange(12 * 60, night)).toBe(false);
    expect(minuteInRange(600, parseTimeRange('09:00-17:00'))).toBe(true);
    expect(minuteInRange(600, parseTimeRange('09:00-09:00'))).toBe(false);
  });

  it('the timezone shifts quiet hours and work windows', () => {
    const t = at('2026-11-25T23:30:00Z');
    expect(isQuietTime(t, '23:00-08:00', 'UTC')).toBe(true);
    expect(isQuietTime(t, '23:00-08:00', 'America/New_York')).toBe(false); // 18:30 there
    expect(isQuietTime(t, '23:00-08:00', 'Asia/Tokyo')).toBe(false); // 08:30 there
    expect(isQuietTime(t, null, 'UTC')).toBe(false);
    expect(inWorkWindows(t, [], 'UTC')).toBe(true);
    expect(inWorkWindows(t, ['09:00-18:00'], 'UTC')).toBe(false);
    expect(inWorkWindows(t, ['09:00-18:00'], 'Asia/Tokyo')).toBe(false);
    expect(inWorkWindows(t, ['08:00-18:00'], 'Asia/Tokyo')).toBe(true);
  });

  it('counts down without quiet hours', () => {
    const start = at('2026-11-25T12:00:30Z');
    expect(iso(addActiveMinutes(start, 90, null, 'UTC'))).toBe('2026-11-25T13:30:30.000Z');
    expect(iso(addActiveMinutes(start, 90, '00:00-00:00', 'UTC'))).toBe('2026-11-25T13:30:30.000Z');
  });

  it('pauses the countdown during quiet hours in the owner timezone', () => {
    // 22:00 UTC + 2 h with quiet 23:00-08:00 UTC: 1 h before quiet, 1 h after → 09:00 next day.
    expect(iso(addActiveMinutes(at('2026-11-25T22:00:00Z'), 120, '23:00-08:00', 'UTC'))).toBe(
      '2026-11-26T09:00:00.000Z',
    );
    // Created inside the quiet hours: the countdown starts at 08:00.
    expect(iso(addActiveMinutes(at('2026-11-26T02:00:00Z'), 30, '23:00-08:00', 'UTC'))).toBe(
      '2026-11-26T08:30:00.000Z',
    );
    // Same instant, Tokyo (UTC+9): 22:00 UTC = 07:00 local, quiet until 08:00 local (23:00 UTC) → ends 01:00 UTC.
    expect(iso(addActiveMinutes(at('2026-11-25T22:00:00Z'), 120, '23:00-08:00', 'Asia/Tokyo'))).toBe(
      '2026-11-26T01:00:00.000Z',
    );
    // 48 active hours with 15 active hours a day: 11 h on day 1, 15 + 15 on days 2–3, 7 h on day 4.
    expect(iso(addActiveMinutes(at('2026-11-25T12:00:00Z'), 2 * 24 * 60, '23:00-08:00', 'UTC'))).toBe(
      '2026-11-28T15:00:00.000Z',
    );
    // Ends exactly where the quiet hours begin.
    expect(iso(addActiveMinutes(at('2026-11-25T22:00:00Z'), 60, '23:00-08:00', 'UTC'))).toBe(
      '2026-11-25T23:00:00.000Z',
    );
  });
});

describe('work windows with days (task VM-3)', () => {
  // 2026-11-30 is a Monday; 2026-12-05 a Saturday.
  const utc = (d: number, h: number, m = 0) => Date.UTC(2026, 10, d, h, m);
  it('parses days, lists and ranges; refuses unknown days and bad times', () => {
    expect([...parseWorkWindow('Mon-Fri 09:00-18:00').days!]).toEqual([1, 2, 3, 4, 5]);
    expect([...parseWorkWindow('Sat,Sun 10:00-12:00').days!]).toEqual([6, 0]);
    expect([...parseWorkWindow('Fri-Mon 10:00-12:00').days!]).toEqual([5, 6, 0, 1]);
    expect(parseWorkWindow('22:00-06:00').days).toBeNull();
    expect(() => parseWorkWindow('Funday 09:00-10:00')).toThrow(/unknown day/);
    expect(() => parseWorkWindow('Mon 9-17')).toThrow(/invalid work window/);
  });

  it('days count in the owner time zone; a range past midnight belongs to its start day', () => {
    expect(inWorkWindows(utc(30, 10), ['Mon-Fri 09:00-18:00'], 'UTC')).toBe(true);
    expect(inWorkWindows(Date.UTC(2026, 11, 5, 10), ['Mon-Fri 09:00-18:00'], 'UTC')).toBe(false);
    // Sunday 23:30 UTC is Monday 08:30 in Tokyo: outside, Monday 09:30 there is inside.
    expect(inWorkWindows(utc(29, 23, 30), ['Mon 09:00-18:00'], 'Asia/Tokyo')).toBe(false);
    expect(inWorkWindows(utc(30, 0, 30), ['Mon 09:00-18:00'], 'Asia/Tokyo')).toBe(true);
    // Fri 22:00-06:00 covers Saturday 05:00, not Monday 05:00.
    expect(inWorkWindows(Date.UTC(2026, 11, 5, 5), ['Fri 22:00-06:00'], 'UTC')).toBe(true);
    expect(inWorkWindows(utc(30, 5), ['Fri 22:00-06:00'], 'UTC')).toBe(false);
  });
});
