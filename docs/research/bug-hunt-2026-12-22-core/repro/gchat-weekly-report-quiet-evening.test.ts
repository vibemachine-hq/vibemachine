/**
 * VM-2222: a weekly report whose time lies in the evening part of the quiet hours never comes: it is skipped while it is
 * quiet, and when the quiet hours end it is the next weekday, which `maybeCreate` refuses.
 * Expected: `inbox/weekly-report.ts` and SPEC (VM-1778): "Inside the quiet hours it waits until they end". The morning
 * digest does that (`digestMinute`).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { WeeklyReport } from '../../../../packages/master/src/inbox/weekly-report.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let db: MasterDatabase;
beforeEach(() => {
  db = memoryDb();
});
afterEach(() => db.close());

/** Every 10 minutes from Sunday 2026-12-20 12:00 to Tuesday 12:00 UTC, (the app's timer: every minute); when reports came. */
function reports(time: string): string[] {
  let now = Date.parse('2026-12-20T12:00:00.000Z');
  db.repos.config.put({
    schedule: { timezone: 'UTC', quiet_hours: '22:00-07:00' },
    notifications: { weekly_report: { enabled: true, day: 'sun', time } },
  } as never);
  const p = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
  const t = db.repos.tasks.create({ project_id: p.id, title: 'Checkout page' } as never);
  db.repos.tasks.update(t.id, { status: 'done', done_at: '2026-12-19T10:00:00.000Z' } as never);
  const weekly = new WeeklyReport({ repos: db.repos, now: () => now });
  const out: string[] = [];
  for (; now < Date.parse('2026-12-22T12:00:00.000Z'); now += 600_000) {
    for (const _ of weekly.tick()) out.push(new Date(now).toISOString().slice(0, 16));
  }
  return out;
}

describe('weekly report with quiet hours 22:00-07:00', () => {
  it('control: at 18:00 on Sunday it comes at 18:00', () => {
    expect(reports('18:00')).toEqual(['2026-12-20T18:00']);
  });

  it('at 22:30 on Sunday it comes when the quiet hours end', () => {
    expect(reports('22:30')).toEqual(['2026-12-21T07:00']);
  });
});
