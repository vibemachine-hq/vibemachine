/**
 * VM-2222 (repo-job-error-after-success): a job that fails once and succeeds on its second attempt keeps the error of
 * the first attempt: `status: succeeded` with `error: "registry not reachable"`. The Jobs page prints it in red and a
 * chat follow-up tells the session "job … succeeded: registry not reachable".
 * Expected: a succeeded job has no error, as the deferred path of the same function does (`error: null`).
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

/** Runs a job that fails `failures` times; every backoff ends at once. */
async function run(failures: number) {
  let t = Date.parse('2026-12-22T10:00:00.000Z');
  let tries = 0;
  const service = new JobService({
    db,
    now: () => t,
    timers: { set: () => ({}), clear: () => undefined },
  });
  service.register('sync', async () => {
    if (++tries <= failures) throw new Error('registry not reachable');
    return { synced: 3 };
  });
  service.start();
  const { job } = service.enqueue({ kind: 'sync', scope: 'global', created_by: 'owner' });
  for (let i = 0; i <= failures; i++) {
    service.tick();
    await service.idle();
    t += 60_000;
  }
  await service.stop();
  expect(tries).toBe(failures + 1);
  return db.repos.jobs.get(job.id)!;
}

describe('VM-2222 a job that succeeds on a retry', () => {
  it('has no error', async () => {
    const job = await run(1);
    expect(job.status).toBe('succeeded');
    expect(job.result).toEqual({ synced: 3 });
    expect(job.error).toBeNull();
  });

  it('control: a job that succeeds at once has none', async () => {
    const job = await run(0);
    expect(job.status).toBe('succeeded');
    expect(job.error).toBeNull();
  });
});
