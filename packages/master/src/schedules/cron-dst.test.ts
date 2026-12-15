// A nightly schedule fires once on the fall-back day (VM-2039, found by bug hunt VM-1993): SPEC §17.38 "a repeated
// hour fires once". The cron cases are in packages/shared/src/config/cron.test.ts.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MasterDatabase } from '../db/index.js';
import { ScheduleService } from './service.js';
import { memoryDb } from '../../test/db.js';

const at = (iso: string) => Date.parse(iso);

describe('ScheduleService tick on the fall-back day (VM-2039)', () => {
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
