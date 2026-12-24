// Milestone forecast (task VM-1023): pace, tasks left and the expected finish range on fixtures.
import type { Task, TaskStatus } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { etaText, forecastMilestone, forecastText, paceOf, paceText, type MilestoneForecast } from './forecast.js';

const DAY = 86_400_000;
const NOW = Date.parse('2026-12-07T12:00:00Z');
const M1 = 'M1-ID';
const M2 = 'M2-ID';

let seq = 0;
function task(status: TaskStatus, milestone_id: string | null, daysAgo?: number): Task {
  seq += 1;
  return {
    id: `T${seq}`,
    key: `SH-${seq}`,
    status,
    milestone_id,
    depends_on: [],
    done_at: daysAgo === undefined ? null : new Date(NOW - daysAgo * DAY).toISOString(),
  } as unknown as Task;
}

const milestone = (id: string, total: number, done: number, cancelled = 0) => ({
  id,
  progress: { total, done, cancelled, open: total - done - cancelled },
});

describe('milestone forecast (VM-1023)', () => {
  it('counts tasks done in the window only', () => {
    const times = [1, 3, 10, 20].map((d) => NOW - d * DAY);
    expect(paceOf(times, NOW, 7)).toEqual({ perDay: 2 / 7, days: 7, done: 2 });
    expect(paceOf(times, NOW, 14).done).toBe(3);
    expect(paceOf(times, NOW, 28).done).toBe(4);
  });

  it("uses the milestone's own pace and gives early, likely and late dates", () => {
    // 7 done in the last 14 days: 4 in the last week, 3 in the week before; 2 more 20 days ago.
    const tasks = [
      ...[1, 2, 3, 5].map((d) => task('done', M1, d)),
      ...[8, 9, 12].map((d) => task('done', M1, d)),
      ...[20, 21].map((d) => task('done', M1, d)),
      ...Array.from({ length: 7 }, () => task('ready', M1)),
      task('done', M2, 1),
    ];
    const f = forecastMilestone(milestone(M1, 17, 9, 1), tasks, NOW);
    expect(f.remaining).toBe(7);
    expect(f.source).toBe('milestone');
    expect(f.pace).toEqual({ perDay: 0.5, days: 14, done: 7 });
    // 7 left: 4/7 per day → 13 days, 7/14 → 14 days, 9/28 → 22 days.
    expect(f.finish).toEqual({
      early: new Date(NOW + 13 * DAY).toISOString(),
      likely: new Date(NOW + 14 * DAY).toISOString(),
      late: new Date(NOW + 22 * DAY).toISOString(),
    });
    expect(forecastText(f, NOW)).toBe('Pace 0.5/day (14 d) · 7 left · done ≈ Dec 21 (Dec 20 – Dec 29)');
  });

  it("falls back to the project's pace when the milestone finished nothing lately", () => {
    const tasks = [task('done', M1, 40), task('done', M2, 2), task('done', null, 3), task('ready', M1)];
    const f = forecastMilestone(milestone(M1, 2, 1), tasks, NOW);
    expect(f.source).toBe('project');
    expect(f.pace.done).toBe(2);
    expect(f.finish?.likely).toBe(new Date(NOW + 7 * DAY).toISOString());
    expect(forecastText(f, NOW)).toMatch(/^Pace 0\.14\/day \(14 d, project\) · 1 left · done ≈ Dec 14/);
  });

  it('has no finish without a pace, and nothing left when all is done', () => {
    const idle = forecastMilestone(milestone(M1, 3, 0), [task('ready', M1), task('done', M1, 60)], NOW);
    expect(idle.finish).toBeNull();
    expect(forecastText(idle, NOW)).toBe('3 left · no task done in the last 14 days: no forecast yet');
    const doneAll = forecastMilestone(milestone(M1, 2, 2), [task('done', M1, 1), task('done', M1, 1)], NOW);
    expect(doneAll).toMatchObject({ remaining: 0, finish: null });
    expect(forecastText(doneAll, NOW)).toBe('Nothing left');
  });

  it('formats the pace', () => {
    expect(paceText({ perDay: 12.4, days: 14, done: 0 })).toBe('12/day');
    expect(paceText({ perDay: 1.25, days: 14, done: 0 })).toBe('1.3/day');
    expect(paceText({ perDay: 1 / 14, days: 14, done: 0 })).toBe('0.07/day');
  });

  it("the table's done-by cell: a day, a range in one month or across two, a dash without a forecast (VM-1443)", () => {
    const pace = { perDay: 1, days: 14, done: 14 };
    const f = (early: string, late: string): MilestoneForecast => ({
      remaining: 3,
      pace,
      source: 'milestone',
      finish: { early: `${early}T12:00:00Z`, likely: `${early}T12:00:00Z`, late: `${late}T12:00:00Z` },
    });
    const eta = (early: string, late: string) => etaText(f(early, late), NOW);
    expect(eta('2026-12-10', '2026-12-10')).toBe('≈ Dec 10');
    expect(eta('2026-12-10', '2026-12-12')).toBe('≈ Dec 10–12');
    expect(eta('2026-11-30', '2026-12-02')).toBe('≈ Nov 30 – Dec 2');
    expect(etaText({ remaining: 3, pace, source: 'project', finish: null }, NOW)).toBe('—');
    expect(etaText({ ...f('2026-12-10', '2026-12-10'), remaining: 0 }, NOW)).toBe('—');
    // Another year is named (VM-2538): with the day soon, by the month further ahead.
    expect(eta('2026-12-30', '2027-01-02')).toBe('≈ Dec 30 – Jan 2, 2027');
    expect(eta('2027-01-05', '2027-01-20')).toBe('≈ Jan 5–20, 2027');
    expect(eta('2027-01-05', '2027-02-03')).toBe('≈ Jan 5 – Feb 3, 2027');
    expect(eta('2027-06-29', '2028-01-16')).toBe('≈ Jun 2027 – Jan 2028');
    expect(eta('2027-06-03', '2027-06-29')).toBe('≈ Jun 2027');
    expect(eta('2027-01-05', '2028-01-20')).toBe('≈ Jan 5, 2027 – Jan 2028');
    expect(eta('2026-12-10', '2027-12-10')).toBe('≈ Dec 10 – Dec 2027');
    expect(forecastText(f('2027-06-29', '2028-01-16'), NOW)).toContain('done ≈ Jun 2027 (Jun 2027 – Jan 2028)');
  });
});
