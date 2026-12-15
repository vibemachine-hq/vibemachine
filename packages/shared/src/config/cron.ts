/**
 * Cron expressions of schedules (task 104, SPEC §15 "Schedules"): five fields `minute hour day-of-month month
 * day-of-week` with `*`, lists (`1,15`), ranges (`1-5`), steps (`*\/15`, `9-17/2`), month and weekday names
 * (`jan`, `mon`; Sunday is 0 or 7) and the shortcuts `@hourly`, `@daily`, `@weekly`, `@monthly`, `@yearly`. Like
 * classic cron, when both day-of-month and day-of-week are restricted a day matches either. Times are evaluated in an
 * IANA timezone (the owner's, `schedule.timezone`); `nextCronTime` steps through local wall-clock time, so DST gaps
 * skip the missing minutes and a repeated hour fires once (VM-2039).
 */

export interface CronFields {
  minutes: ReadonlySet<number>;
  hours: ReadonlySet<number>;
  days: ReadonlySet<number>;
  months: ReadonlySet<number>;
  /** 0 = Sunday. */
  weekdays: ReadonlySet<number>;
  /** Whether day-of-month / day-of-week were restricted (not `*`). */
  dayRestricted: boolean;
  weekdayRestricted: boolean;
}

const SHORTCUTS: Record<string, string> = {
  '@hourly': '0 * * * *',
  '@daily': '0 0 * * *',
  '@midnight': '0 0 * * *',
  '@weekly': '0 0 * * 0',
  '@monthly': '0 0 1 * *',
  '@yearly': '0 0 1 1 *',
  '@annually': '0 0 1 1 *',
};
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

function field(text: string, min: number, max: number, names: readonly string[] | null, label: string): Set<number> {
  const out = new Set<number>();
  const value = (s: string): number => {
    const named = names?.indexOf(s.toLowerCase()) ?? -1;
    if (named >= 0) return named + min;
    if (!/^\d+$/.test(s)) throw new Error(`${label}: "${s}" is not a number`);
    const n = Number(s);
    if (n < min || n > max) throw new Error(`${label}: ${n} is outside ${min}-${max}`);
    return n;
  };
  for (const part of text.split(',')) {
    const m = /^([^/]+)(?:\/(\d+))?$/.exec(part);
    if (!m) throw new Error(`${label}: "${part}" is not valid`);
    const step = m[2] !== undefined ? Number(m[2]) : 1;
    if (step < 1) throw new Error(`${label}: step must be at least 1`);
    let lo: number;
    let hi: number;
    if (m[1] === '*') {
      lo = min;
      hi = max;
    } else if (m[1]!.includes('-')) {
      const [a, b] = m[1]!.split('-');
      lo = value(a!);
      hi = value(b!);
      if (lo > hi) throw new Error(`${label}: range ${m[1]} runs backwards`);
    } else {
      lo = value(m[1]!);
      // `5/15` = from 5 to the end in steps of 15.
      hi = m[2] !== undefined ? max : lo;
    }
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  return out;
}

/** Parses a cron expression; throws an Error naming the bad field. */
export function parseCron(expr: string): CronFields {
  const text = SHORTCUTS[expr.trim().toLowerCase()] ?? expr.trim();
  const parts = text.split(/\s+/);
  if (parts.length !== 5) throw new Error('a cron expression has 5 fields: minute hour day month weekday');
  const [mi, h, d, mo, wd] = parts as [string, string, string, string, string];
  const weekdays = field(wd, 0, 7, WEEKDAYS, 'weekday');
  if (weekdays.has(7)) {
    weekdays.delete(7);
    weekdays.add(0);
  }
  return {
    minutes: field(mi, 0, 59, null, 'minute'),
    hours: field(h, 0, 23, null, 'hour'),
    days: field(d, 1, 31, null, 'day'),
    months: field(mo, 1, 12, MONTHS, 'month'),
    weekdays,
    dayRestricted: d !== '*',
    weekdayRestricted: wd !== '*',
  };
}

/** The problem of a cron expression in words, or null when it is valid. */
export function cronProblem(expr: string): string | null {
  try {
    parseCron(expr);
    return null;
  } catch (err) {
    return (err as Error).message;
  }
}

interface Local {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  weekday: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();
const WD: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

function local(ts: number, timeZone: string): Local {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      weekday: 'short',
      hourCycle: 'h23',
    });
    formatters.set(timeZone, f);
  }
  const out: Partial<Local> = {};
  for (const p of f.formatToParts(new Date(ts))) {
    if (p.type === 'weekday') out.weekday = WD[p.value] ?? 0;
    else if (p.type === 'year' || p.type === 'month' || p.type === 'day' || p.type === 'hour' || p.type === 'minute') {
      out[p.type] = Number(p.value);
    }
  }
  return out as Local;
}

