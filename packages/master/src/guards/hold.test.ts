// A guard hit pauses the run and asks its controller (VM-1763): raise once (bounded by guards.level) or end cleanly;
// unanswered it ends cleanly, never a hard kill; the health card shows the outcome.
import { describe, expect, it } from 'vitest';
import type { InboxItem, Run } from '@vibem/shared';
import { memoryDb } from '../../test/db.js';
import type { Principal } from '../auth/routes.js';
import { HttpError } from '../errors.js';
import { EventBus } from '../events/bus.js';
import { GUARD_HOLD_MS, GuardService, guardHoldKey } from './service.js';

function setup(overrides: Record<string, unknown> = {}, opts: { mode?: string; asker?: boolean } = {}) {
  const mdb = memoryDb();
  const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  let t = Date.parse('2026-12-14T10:00:00Z');
  const guards = new GuardService({ repos: mdb.repos, transaction: mdb.transaction, events, now: () => t });
  const off = events.subscribe((e) => guards.onEvent(e));
  const stops: { run: string; why: string }[] = [];
  const asked: { run: string; text: string; item: string }[] = [];
  const told: string[] = [];
  guards.setStopper(async (run, why) => {
    stops.push({ run: run.id, why });
  });
  guards.setHoldHooks({
    ...(opts.asker === false
      ? {}
      : {
          ask: async (run: Run, text: string, item: string) => {
            asked.push({ run: run.id, text, item });
          },
        }),
    tell: async (_run, text) => {
      told.push(text);
    },
  });
  const project = mdb.repos.projects.create({
    slug: 'alpha',
    name: 'Alpha',
    config_overrides: {
      guards: { run: { dev: { api_calls: 5, tasks_created: 2 } }, ...((overrides.guards as object) ?? {}) },
    } as never,
  });
  const node = mdb.repos.nodes.create({ name: 'n1', arch: 'arm64' } as never);
  const run = mdb.repos.runs.create({
    project_id: project.id,
    mode: opts.mode ?? 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
    node_id: node.id,
  } as never) as Run;
  const principal = {
    via: 'token',
    ...(run.mode === 'controller'
      ? { scope: `controller:${project.id}`, grant: { kind: 'controller', project: project.id } }
      : { scope: `run:${run.id}`, grant: { kind: 'run', run: run.id, project: project.id } }),
    token: { id: 'tok', name: `run ${run.id}` },
  } as unknown as Principal;
  const call = (op = 'listTasks', body?: unknown) => {
    try {
      guards.check(principal, op, op === 'listTasks' ? 'GET' : 'POST', '/x', body);
      return null;
    } catch (err) {
      return err as HttpError;
    }
  };
  const card = () => mdb.repos.inbox.byDedupKey(guardHoldKey(run.id)) as InboxItem;
  const stamps = () => (mdb.repos.runs.get(run.id) as Run).stamps;
  const flush = () => new Promise((r) => setImmediate(r));
  const close = () => {
    off();
    mdb.close();
  };
  return {
    mdb,
    guards,
    run,
    call,
    card,
    stamps,
    stops,
    asked,
    told,
    flush,
    close,
    advance: (ms: number) => (t += ms),
  };
}

