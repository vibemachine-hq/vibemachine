// VM-1993: schedules across a DST change. `nextCronTime` (packages/shared/src/config/cron.ts) (a) fires a fixed-time
// schedule twice in the repeated hour of a fall-back day, and (b) skips a midnight fire on the day after a spring-forward
// day when the day before does not match (its "next local midnight" jump adds 24 h of absolute time on a 23 h day).
// Expected (SPEC §17.38 Schedules, and the cron.ts header): "A DST gap skips the missing minutes; a repeated hour fires
// once" — a schedule never fires twice for one wall-clock time, and never loses a fire that exists on the wall clock.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { nextCronTime, nextCronTimes } from '../../../../packages/shared/src/config/cron.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { ScheduleService } from '../../../../packages/master/src/schedules/service.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

const at = (iso: string) => Date.parse(iso);
const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

describe('cron across DST (VM-1993)', () => {
  it('a repeated hour fires once: 30 2 * * * in Europe/Berlin on 2026-10-25 (02:00-02:59 happens twice)', () => {
    // 02:30 CEST = 00:30Z; the clocks go back at 03:00 CEST (01:00Z) to 02:00 CET; 02:30 CET = 01:30Z the same day.
    expect(nextCronTimes('30 2 * * *', at('2026-10-24T12:00:00Z'), 'Europe/Berlin').map(iso)).toEqual([
      '2026-10-25T00:30:00.000Z',
      '2026-10-26T01:30:00.000Z', // the next day's 02:30 CET, not the repeated 02:30 of the same day
      '2026-10-27T01:30:00.000Z',
    ]);
  });

  it('the Monday after a spring-forward Sunday keeps its midnight fire: 0 0 * * 1 in Europe/Berlin', () => {
    // 2027-03-28 is a Sunday with 23 h (CET → CEST at 02:00). Monday 2027-03-29 00:00 CEST = 2027-03-28T22:00Z.
    expect(iso(nextCronTime('0 0 * * 1', at('2027-03-27T12:00:00Z'), 'Europe/Berlin'))).toBe('2027-03-28T22:00:00.000Z');
  });

  it('same in America/New_York: 0 0 * * 1-5 fires on Monday 2027-03-15 (DST starts Sunday 2027-03-14)', () => {
    // Monday 00:00 EDT = 04:00Z.
    expect(iso(nextCronTime('0 0 * * 1-5', at('2027-03-13T17:00:00Z'), 'America/New_York'))).toBe(
      '2027-03-15T04:00:00.000Z',
    );
  });
});

describe('ScheduleService tick on the fall-back day (VM-1993)', () => {
  let db: MasterDatabase;
  let t: number;
  beforeEach(() => {
    db = memoryDb();
    db.repos.config.put({ schedule: { timezone: 'Europe/Berlin' } });
  });
  afterEach(() => db.close());

  it('a nightly 02:30 schedule fires once on 2026-10-25, not twice', async () => {
    t = at('2026-10-24T12:00:00Z');
    const calls: string[] = [];
    const service = new ScheduleService({
      repos: db.repos,
      actions: {
        createTask: () => ({ id: 'x', key: 'X-1' }),
        createInbox: (_p: string | null, input: { title: string }) => {
          calls.push(`${new Date(t).toISOString()} ${input.title}`);
          return { id: 'i' };
        },
        startRun: () => Promise.resolve({ id: 'r' }),
        reportFailure: () => ({ id: 'f', count: 1 }),
        resolveFailure: () => 0,
      } as never,
      now: () => t,
    });
    service.create(
      { name: 'nightly', cron: '30 2 * * *', action: { kind: 'inbox', title: 'nightly' } },
      { actor: 'owner', project: null },
    );
    // Tick every 30 s from 00:00Z to 02:30Z on 2026-10-25 (02:00 CEST .. 03:30 CET).
    for (t = at('2026-10-25T00:00:00Z'); t <= at('2026-10-25T02:30:00Z'); t += 30_000) await service.tick();
    expect(calls).toEqual(['2026-10-25T00:30:00.000Z nightly']);
  });
});
