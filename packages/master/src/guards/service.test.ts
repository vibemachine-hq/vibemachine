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

describe('GuardService creating guards (VM-1309)', () => {
  function setup(overrides: Record<string, unknown>) {
    const mdb = memoryDb();
    const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
    const guards = new GuardService({ repos: mdb.repos, transaction: mdb.transaction, events });
    const project = mdb.repos.projects.create({ slug: 'alpha', name: 'Alpha', config_overrides: overrides as never });
    const run = mdb.repos.runs.create({
      project_id: project.id,
      mode: 'research',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
    } as never) as Run;
    const principal = {
      via: 'token',
      scope: `run:${run.id}`,
      grant: { kind: 'run', run: run.id, project: project.id },
      token: { id: 'tok' },
    } as unknown as Principal;
    const attempt = (op: string) => {
      try {
        guards.check(principal, op, 'POST', '/x', {});
        return null;
      } catch (e) {
        return e as { statusCode: number; code: string; details: Record<string, unknown> };
      }
    };
    return { mdb, guards, run, attempt };
  }

  it('refuses only the call over a creating guard: no stop, no health item, one notice updated in place', () => {
    const { mdb, run, attempt } = setup({ guards: { run: { research: { tasks_created: 2 } } } });
    try {
      expect(attempt('createTask')).toBeNull();
      expect(attempt('createTask')).toBeNull();
      for (let i = 1; i <= 4; i++) {
        expect(attempt('createTask')).toMatchObject({
          statusCode: 429,
          code: 'guard_exceeded',
          details: { guard: 'tasks_created', limit: 2, count: 2, refused: i, stopped: false },
        });
      }
      // Reads and other creating actions go on.
      expect(attempt('listTasks')).toBeNull();
      expect(attempt('createMemory')).toBeNull();
      expect(mdb.repos.runs.get(run.id)?.status).toBe('running');
      const items = mdb.repos.inbox.list({});
      expect(items.map((i) => [i.type, i.urgency, i.dedup_key])).toEqual([
        ['notice', 'low', `guard-limit:${run.id}:tasks_created`],
      ]);
      expect(items[0]?.title).toBe(`Research run ${run.id} reached its tasks_created limit 2; 4 further calls refused`);
    } finally {
      mdb.close();
    }
  });

  it('api_calls over the limit stops the run at the first excess', () => {
    const { mdb, run, attempt } = setup({ guards: { run: { research: { api_calls: 2 } } } });
    try {
      expect(attempt('listTasks')).toBeNull();
      expect(attempt('listTasks')).toBeNull();
      expect(attempt('listTasks')).toMatchObject({ statusCode: 429, details: { guard: 'api_calls', stopped: true } });
      expect(mdb.repos.runs.get(run.id)).toMatchObject({ status: 'stopped', reason: 'guard' });
      expect(mdb.repos.inbox.list({}).map((i) => [i.type, i.dedup_key])).toEqual([['health', `guard:${run.id}`]]);
    } finally {
      mdb.close();
    }
  });

  it('stop_after_refusals stops a loop of refused creating calls; an accepted creating call resets the streak', () => {
    const { mdb, run, attempt } = setup({
      guards: { run: { research: { tasks_created: 1 } }, stop_after_refusals: 2 },
    });
    try {
      expect(attempt('createTask')).toBeNull();
      expect(attempt('createTask')).toMatchObject({ details: { stopped: false } });
      expect(attempt('createMemory')).toBeNull(); // accepted: the streak starts again
      expect(attempt('createTask')).toMatchObject({ details: { stopped: false } });
      expect(mdb.repos.runs.get(run.id)?.status).toBe('running');
      expect(attempt('createTask')).toMatchObject({ details: { refused: 3, stopped: true } });
      expect(mdb.repos.runs.get(run.id)).toMatchObject({ status: 'stopped', reason: 'guard' });
    } finally {
      mdb.close();
    }
  });
});
