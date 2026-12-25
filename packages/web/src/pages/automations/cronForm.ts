/** "Every day / weekday / week / month at" for a schedule's cron expression (VM-2768); anything else stays cron. */
import { cronWeekdayNumbers } from '../../ui/SettingField.js';

export const EVERY = ['day', 'weekday', 'week', 'month'] as const;
export type Every = (typeof EVERY)[number];
export const EVERY_LABELS: Record<Every, string> = {
  day: 'Every day',
  weekday: 'Every weekday (Mon–Fri)',
  week: 'Every week',
  month: 'Every month',
};

export interface CronForm {
  every: Every;
  /** `HH:MM`, or '' while it is being typed. */
  time: string;
  /** 0 = Sunday; used by `week`. */
  weekday: number;
  /** 1–31; used by `month`. */
  day: number;
}

const SHORT: Record<string, string> = {
  '@daily': '0 0 * * *',
  '@midnight': '0 0 * * *',
  '@weekly': '0 0 * * 0',
  '@monthly': '0 0 1 * *',
};

/** The form that says the same as `expr`, or null when only cron can say it. */
export function cronFormOf(expr: string): CronForm | null {
  const e = cronWeekdayNumbers(expr);
  const m = /^(\d{1,2}) (\d{1,2}) (\d{1,2}|\*) \* ([0-7]|\*|1-5)$/.exec(SHORT[e] ?? e);
  if (!m) return null;
  const [minute, hour] = [Number(m[1]), Number(m[2])];
  const day = m[3] === '*' ? null : Number(m[3]);
  if (minute > 59 || hour > 23 || (day !== null && (day < 1 || day > 31))) return null;
  // Both a day and a weekday: cron fires on either, which the form cannot say.
  if (day !== null && m[4] !== '*') return null;
  const time = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
  const base = { time, weekday: 1, day: 1 };
  if (day !== null) return { ...base, every: 'month', day };
  if (m[4] === '*') return { ...base, every: 'day' };
  if (m[4] === '1-5') return { ...base, every: 'weekday' };
  return { ...base, every: 'week', weekday: Number(m[4]) % 7 };
}

/** The expression of the form; '' without a time. */
export function cronOfForm(f: CronForm): string {
  const m = /^(\d{2}):(\d{2})/.exec(f.time);
  if (!m) return '';
  const at = `${Number(m[2])} ${Number(m[1])}`;
  switch (f.every) {
    case 'day':
      return `${at} * * *`;
    case 'weekday':
      return `${at} * * 1-5`;
    case 'week':
      return `${at} * * ${f.weekday}`;
    case 'month':
      return `${at} ${f.day} * *`;
  }
}