describe('guard holds (VM-1763)', () => {
  it('api_calls hit → paused, every call refused, the controller is asked; raise → the run goes on', async () => {
    const s = setup();
    try {
      for (let i = 0; i < 5; i++) expect(s.call()).toBeNull();
      const err = s.call();
      expect(err?.statusCode).toBe(429);
      expect(err?.details).toMatchObject({ guard: 'api_calls', paused: true, stopped: false, limit: 5 });
      expect(err?.message).toContain('run paused at its api_calls guard');
      expect(s.stamps().guard_hold).toMatchObject({ guard: 'api_calls', limit: 5, who: 'controller', max: 10 });
      expect(s.stops).toEqual([]); // not stopped
      // Every call waits while paused.
      expect(s.call()?.details).toMatchObject({ paused: true });
      await s.flush();
      expect(s.asked).toHaveLength(1);
      expect(s.asked[0]!.text).toContain(`vibem guard decide ${s.run.id} raise <n>`);
      expect(s.asked[0]!.item).toBe(s.card().id);
      expect(s.told[0]).toContain('paused');
      expect(s.card()).toMatchObject({ type: 'health', status: 'open', urgency: 'low' });

      // Above the controller's bound (2× under normal) → 409; at or below the limit → 409.
      expect(() =>
        s.guards.decide(s.run.id, { decision: 'raise', to: 11, reason: 'busy' }, 'controller:p', 'controller'),
      ).toThrow(/at most 10/);
      expect(() =>
        s.guards.decide(s.run.id, { decision: 'raise', to: 5, reason: 'busy' }, 'controller:p', 'controller'),
      ).toThrow(/above the current limit/);
      const r = s.guards.decide(
        s.run.id,
        { decision: 'raise', to: 8, reason: 'a big refactor' },
        'controller:p',
        'controller',
      );
      expect(r).toEqual({ run_id: s.run.id, guard: 'api_calls', decision: 'raise', from: 5, to: 8 });
      expect(s.stamps().guard_hold).toBeUndefined();
      expect(s.stamps().guard_decisions).toEqual([expect.objectContaining({ decision: 'raise', from: 5, to: 8 })]);
      // The card shows the outcome.
      expect(s.card().status).toBe('resolved');
      expect(s.card().title).toContain('raised 5 → 8 by the Controller');
      await s.flush();
      expect(s.told.at(-1)).toContain('raised 5 → 8');
      // The run goes on up to its new limit (calls refused while paused do not count).
      for (let i = 0; i < 3; i++) expect(s.call()).toBeNull();
      // Raised once: the next hit stops the run as before (a soft stop), no second hold.
      expect(s.call()?.details).toMatchObject({ stopped: true });
      expect(s.stops).toHaveLength(1);
      expect(s.stamps().guard_hold).toBeUndefined();
    } finally {
      s.close();
    }
  });

  it('end → a clean end through the soft stop (handoff and push), the card says who ended it', async () => {
    const s = setup();
    try {
      for (let i = 0; i < 6; i++) s.call();
      s.guards.decide(s.run.id, { decision: 'end', reason: 'looping on task list' }, 'controller:p', 'controller');
      await s.flush();
      expect(s.stops).toEqual([{ run: s.run.id, why: expect.stringContaining('ended cleanly by the Controller') }]);
      expect(s.card().title).toContain('ended cleanly by the Controller: looping on task list');
      // Winding down: plain calls for the handoff and summary pass (VM-1656).
      expect(s.call()).toBeNull();
      expect(s.stamps().guard_decisions?.[0]).toMatchObject({ decision: 'end', by: 'controller:p' });
      expect(() =>
        s.guards.decide(s.run.id, { decision: 'end', reason: 'again' }, 'controller:p', 'controller'),
      ).toThrow(/not paused/);
    } finally {
      s.close();
    }
  });

  it('unanswered within the timeout → a clean end (soft stop), never a hard kill', async () => {
    const s = setup();
    try {
      for (let i = 0; i < 6; i++) s.call();
      s.advance(GUARD_HOLD_MS - 1000);
      expect(s.guards.expireHolds()).toBe(0);
      s.advance(2000);
      expect(s.guards.expireHolds()).toBe(1);
      await s.flush();
      expect(s.stops).toEqual([{ run: s.run.id, why: expect.stringContaining('no answer from its Controller') }]);
      expect((s.mdb.repos.runs.get(s.run.id) as Run).status).toBe('running'); // the soft stop ends it, not a kill
      expect(s.stamps().guard_decisions?.[0]).toMatchObject({ decision: 'timeout', by: 'system' });
      expect(s.card().title).toContain('ended cleanly: no answer');
      expect(s.guards.expireHolds()).toBe(0);
    } finally {
      s.close();
    }
  });

  it('a creating guard pauses only its kind; other calls go on', () => {
    const s = setup({ guards: { run: { dev: { api_calls: 100, tasks_created: 2 } } } });
    try {
      expect(s.call('createTask')).toBeNull();
      expect(s.call('createTask')).toBeNull();
      const err = s.call('createTask');
      expect(err?.details).toMatchObject({ guard: 'tasks_created', paused: true });
      expect(s.call()).toBeNull(); // a plain call passes
      expect(s.call('createTask')?.details).toMatchObject({ paused: true });
      s.guards.decide(s.run.id, { decision: 'raise', to: 4, reason: 'many findings' }, 'controller:p', 'controller');
      expect(s.call('createTask')).toBeNull();
    } finally {
      s.close();
    }
  });

  it('refused calls while paused count toward guards.stop_after_refusals: the loop stops the run (VM-1951)', async () => {
    const s = setup({ guards: { run: { dev: { api_calls: 100, tasks_created: 2 } }, stop_after_refusals: 3 } });
    try {
      expect(s.call('createTask')).toBeNull();
      expect(s.call('createTask')).toBeNull();
      expect(s.call('createTask')?.details).toMatchObject({ paused: true }); // refused 1: the pause
      expect(s.call()).toBeNull(); // plain calls neither refuse nor break the streak
      expect(s.call('createTask')?.details).toMatchObject({ paused: true }); // refused 2
      const err = s.call('createTask'); // refused 3: the loop
      expect(err?.details).toMatchObject({ guard: 'tasks_created', stopped: true, refused: 3 });
      await s.flush();
      expect(s.stops).toEqual([
        {
          run: s.run.id,
          why: '3 refused calls in a row past the tasks_created guard (limit 2, guards.stop_after_refusals)',
        },
      ]);
      // The hold is settled (no timeout later) and its card shows the outcome.
      expect(s.stamps().guard_hold).toBeUndefined();
      expect(s.stamps().guard_decisions).toEqual([
        expect.objectContaining({ guard: 'tasks_created', decision: 'end', by: 'system' }),
      ]);
      expect(s.card()).toMatchObject({ status: 'resolved' });
      expect(s.card().title).toContain('3 refused calls in a row');
    } finally {
      s.close();
    }
  });

  it('a refusal that completes the loop stops the run instead of pausing it (VM-1951)', async () => {
    const s = setup({ guards: { run: { dev: { api_calls: 100, tasks_created: 2 } }, stop_after_refusals: 1 } });
    try {
      expect(s.call('createTask')).toBeNull();
      expect(s.call('createTask')).toBeNull();
      expect(s.call('createTask')?.details).toMatchObject({ stopped: true, refused: 1 });
      await s.flush();
      expect(s.stops.map((x) => x.why)).toEqual([
        '1 refused calls in a row past the tasks_created guard (limit 2, guards.stop_after_refusals)',
      ]);
      expect(s.stamps().guard_hold).toBeUndefined();
      expect(s.asked).toEqual([]);
    } finally {
      s.close();
    }
  });

  it('owner-only under guards.level strict: the controller gets 403, the owner decides on the card', async () => {
    const s = setup({ guards: { level: 'strict' } });
    try {
      for (let i = 0; i < 6; i++) s.call();
      await s.flush();
      expect(s.asked).toEqual([]); // not the controller's
      expect(s.stamps().guard_hold).toMatchObject({ who: 'owner', max: 50 });
      expect(s.card()).toMatchObject({ urgency: 'normal', options: [{ key: 'raise' }, { key: 'end' }] });
      expect(() => s.guards.decide(s.run.id, { decision: 'end', reason: 'no' }, 'controller:p', 'controller')).toThrow(
        HttpError,
      );
      // The owner answers the card: Raise = twice the limit.
      s.guards.ownerAnswered({ ...s.card(), answer: { option: 'raise', text: null } });
      expect(s.stamps().guard_decisions?.[0]).toMatchObject({ decision: 'raise', from: 5, to: 10, by: 'owner' });
      expect(s.card().title).toContain('raised 5 → 10 by the owner');
    } finally {
      s.close();
    }
  });

  it('without a controller to ask the hold goes to the owner; a run that ends while paused closes its card', () => {
    const s = setup({}, { asker: false });
    try {
      for (let i = 0; i < 6; i++) s.call();
      expect(s.stamps().guard_hold?.who).toBe('owner');
      const ended = s.mdb.repos.runs.update(s.run.id, { status: 'stopped' }) as Run;
      s.guards.onEvent({ type: 'run.ended', data: { run: ended } });
      expect(s.stamps().guard_hold).toBeUndefined();
      expect(s.card()).toMatchObject({ status: 'resolved' });
      expect(s.card().title).toContain('the run ended (stopped) before a decision');
    } finally {
      s.close();
    }
  });

  it('stop_after_refusals still stops a loop of creating calls refused during the hold (VM-1951)', async () => {
    const s = setup({ guards: { run: { dev: { api_calls: 100, tasks_created: 2 } }, stop_after_refusals: 3 } });
    try {
      expect(s.call('createTask')).toBeNull();
      expect(s.call('createTask')).toBeNull();
      expect(s.call('createTask')?.details).toMatchObject({ paused: true }); // 1st refusal: the hold
      expect(s.call('createTask')?.details).toMatchObject({ paused: true }); // 2nd
      expect(s.call('listTasks')).toBeNull(); // other calls go on and keep the streak
      expect(s.call('createTask')?.details).toMatchObject({ stopped: true, refused: 3 }); // 3rd: a loop
      await s.flush();
      expect(s.stops).toEqual([
        {
          run: s.run.id,
          why: '3 refused calls in a row past the tasks_created guard (limit 2, guards.stop_after_refusals)',
        },
      ]);
    } finally {
      s.close();
    }
  });

  it('another guard stopping the run ends a pending hold: card closed, a late raise refused, no resume (VM-1969)', async () => {
    const s = setup();
    try {
      s.call('createTask');
      s.call('createTask');
      expect(s.call('createTask')?.details).toMatchObject({ paused: true, guard: 'tasks_created' });
      expect(s.card().status).toBe('open');
      s.call();
      s.call();
      expect(s.call()?.details).toMatchObject({ guard: 'api_calls', stopped: true });
      await s.flush();
      expect(s.stops).toEqual([{ run: s.run.id, why: 'api_calls guard exceeded (limit 5)' }]); // one stop, not two
      expect(s.stamps().guard_hold).toBeUndefined();
      expect(s.stamps().guard_decisions).toEqual([
        expect.objectContaining({ guard: 'tasks_created', decision: 'end', by: 'system', to: null }),
      ]);
      expect(s.card()).toMatchObject({ status: 'resolved' });
      expect(s.card().title).toContain('the run was stopped: api_calls guard exceeded (limit 5)');
      // A late raise (the controller or the owner's card) is refused and tells the session nothing.
      const told = s.told.length;
      expect(() =>
        s.guards.decide(s.run.id, { decision: 'raise', to: 4, reason: 'continue' }, 'owner', 'owner'),
      ).toThrow(/not paused at a guard/);
      s.guards.ownerAnswered({ ...s.card(), answer: { option: 'raise', text: null } });
      await s.flush();
      expect(s.told.slice(told).join('\n')).not.toContain('go on');
      expect(s.call('createTask')?.details).toMatchObject({ stopped: true });
    } finally {
      s.close();
    }
  });

  it('a hold of a run being soft-stopped otherwise refuses a raise and ends on the next tick (VM-1969)', async () => {
    const s = setup();
    try {
      for (let i = 0; i < 6; i++) s.call();
      expect(s.stamps().guard_hold).toBeDefined();
      const softStop = {
        kind: 'owner',
        actor: 'owner',
        reason: 'owner',
        at: '2026-12-14T10:00:00Z',
        until: '2026-12-14T10:02:00Z',
      };
      s.mdb.repos.runs.update(s.run.id, { stamps: { soft_stop: softStop } } as never);
      expect(() =>
        s.guards.decide(s.run.id, { decision: 'raise', to: 8, reason: 'continue' }, 'controller:p', 'controller'),
      ).toThrow(/the run is stopping/);
      expect(s.stamps().guard_hold).toBeUndefined();
      expect(s.card()).toMatchObject({ status: 'resolved' });
      await s.flush();
      expect(s.told.join('\n')).not.toContain('go on');
      expect(s.stops).toEqual([]); // the owner's stop is under way: no second one

      // The tick ends a hold whose run is stopping without waiting for its deadline.
      const t = setup();
      try {
        for (let i = 0; i < 6; i++) t.call();
        t.mdb.repos.runs.update(t.run.id, { stamps: { soft_stop: softStop } } as never);
        expect(t.guards.expireHolds()).toBe(1);
        expect(t.stamps().guard_hold).toBeUndefined();
        expect(t.card()).toMatchObject({ status: 'resolved' });
        await t.flush();
        expect(t.stops).toEqual([]);
      } finally {
        t.close();
      }
    } finally {
      s.close();
    }
  });
});
