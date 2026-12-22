/**
 * VM-2222 (repo-job-queue-busy-loop): JobService.schedule() arms its timer for the earliest `next_attempt_at` of a
 * queued job, also while every slot is taken. Once that time has passed and the running job goes on, the delay is 0:
 * the timer fires, tick() finds no free slot, schedule() arms 0 ms again, thousands of times until the slot is free.
 * Expected: the comment of schedule() "now when work is runnable, else at the earliest backoff expiry"; with no free
 * slot nothing is runnable, and the end of the running job calls schedule() anyway.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { JobService } from '../../../../packages/master/src/jobs/service.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let db: MasterDatabase;
beforeEach(() => {
  db = memoryDb();
});
afterEach(() => db.close());

/** A queue of one slot with a hand-driven clock: `fire()` runs the armed timer when its time has come. */
function queue() {
  let t = Date.parse('2026-12-22T10:00:00.000Z');
  let armed: { fn: () => void; at: number } | undefined;
  const service = new JobService({
    db,
    now: () => t,
    timers: {
      set: (fn, ms) => (armed = { fn, at: t + ms }),
      clear: (h) => {
        if (armed === h) armed = undefined;
      },
    },
  });
  return {
    service,
    /** Moves the clock; returns how often the timer fired without the clock moving (at most 1000). */
    advance: (ms: number) => {
      t += ms;
      let fired = 0;
      while (armed && armed.at <= t && fired < 1000) {
        const { fn } = armed;
        armed = undefined;
        fn();
        fired++;
      }
      return fired;
    },
  };
}

describe('VM-2222 a job that waits for its retry behind a long job', () => {
  it('does not spin while the only slot is taken', async () => {
    const { service, advance } = queue();
    let endLong!: () => void;
    let tries = 0;
    service.register('flaky', async () => {
      if (++tries === 1) throw new Error('registry not reachable');
    });
    service.register('long', () => new Promise<void>((resolve) => (endLong = resolve)));
    service.start();
    const flaky = service.enqueue({ kind: 'flaky', scope: 'global', created_by: 'owner' }).job;
    advance(0);
    await service.settled(flaky.id); // the first attempt failed: retry in 2 s
    const long = service.enqueue({ kind: 'long', scope: 'global', created_by: 'owner' }).job;
    advance(0);
    expect(db.repos.jobs.get(long.id)!.status).toBe('running');
    expect(db.repos.jobs.get(flaky.id)!.status).toBe('queued');
    const wakeups = advance(3_000); // the backoff is over, the long job still runs
    expect(wakeups).toBeLessThanOrEqual(1);
    endLong();
    await service.settled(long.id);
    advance(0);
    await service.settled(flaky.id);
    expect(db.repos.jobs.get(flaky.id)!.status).toBe('succeeded');
  });
});
