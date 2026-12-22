// VM-2222: "Ask again in 24 h" on a scheduled runbook's question is lost with the next config change or master restart:
// `ScheduleService.recompute` (config.changed, start) puts `next_run_at` back on the cron time, days later.
// Expected: SPEC §17.34 "Ask again in 24 h (the schedule's next fire moves to 24 h from now unless its regular time is
// sooner; the cron cadence resumes after it)".
import type { Project } from '@vibem/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { ScheduleService } from '../../../../packages/master/src/schedules/service.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let mdb: MasterDatabase;
let asked: number;
let now: number;
let service: ScheduleService;
let id: string;

const boot = () =>
  new ScheduleService({
    repos: mdb.repos,
    runbooks: {
      get: (rb) => mdb.repos.runbooks.get(rb),
      run: () => Promise.resolve({ id: 'R' }),
      ask: () => ({ id: `I${++asked}` }),
      note: () => undefined,
    },
    actions: {} as never,
    now: () => now,
  });

beforeEach(async () => {
  mdb = memoryDb();
  asked = 0;
  // Monday 2026-12-21 09:00 UTC, the weekly time.
  now = Date.parse('2026-12-21T08:59:00.000Z');
  mdb.repos.config.put({ schedule: { timezone: 'UTC' } });
  const p = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' }) as Project;
  const rb = mdb.repos.runbooks.create({
    project_id: p.id,
    name: 'Backup check',
    prompt: 'check the backups',
    policy: 'ask',
    created_by: 'owner',
  } as never);
  service = boot();
  const s = service.create(
    { project: 'shop', name: 'weekly', cron: '0 9 * * mon', action: { kind: 'runbook', runbook_id: rb.id } } as never,
    { actor: 'owner', project: null },
  );
  id = s.id;
  now = Date.parse('2026-12-21T09:00:10.000Z');
  await service.tick();
  expect(asked).toBe(1);
  // The owner answers "Ask again in 24 h" an hour later.
  now = Date.parse('2026-12-21T10:00:00.000Z');
  await service.onInboxAnswered({
    id: 'I1',
    created_by: `schedule:${id}`,
    options: [
      { key: 'run', label: 'Run now' },
      { key: 'snooze', label: 'Ask again in 24 h' },
    ],
    answer: { option: 'snooze', text: null, by: 'owner', at: new Date(now).toISOString() },
  } as never);
  expect(mdb.repos.schedules.get(id)!.next_run_at).toBe('2026-12-22T10:00:00.000Z');
});
afterEach(() => mdb.close());

it('control: a snoozed question comes back after 24 h', async () => {
  now = Date.parse('2026-12-22T10:00:10.000Z');
  await service.tick();
  expect(asked).toBe(2);
});

it('a snoozed question comes back after 24 h although any config value changed (or the master restarted) meanwhile', async () => {
  now = Date.parse('2026-12-21T12:00:00.000Z');
  service.recompute(); // app.ts: on every config.changed event and at start
  expect(mdb.repos.schedules.get(id)!.next_run_at).toBe('2026-12-22T10:00:00.000Z');
  now = Date.parse('2026-12-22T10:00:10.000Z');
  await service.tick();
  expect(asked).toBe(2);
});