const MINUTE = 60_000;

function dayMatches(c: CronFields, l: Local): boolean {
  if (!c.months.has(l.month)) return false;
  const byDay = c.days.has(l.day);
  const byWeekday = c.weekdays.has(l.weekday);
  if (c.dayRestricted && c.weekdayRestricted) return byDay || byWeekday;
  return byDay && byWeekday;
}

/** A local wall-clock minute as one comparable number (YYYYMMDDHHmm). */
const wallKey = (l: Local) => (((l.year * 100 + l.month) * 100 + l.day) * 100 + l.hour) * 100 + l.minute;

/**
 * The first time strictly after `after` (ms) at which `expr` fires in `timeZone`, or null when it never does within
 * five years (e.g. `0 0 30 2 *`). Throws on an invalid expression. Only a wall-clock time later than `after`'s counts
 * (VM-2039): the repeated hour of a fall-back day fires once (its second pass is skipped, `*\/N` schedules too), and a
 * DST gap skips the missing minutes.
 */
export function nextCronTime(expr: string | CronFields, after: number, timeZone = 'UTC'): number | null {
  const c = typeof expr === 'string' ? parseCron(expr) : expr;
  const since = wallKey(local(after, timeZone));
  let t = Math.floor(after / MINUTE) * MINUTE + MINUTE;
  const end = after + 5 * 366 * 24 * 60 * MINUTE;
  while (t <= end) {
    const l = local(t, timeZone);
    if (!dayMatches(c, l)) {
      t = nextLocalMidnight(t, l, timeZone);
      continue;
    }
    if (!c.hours.has(l.hour)) {
      t += (60 - l.minute) * MINUTE;
      continue;
    }
    if (!c.minutes.has(l.minute) || wallKey(l) <= since) {
      t += MINUTE;
      continue;
    }
    return t;
  }
  return null;
}

/**
 * The next local midnight after `t` (local `l`). The jump assumes a 24 h day: on a 23 h day (spring forward) it lands
 * an hour into the next day and is moved back to its midnight (VM-2039); on a 25 h day it lands at 23:00 and the loop
 * jumps again.
 */
function nextLocalMidnight(t: number, l: Local, timeZone: string): number {
  const next = t + ((23 - l.hour) * 60 + (60 - l.minute)) * MINUTE;
  const n = local(next, timeZone);
  if (n.day === l.day || (n.hour === 0 && n.minute === 0)) return next;
  const back = next - (n.hour * 60 + n.minute) * MINUTE;
  const b = local(back, timeZone);
  // Midnight itself may be missing (a zone that springs forward at 00:00): keep the first minute of the day then.
  return b.day === n.day && back > t ? back : next;
}

/** The next `count` fire times after `after` (for previews). */
export function nextCronTimes(expr: string, after: number, timeZone = 'UTC', count = 3): number[] {
  const c = parseCron(expr);
  const out: number[] = [];
  let t = after;
  while (out.length < count) {
    const n = nextCronTime(c, t, timeZone);
    if (n === null) break;
    out.push(n);
    t = n;
  }
  return out;
}
