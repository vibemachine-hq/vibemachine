// Guard state per run and per token must not outlive the run (task VM-688): one entry per run stayed for good.
import { describe, expect, it } from 'vitest';
import type { Run } from '@vibem/shared';
import { memoryDb } from '../../test/db.js';
import type { Principal } from '../auth/routes.js';
import { EventBus } from '../events/bus.js';
import { GuardService } from './service.js';

describe('GuardService memory (VM-688)', () => {
  it("drops an ended run's counters and the buckets of tokens that have refilled", () => {
    const mdb = memoryDb();
    try {
      const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
      let t = Date.parse('2026-12-04T10:00:00Z');
      const guards = new GuardService({ repos: mdb.repos, transaction: mdb.transaction, events, now: () => t });
      const off = events.subscribe((e) => guards.onEvent(e));
      const project = mdb.repos.projects.create({ slug: 'alpha', name: 'Alpha' });
      const runs: Run[] = [];
      for (let i = 0; i < 3; i++) {
        const run = mdb.repos.runs.create({
          project_id: project.id,
          mode: 'dev',
          provider: 'claude',
          model: 'm',
          effort: 'low',
        } as never) as Run;
        runs.push(run);
        const principal = {
          via: 'token',
          scope: `run:${run.id}`,
          grant: { kind: 'run', run: run.id, project: project.id },
          token: { id: `tok-${i}` },
        } as unknown as Principal;
        for (let n = 0; n < 5; n++) guards.check(principal, 'listTasks', 'GET', '/tasks', undefined);
      }
      expect(guards.trackedRuns).toBe(3);
      expect(guards.bucketCount).toBe(3);
      expect(guards.counts(runs[0]!.id)?.api_calls).toBe(5);
      events.publish({
        type: 'run.ended',
        actor: 'system',
        project_id: project.id,
        run_id: runs[0]!.id,
        summary: 'run succeeded: done',
        data: { run: runs[0], reason: 'done' } as never,
      });
      expect(guards.trackedRuns).toBe(2);
      expect(guards.counts(runs[0]!.id)).toBeUndefined();
      // 5 of a burst of 60 at 300/minute are back after a second; the next request's sweep drops the full buckets.
      t += 61_000;
      const owner = { via: 'trusted', scope: 'owner', grant: { kind: 'owner' } } as Principal;
      guards.check(owner, 'listTasks', 'GET', '/tasks', undefined);
      expect(guards.bucketCount).toBe(1);
      off();
    } finally {
      mdb.close();
    }
  });
});
