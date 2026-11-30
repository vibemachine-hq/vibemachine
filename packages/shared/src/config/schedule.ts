/**
 * Owner-time helpers (SPEC §17.24): the owner timezone (`schedule.timezone`, null = the master host's zone) drives
 * work windows, quiet hours, digests and inbox auto-resolve clocks. Ranges are `HH:MM-HH:MM` in the owner's local
 * time; a range whose end is before its start wraps past midnight (`23:00-08:00`).
 */

const MINUTE_MS = 60_000;
const DAY_MINUTES = 24 * 60;

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    formatters.set(timeZone, f);
  }
  return f;
}

/** Whether `tz` is an IANA timezone this runtime knows (`Europe/Lisbon`, `UTC`, …). */
export function isValidTimeZone(tz: string): boolean {
  try {
    formatter(tz);
    return true;
  } catch {
    return false;
  }
}

/** The timezone of the master host (container: `TZ`, default UTC). */
export function hostTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}

/** The owner's timezone: the configured one, else the host's. */
export function ownerTimeZone(configured: string | null | undefined): string {
  return configured && isValidTimeZone(configured) ? configured : hostTimeZone();
}

/** Minutes since local midnight (0–1439) of `ts` in `timeZone`. */
export function localMinuteOfDay(ts: number, timeZone: string): number {
  let hour = 0;
  let minute = 0;
  for (const part of formatter(timeZone).formatToParts(new Date(ts))) {
    if (part.type === 'hour') hour = Number(part.value) % 24;
    else if (part.type === 'minute') minute = Number(part.value);
  }
  return hour * 60 + minute;
}

export interface MinuteRange {
  start: number;
  end: number;
}

/** Parses `HH:MM-HH:MM` into minutes of the day; throws on a malformed range. */
export function parseTimeRange(range: string): MinuteRange {
  const m = /^(\d{2}):(\d{2})-(\d{2}):(\d{2})$/.exec(range);
  if (!m) throw new Error(`invalid time range ${range}`);
  const [h1, m1, h2, m2] = m.slice(1).map(Number) as [number, number, number, number];
  if (h1 > 23 || h2 > 23 || m1 > 59 || m2 > 59) throw new Error(`invalid time range ${range}`);
  return { start: h1 * 60 + m1, end: h2 * 60 + m2 };
}

/** Whether a minute of the day lies in the range (start inclusive, end exclusive; wraps past midnight). */
export function minuteInRange(minute: number, range: MinuteRange): boolean {
  if (range.start === range.end) return false;
  return range.start < range.end
    ? minute >= range.start && minute < range.end
    : minute >= range.start || minute < range.end;
}

/** Whether `ts` falls into the quiet hours (`null` = no quiet hours). */
export function isQuietTime(ts: number, quietHours: string | null, timeZone: string): boolean {
  return quietHours !== null && minuteInRange(localMinuteOfDay(ts, timeZone), parseTimeRange(quietHours));
}

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;
const weekdayFormatters = new Map<string, Intl.DateTimeFormat>();

/** Day of the week (0 = Sunday) of `ts` in `timeZone`. */
export function localDayOfWeek(ts: number, timeZone: string): number {
  let f = weekdayFormatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short' });
    weekdayFormatters.set(timeZone, f);
  }
  return DAYS.indexOf(f.format(new Date(ts)) as (typeof DAYS)[number]);
}

/** A work window: optional days (`Mon-Fri`, `Sat,Sun`, `Mon,Wed-Fri`; null = every day) and a time range. */
export interface WorkWindow {
  days: ReadonlySet<number> | null;
  range: MinuteRange;
}

/**
 * Parses `[days ]HH:MM-HH:MM` (task VM-3: node work windows such as `Mon-Fri 09:00-18:00`); throws when malformed.
 * A range past midnight belongs to the day it starts on (`Fri 22:00-06:00` includes Saturday 05:00).
 */
export function parseWorkWindow(window: string): WorkWindow {
  const m = /^(?:([A-Za-z,-]+)\s+)?(\d{2}:\d{2}-\d{2}:\d{2})$/.exec(window.trim());
  if (!m) throw new Error(`invalid work window ${window}`);
  const range = parseTimeRange(m[2]!);
  if (!m[1]) return { days: null, range };
  const day = (name: string) => {
    const i = DAYS.findIndex((d) => d.toLowerCase() === name.toLowerCase());
    if (i < 0) throw new Error(`invalid work window ${window}: unknown day ${name}`);
    return i;
  };
  const days = new Set<number>();
  for (const part of m[1].split(',')) {
    const [a, b] = part.split('-');
    if (!a) throw new Error(`invalid work window ${window}`);
    const from = day(a);
    const to = b === undefined ? from : day(b);
    for (let d = from; ; d = (d + 1) % 7) {
      days.add(d);
      if (d === to) break;
    }
  }
  return { days, range };
}

/** Whether `ts` falls into one of the work windows (empty list = always); see {@link parseWorkWindow}. */
export function inWorkWindows(ts: number, windows: readonly string[], timeZone: string): boolean {
  if (windows.length === 0) return true;
  const minute = localMinuteOfDay(ts, timeZone);
  return windows.some((w) => {
    const { days, range } = parseWorkWindow(w);
    if (!minuteInRange(minute, range)) return false;
    if (!days) return true;
    const today = localDayOfWeek(ts, timeZone);
    // The early-morning part of a range past midnight belongs to the day before.
    const startDay = range.start > range.end && minute < range.end ? (today + 6) % 7 : today;
    return days.has(startDay);
  });
}

/**
 * The moment `minutes` of countdown have elapsed after `start`, not counting time inside the quiet hours (when
 * `quietHours` is set). Jumps from boundary to boundary, so long periods cost a few iterations per day; around a
 * DST switch a boundary can be off by the shift (re-checked on the next step).
 */
export function addActiveMinutes(start: number, minutes: number, quietHours: string | null, timeZone: string): number {
  if (quietHours === null) return start + minutes * MINUTE_MS;
  const range = parseTimeRange(quietHours);
  if (range.start === range.end) return start + minutes * MINUTE_MS;
  // Align to whole minutes (ranges have minute granularity); the remainder is added back at the end.
  const offset = start % MINUTE_MS;
  let t = start - offset;
  let remaining = minutes;
  for (let guard = 0; guard < 100_000; guard++) {
    const minute = localMinuteOfDay(t, timeZone);
    if (minuteInRange(minute, range)) {
      t += ((range.end - minute + DAY_MINUTES) % DAY_MINUTES || DAY_MINUTES) * MINUTE_MS;
      continue;
    }
    if (remaining <= 0) break;
    const untilQuiet = (range.start - minute + DAY_MINUTES) % DAY_MINUTES || DAY_MINUTES;
    const step = Math.min(remaining, untilQuiet);
    t += step * MINUTE_MS;
    remaining -= step;
    if (remaining <= 0) break;
  }
  return t + offset;
}
