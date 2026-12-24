/**
 * Milestone forecast (task VM-1023): the pace — tasks done per day over the last {@link PACE_DAYS} days — the tasks
 * left and an expected finish date with a range. The milestone's own pace when it finished tasks in the window, else
 * the project's (said so). The range comes from the pace over 7, 14 and 28 days: the fastest gives the early date,
 * the slowest the late one. Pure, on the board's task list.
 */
import type { MilestoneView, Task } from '@vibem/shared';
import { progressOf } from './model.js';

export const PACE_DAYS = 14;
const DAY = 86_400_000;

export interface Pace {
  /** Tasks done per day over `days`. */
  perDay: number;
  days: number;
  /** Tasks done in the window. */
  done: number;
}

export interface MilestoneForecast {
  remaining: number;
  pace: Pace;
  /** Whose pace: the milestone's own, or the project's when the milestone finished nothing in the window. */
  source: 'milestone' | 'project';
  /** Expected finish (ISO): early – likely – late; null without a pace or with nothing left. */
  finish: { early: string; likely: string; late: string } | null;
}

/** When each finished task was done (ms), from `done_at`. */
function doneTimes(tasks: readonly Task[]): number[] {
  return tasks
    .filter((t) => t.status === 'done' && t.done_at)
    .map((t) => Date.parse(t.done_at!))
    .filter(Number.isFinite);
}

export function paceOf(times: readonly number[], now: number, days: number): Pace {
  const done = times.filter((t) => t > now - days * DAY && t <= now).length;
  return { perDay: done / days, days, done };
}

export function forecastMilestone(
  m: Pick<MilestoneView, 'id' | 'progress'>,
  tasks: readonly Task[],
  now: number,
): MilestoneForecast {
  const { done, total } = progressOf(m);
  const remaining = Math.max(0, total - done);
  const own = doneTimes(tasks.filter((t) => t.milestone_id === m.id));
  const useOwn = paceOf(own, now, PACE_DAYS).done > 0;
  const times = useOwn ? own : doneTimes(tasks);
  const pace = paceOf(times, now, PACE_DAYS);
  const base = { remaining, pace, source: useOwn ? ('milestone' as const) : ('project' as const) };
  if (remaining === 0 || pace.done === 0) return { ...base, finish: null };
  const rates = [7, PACE_DAYS, PACE_DAYS * 2].map((d) => paceOf(times, now, d).perDay).filter((r) => r > 0);
  const at = (rate: number) => new Date(now + Math.ceil(remaining / rate) * DAY).toISOString();
  return {
    ...base,
    finish: { early: at(Math.max(...rates)), likely: at(pace.perDay), late: at(Math.min(...rates)) },
  };
}

const dayFormat = new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric' });
const monthFormat = new Intl.DateTimeFormat('en', { month: 'short', year: 'numeric' });
/** A date of another year further away than this is told by its month: the forecast is no better than that. */
const DAYS_AHEAD = 90;

/**
 * One date of a forecast as seen on `now` (VM-2538): "Dec 12" in the current year, "Jan 2, 2027" soon after it,
 * "Jun 2027" further ahead (the owner's locale is English-only, rule 9).
 */
export function dayText(iso: string, now: number): string {
  const d = new Date(iso);
  if (d.getFullYear() === new Date(now).getFullYear()) return dayFormat.format(d);
  if (Math.abs(d.getTime() - now) > DAYS_AHEAD * DAY) return monthFormat.format(d);
  return `${dayFormat.format(d)}, ${d.getFullYear()}`;
}

/** "0.9/day", "2/day", "0.07/day". */
export function paceText(p: Pace): string {
  const v = p.perDay;
  const n = v >= 10 ? Math.round(v) : v >= 1 ? Math.round(v * 10) / 10 : Math.round(v * 100) / 100;
  return `${n}/day`;
}

/** The card line: "Pace 0.9/day (14 d) · 5 left · done ≈ Dec 12 (Dec 10 – Dec 16)". */
export function forecastText(f: MilestoneForecast, now: number): string {
  const left = `${f.remaining} left`;
  if (f.remaining === 0) return 'Nothing left';
  if (!f.finish) return `${left} · no task done in the last ${f.pace.days} days: no forecast yet`;
  const pace = `Pace ${paceText(f.pace)} (${f.pace.days} d${f.source === 'project' ? ', project' : ''})`;
  const { early, likely, late } = f.finish;
  const [from, to] = [dayText(early, now), dayText(late, now)];
  return `${pace} · ${left} · done ≈ ${dayText(likely, now)}${from === to ? '' : ` (${from} – ${to})`}`;
}

/** A date with its day: month, day and ", year" outside the current year. */
const DAY_TEXT = /^(\w+) (\d{1,2})(, \d{4})?$/;

/**
 * The table's "Done by" cell (VM-1443): "≈ Dec 10", "≈ Dec 10–12", "≈ Dec 30 – Jan 2, 2027", "≈ Jun 2027 – Jan 2028"
 * (early – late); "—" with nothing left or no pace yet.
 */
export function etaText(f: MilestoneForecast, now: number): string {
  if (f.remaining === 0 || !f.finish) return '—';
  const [a, b] = [dayText(f.finish.early, now), dayText(f.finish.late, now)];
  if (a === b) return `≈ ${a}`;
  // A month and a year both ends share are named once: "Dec 10–12", "Jan 5–20, 2027", "Jan 5 – Feb 3, 2027".
  const [from, to] = [DAY_TEXT.exec(a), DAY_TEXT.exec(b)];
  if (!from || !to || from[3] !== to[3]) return `≈ ${a} – ${b}`;
  const end = from[1] === to[1] ? `–${to[2]}` : ` – ${to[1]} ${to[2]}`;
  return `≈ ${from[1]} ${from[2]}${end}${to[3] ?? ''}`;
}
