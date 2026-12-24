/**
 * Schedules (task 104): cron-like recurring actions in the owner's timezone — the tick fires due schedules once
 * (missed fires collapse into one catch-up), runs the action as `schedule:<id>`, publishes `schedule.fired`/`failed`,
 * keeps one failure item per schedule, skips trashed/archived projects; the API confines controllers to their project
 * and keeps global schedules owner-only.
 */
import { ScheduleAction, type Schedule } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { EventBus } from '../src/events/index.js';
import { ScheduleService } from '../src/schedules/service.js';
import { memoryDb } from './db.js';

let db: MasterDatabase;
let t: number;

function fakeActions() {
  const calls: string[] = [];
  const failures: string[] = [];
  let resolved = 0;
  let fail: string | null = null;
  return {
    calls,
    failures,
    resolved: () => resolved,
    failWith: (m: string | null) => (fail = m),
    actions: {
      createTask: (projectId: string, input: { title: string }, actor: string) => {
        if (fail) throw new Error(fail);
        calls.push(`task ${projectId} ${input.title} by ${actor}`);
        return { id: 'task1', key: 'T-9' };
      },
      createInbox: (projectId: string | null, input: { title: string }, actor: string) => {
        calls.push(`inbox ${projectId ?? 'global'} ${input.title} by ${actor}`);
        return { id: 'item1' };
      },
      startRun: (projectId: string, input: { mode?: string }) => {
        calls.push(`run ${projectId} ${input.mode ?? 'auto'}`);
        return Promise.resolve({ id: 'run1' });
      },
      reportFailure: (_p: string | null, input: { name: string; label?: string }, actor: string) => {
        failures.push(`${input.label} ${input.name} by ${actor}`);
        return { id: 'f1', count: failures.length };
      },
      resolveFailure: () => {
        resolved++;
        return 1;
      },
    },
  };
}

beforeEach(() => {
  t = Date.parse('2026-11-27T10:00:00.000Z');
  db = memoryDb();
  db.repos.config.put({ schedule: { timezone: 'UTC' } });
});
afterEach(() => db.close());

describe('ScheduleService (task 104)', () => {
  const setup = () => {
    const fake = fakeActions();
    const events = new EventBus({ repos: db.repos });
    const service = new ScheduleService({ repos: db.repos, actions: fake.actions, events, now: () => t });
    const project = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
    return { fake, service, project };
  };
  const owner = { actor: 'owner', project: null };

  it('fires at the cron time once, as schedule:<id>, and moves to the next time', async () => {
    const { fake, service, project } = setup();
    const s = service.create(
      { project: 'shop', name: 'nightly test', cron: '0 3 * * *', action: { kind: 'start_run', mode: 'test' } },
      owner,
    );
    expect(s.next_run_at).toBe('2026-11-28T03:00:00.000Z');
    expect(await service.tick()).toBe(0);
    t = Date.parse('2026-11-28T03:00:10.000Z');
    expect(await service.tick()).toBe(1);
    expect(await service.tick()).toBe(0);
    expect(fake.calls).toEqual([`run ${project.id} test`]);
    const after = db.repos.schedules.get(s.id)!;
    expect(after).toMatchObject({
      last_run_at: '2026-11-28T03:00:10.000Z',
      last_status: 'succeeded',
      last_error: null,
      next_run_at: '2026-11-29T03:00:00.000Z',
    });
    const fired = db.repos.events.list({ types: ['schedule.fired'] });
    expect(fired).toHaveLength(1);
    expect(fired[0]).toMatchObject({ actor: `schedule:${s.id}`, project_id: project.id });
    expect(fired[0]!.summary).toContain('schedule nightly test: run');
    // Missed fires (master down for three days) collapse into one catch-up fire.
    t = Date.parse('2026-12-02T12:00:00.000Z');
    expect(await service.tick()).toBe(1);
    expect(db.repos.schedules.get(s.id)!.next_run_at).toBe('2026-12-03T03:00:00.000Z');
  });

  it('a fire, Run now and a moved next fire keep the version, so an open edit still saves (VM-2578)', async () => {
    const { fake, service } = setup();
    const s = service.create(
      { project: 'shop', name: 'often', cron: '*/5 * * * *', action: { kind: 'create_task', title: 'x' } },
      owner,
    );
    t += 5 * 60_000;
    expect(await service.tick()).toBe(1);
    fake.failWith('no');
    const ran = await service.runNow(s.id, owner);
    expect(ran).toMatchObject({ last_status: 'failed', version: s.version });
    expect(ran.next_run_at).not.toBe(s.next_run_at);
    const saved = service.patch(s.id, { name: 'often 2' }, [s.version], owner);
    expect(saved).toMatchObject({ name: 'often 2', last_status: 'failed', version: s.version + 1 });
    // Another edit is still a conflict.
    expect(() => service.patch(s.id, { name: 'often 3' }, [s.version], owner)).toThrow(/stale version/i);
  });

  // Task 459: app.ts onReady runs recompute() before the first tick(); a past-due next fire must survive it.
  it('a master restart (recompute, then tick) still fires one catch-up (task 459)', async () => {
    const { fake, service } = setup();
    service.create(
      { project: 'shop', name: 'nightly', cron: '0 3 * * *', action: { kind: 'start_run', mode: 'test' } },
      owner,
    );
    // The master was down from before the 03:00 fire until three days later.
    t = Date.parse('2026-12-01T12:00:00.000Z');
    service.recompute();
    expect(await service.tick()).toBe(1);
    expect(fake.calls).toHaveLength(1);
    expect(db.repos.schedules.list()[0]!.next_run_at).toBe('2026-12-02T03:00:00.000Z');
    service.recompute();
    expect(await service.tick()).toBe(0);
  });

  it("evaluates the expression in the owner's timezone and recomputes on a change", () => {
    const { service } = setup();
    const s = service.create({ project: 'shop', name: 'n', cron: '0 9 * * *', action: { kind: 'event' } }, owner);
    expect(s.next_run_at).toBe('2026-11-28T09:00:00.000Z');
    db.repos.config.put({ schedule: { timezone: 'Asia/Tokyo' } });
    service.recompute();
    expect(db.repos.schedules.get(s.id)!.next_run_at).toBe('2026-11-28T00:00:00.000Z');
  });

  it('a new timezone moves regular fires but not an earlier postponed one (VM-2298)', () => {
    const { service } = setup();
    const add = (name: string) =>
      service.create({ project: 'shop', name, cron: '0 9 * * mon', action: { kind: 'event' } }, owner);
    const regular = add('regular');
    const postponed = add('postponed');
    const later = new Date(t + 24 * 3_600_000).toISOString();
    db.repos.schedules.update(postponed.id, { next_run_at: later });
    db.repos.config.put({ schedule: { timezone: 'America/New_York' } });
    service.recompute();
    // 09:00 in New York is later than 09:00 UTC: the stored regular time is earlier, but no postponed one.
    const moved = db.repos.schedules.get(regular.id)!.next_run_at!;
    expect(Date.parse(moved) - Date.parse(regular.next_run_at!)).toBe(5 * 3_600_000);
    expect(db.repos.schedules.get(postponed.id)!.next_run_at).toBe(later);
  });

  it('a failure is recorded, published and reported once per schedule; the next success resolves it', async () => {
    const { fake, service } = setup();
    const s = service.create(
      { project: 'shop', name: 'deps', cron: '0 6 * * mon', action: { kind: 'create_task', title: 'Update deps' } },
      owner,
    );
    fake.failWith('boom');
    await service.runNow(s.id, owner);
    expect(db.repos.schedules.get(s.id)).toMatchObject({ last_status: 'failed', last_error: 'boom' });
    expect(fake.failures).toEqual([`Schedule deps by schedule:${s.id}`]);
    expect(db.repos.events.list({ types: ['schedule.failed'] })).toHaveLength(1);
    fake.failWith(null);
    // Run now keeps the regular next fire.
    const next = db.repos.schedules.get(s.id)!.next_run_at;
    await service.runNow(s.id, owner);
    expect(db.repos.schedules.get(s.id)).toMatchObject({ last_status: 'succeeded', next_run_at: next });
    expect(fake.resolved()).toBe(1);
  });

  it('skips done, archived or trashed projects; disabled schedules have no next fire', async () => {
    const { fake, service, project } = setup();
    const s = service.create(
      { project: 'shop', name: 'n', cron: '* * * * *', action: { kind: 'create_task', title: 'x' } },
      owner,
    );
    db.repos.projects.update(project.id, { status: 'archived' });
    t += 120_000;
    await service.tick();
    expect(fake.calls).toEqual([]);
    expect(db.repos.schedules.get(s.id)).toMatchObject({
      last_status: 'skipped',
      last_error: 'the project is archived',
    });
    db.repos.projects.update(project.id, { status: 'done' });
    t += 120_000;
    await service.tick();
    expect(fake.calls).toEqual([]);
    expect(db.repos.schedules.get(s.id)).toMatchObject({ last_status: 'skipped', last_error: 'the project is done' });
    const off = service.patch(s.id, { enabled: false }, undefined, owner);
    expect(off.next_run_at).toBeNull();
    expect(service.patch(s.id, { enabled: true, cron: '@daily' }, undefined, owner).next_run_at).toBe(
      '2026-11-28T00:00:00.000Z',
    );
  });

  it('names are unique per project and among global ones; a rename publishes schedule.renamed (task VM-103)', () => {
    const { service, project } = setup();
    const inbox = { kind: 'inbox' as const, title: 'Review' };
    const a = service.create({ project: 'shop', name: 'weekly', cron: '@weekly', action: inbox }, owner);
    service.create({ project: 'shop', name: 'daily', cron: '@daily', action: inbox }, owner);
    expect(() => service.create({ project: 'shop', name: 'weekly', cron: '@daily', action: inbox }, owner)).toThrow(
      /already a schedule named weekly/,
    );
    // Another scope may use the name.
    expect(service.create({ name: 'weekly', cron: '@weekly', action: inbox }, owner).project_id).toBeNull();
    expect(() => service.patch(a.id, { name: 'daily' }, undefined, owner)).toThrow(/already a schedule named daily/);
    expect(service.patch(a.id, { name: 'weekly review' }, undefined, owner).name).toBe('weekly review');
    service.patch(a.id, { name: 'weekly review', enabled: false }, undefined, owner); // same name: no rename
    const renamed = db.repos.events.list({ type: 'schedule.renamed' });
    expect(renamed).toHaveLength(1);
    expect(renamed[0]).toMatchObject({
      project_id: project.id,
      data: { schedule_id: a.id, from: 'weekly', name: 'weekly review' },
    });
  });

  it('project actions need a project; the deploy action is gone (VM-991)', () => {
    const { service } = setup();
    expect(() =>
      service.create({ name: 'g', cron: '@daily', action: { kind: 'create_task', title: 'x' } }, owner),
    ).toThrow(/belongs to a project/);
    expect(
      service.create({ name: 'g', cron: '@daily', action: { kind: 'inbox', title: 'Weekly review' } }, owner),
    ).toBeTruthy();
    expect(ScheduleAction.safeParse({ kind: 'deploy', environment: 'dev' }).success).toBe(false);
  });
});

describe('schedules API (task 104)', () => {
  let app: FastifyInstance;
  let owner: string;
  let ctlShop: string;
  let ctlOther: string;
  let ctlGlobal: string;

  beforeEach(async () => {
    const tokens = new TokenService({ repos: db.repos });
    const shop = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
    const other = db.repos.projects.create({ slug: 'other', name: 'Other' });
    owner = tokens.create({ scope: 'owner' }).secret;
    ctlShop = tokens.create({ scope: `controller:${shop.id}` }).secret;
    ctlOther = tokens.create({ scope: `controller:${other.id}` }).secret;
    ctlGlobal = tokens.create({ scope: 'controller:global' }).secret;
    app = await buildApp({
      env: loadEnv({ VIBEM_ROLE: 'master' }),
      logger: pino({ level: 'silent' }),
      db,
      tokens,
      now: () => t,
    });
    await app.ready();
  });
  afterEach(async () => {
    await app.close();
  });

  const call = async (method: string, url: string, token: string, payload?: object, headers = {}) => {
    const res = await app.inject({
      method: method as never,
      url: `/api/v1${url}`,
      headers: { authorization: `Bearer ${token}`, ...headers },
      ...(payload ? { payload } : {}),
    });
    return { status: res.statusCode, body: res.json() as Record<string, unknown> };
  };

  it('CRUD with validation; controllers confined to their project; global schedules owner-only', async () => {
    const body = { project: 'shop', name: 'nightly', cron: '0 3 * * *', action: { kind: 'start_run', mode: 'test' } };
    const bad = await call('POST', '/schedules', owner, { ...body, cron: '0 3 * *' });
    expect(bad.status).toBe(400);
    expect(JSON.stringify(bad.body)).toContain('5 fields');
    expect((await call('POST', '/schedules', owner, { ...body, action: { kind: 'shell' } })).status).toBe(400);

    const byCtl = await call('POST', '/schedules', ctlShop, body);
    expect(byCtl.status, JSON.stringify(byCtl.body)).toBe(201);
    const s = byCtl.body as unknown as Schedule;
    expect(s).toMatchObject({
      created_by: expect.stringMatching(/^controller:/),
      next_run_at: '2026-11-28T03:00:00.000Z',
    });
    // Another project's controller: 403 on create, list, read, change and run.
    expect((await call('POST', '/schedules', ctlOther, body)).status).toBe(403);
    expect((await call('GET', `/schedules/${s.id}`, ctlOther)).status).toBe(403);
    expect((await call('PATCH', `/schedules/${s.id}`, ctlOther, { enabled: false })).status).toBe(403);
    expect((await call('POST', `/schedules/${s.id}/run`, ctlOther)).status).toBe(403);
    expect((await call('GET', '/schedules?project=shop', ctlOther)).status).toBe(403);
    expect(((await call('GET', '/schedules', ctlOther)).body.items as unknown[]).length).toBe(0);
    expect(((await call('GET', '/schedules', ctlShop)).body.items as unknown[]).length).toBe(1);

    // Global schedules: owner only (also not the global controller).
    const global = { name: 'weekly review', cron: '0 9 * * mon', action: { kind: 'inbox', title: 'Weekly review' } };
    expect((await call('POST', '/schedules', ctlShop, global)).status).toBe(403);
    expect((await call('POST', '/schedules', ctlGlobal, global)).status).toBe(403);
    const g = await call('POST', '/schedules', owner, global);
    expect(g.status).toBe(201);
    expect((await call('GET', `/schedules/${(g.body as { id: string }).id}`, ctlShop)).status).toBe(403);
    expect(((await call('GET', '/schedules', owner)).body.items as unknown[]).length).toBe(2);

    // Change (If-Match), run now, delete.
    const stale = await call('PATCH', `/schedules/${s.id}`, ctlShop, { cron: '@hourly' }, { 'if-match': '"9"' });
    expect(stale.status).toBe(409);
    const changed = await call('PATCH', `/schedules/${s.id}`, ctlShop, { cron: '@hourly' });
    expect(changed.body).toMatchObject({ cron: '@hourly', next_run_at: '2026-11-27T11:00:00.000Z' });
    const ran = await call('POST', `/schedules/${s.id}/run`, owner);
    expect(ran.status).toBe(200);
    // No node here: the run cannot start, which is recorded, not thrown.
    expect(ran.body.last_status).toMatch(/succeeded|failed/);
    expect((await call('DELETE', `/schedules/${s.id}`, ctlShop)).status).toBe(200);
    expect((await call('GET', `/schedules/${s.id}`, owner)).status).toBe(404);
  });
  it('a scheduled runbook asks in the inbox; answering Skip through the API is recorded (task 457)', async () => {
    const rb = await call('POST', '/projects/shop/runbooks', owner, { name: 'Reboot', prompt: 'reboot the box' });
    expect(rb.status).toBe(201);
    const s = await call('POST', '/schedules', owner, {
      project: 'shop',
      name: 'weekly reboot',
      cron: '@weekly',
      action: { kind: 'runbook', runbook_id: rb.body.id },
    });
    expect(s.status, JSON.stringify(s.body)).toBe(201);
    expect((await call('POST', `/schedules/${s.body.id as string}/run`, owner)).status).toBe(200);
    const items = (await call('GET', '/inbox?project=shop&filter[status]=open', owner)).body.items as {
      id: string;
      title: string;
    }[];
    const ask = items.find((i) => i.title === 'Run runbook Reboot now?');
    expect(ask).toBeTruthy();
    expect((await call('POST', `/inbox/${ask!.id}/answer`, owner, { option: 'skip' })).status).toBe(200);
    for (let i = 0; i < 50 && db.repos.schedules.get(s.body.id as string)!.last_status !== 'skipped'; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(db.repos.schedules.get(s.body.id as string)).toMatchObject({ last_status: 'skipped' });
  });
});

describe('scheduled runbooks (task 457)', () => {
  const setup = (policy: 'ask' | 'auto') => {
    const fake = fakeActions();
    const events = new EventBus({ repos: db.repos });
    const project = db.repos.projects.create({ slug: 'tv', name: 'TV' });
    const rb = db.repos.runbooks.create({
      project_id: project.id,
      name: 'Debloat TV',
      prompt: 'adb {{ip}}',
      inputs: [{ name: 'ip' }],
      policy,
      created_by: 'owner',
    });
    const runs: string[] = [];
    const notes: string[] = [];
    const service = new ScheduleService({
      repos: db.repos,
      actions: fake.actions,
      events,
      now: () => t,
      runbooks: {
        get: (id) => db.repos.runbooks.get(id),
        run: async (id, inputs, actor) => {
          runs.push(`${id} ${JSON.stringify(inputs)} by ${actor}`);
          return { id: 'RUN1' };
        },
        ask: (projectId, input, actor) =>
          db.repos.inbox.create({
            project_id: projectId,
            type: 'question',
            title: input.title,
            context: input.context,
            options: input.options,
            created_by: actor,
          } as never),
        note: (itemId, text) => notes.push(`${itemId} ${text}`),
      },
    });
    const s = service.create(
      {
        project: 'tv',
        name: 'monthly',
        cron: '0 9 1 * *',
        action: { kind: 'runbook', runbook_id: rb.id, inputs: { ip: '10.0.0.5' } },
      },
      { actor: 'owner', project: null },
    );
    return { service, rb, s, runs, notes, project };
  };
  const answer = (
    item: { id: string; created_by: string; options: { key: string; label: string }[] },
    option: string,
  ) => ({
    ...item,
    answer: { option, text: null, by: 'owner', at: new Date(t).toISOString() },
  });

  it('asks first: one open question per schedule, a repeat fire notes it; Run starts the runbook', async () => {
    const { service, rb, s, runs, notes, project } = setup('ask');
    expect(s.next_run_at).toBe('2026-12-01T09:00:00.000Z');
    t = Date.parse('2026-12-01T09:00:30.000Z');
    await service.tick();
    const open = db.repos.inbox.list({ project_id: project.id, status: 'open' });
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({
      title: 'Run runbook Debloat TV now?',
      created_by: `schedule:${s.id}`,
      blocking: false,
    });
    expect(open[0]!.options.map((o) => o.key)).toEqual(['run', 'skip', 'snooze']);
    expect(open[0]!.context).toContain('- ip = 10.0.0.5');
    expect(runs).toEqual([]);
    await service.runNow(s.id, { actor: 'owner', project: null });
    expect(db.repos.inbox.list({ project_id: project.id, status: 'open' })).toHaveLength(1);
    expect(notes).toHaveLength(1);
    await service.onInboxAnswered(answer(open[0]!, 'run'));
    // The owner's Run now starts it by hand (VM-2019: it works in a paused project too).
    expect(runs).toEqual([`${rb.id} {"ip":"10.0.0.5"} by owner`]);
    expect(db.repos.schedules.get(s.id)!.last_status).toBe('succeeded');
  });

  it('Skip records the skip; Snooze asks again in 24 h, then the cron cadence resumes', async () => {
    const { service, s, runs, project } = setup('ask');
    await service.runNow(s.id, { actor: 'owner', project: null });
    const item = db.repos.inbox.list({ project_id: project.id, status: 'open' })[0]!;
    await service.onInboxAnswered(answer(item, 'skip'));
    expect(db.repos.schedules.get(s.id)).toMatchObject({ last_status: 'skipped', last_error: 'skipped by owner' });
    await service.onInboxAnswered(answer(item, 'snooze'));
    expect(db.repos.schedules.get(s.id)!.next_run_at).toBe('2026-11-28T10:00:00.000Z');
    expect(runs).toEqual([]);
    // Unrelated answers are ignored.
    await service.onInboxAnswered({ ...answer(item, 'run'), created_by: 'owner' });
    expect(runs).toEqual([]);
  });

  it('auto runs at once; a runbook of another project is refused', async () => {
    const { service, s, runs, project } = setup('auto');
    await service.runNow(s.id, { actor: 'owner', project: null });
    expect(runs).toHaveLength(1);
    expect(db.repos.inbox.list({ project_id: project.id, status: 'open' })).toHaveLength(0);
    const other = db.repos.projects.create({ slug: 'other', name: 'Other' });
    const foreign = db.repos.runbooks.create({ project_id: other.id, name: 'x', prompt: 'y', created_by: 'owner' });
    expect(() =>
      service.create(
        { project: 'tv', name: 'f', cron: '@daily', action: { kind: 'runbook', runbook_id: foreign.id } },
        { actor: 'owner', project: null },
      ),
    ).toThrow(/no such runbook/);
  });

  it('inputs are checked on create and patch like a run; a changed runbook fails the fire visibly (task 460)', async () => {
    const { service, rb, s, runs, notes, project } = setup('ask');
    const owner = { actor: 'owner', project: null };
    const add = (inputs: Record<string, string>) =>
      service.create(
        { project: 'tv', name: 'x', cron: '@daily', action: { kind: 'runbook', runbook_id: rb.id, inputs } },
        owner,
      );
    expect(() => add({ ip: '1', foo: '1' })).toThrow(
      expect.objectContaining({ statusCode: 400, message: 'unknown input: foo' }),
    );
    expect(() => add({})).toThrow(expect.objectContaining({ statusCode: 400, message: 'input ip is required' }));
    expect(() =>
      service.patch(s.id, { action: { kind: 'runbook', runbook_id: rb.id, inputs: { foo: '1' } } }, undefined, owner),
    ).toThrow(/unknown input: foo/);
    // The runbook gains a required input after the schedule was saved: the fire fails instead of asking.
    db.repos.runbooks.update(rb.id, { inputs: [{ name: 'ip' }, { name: 'serial' }] });
    await service.runNow(s.id, owner);
    expect(db.repos.schedules.get(s.id)).toMatchObject({
      last_status: 'failed',
      last_error: 'input serial is required',
    });
    expect(db.repos.inbox.list({ project_id: project.id, status: 'open' }).map((i) => i.title)).not.toContain(
      'Run runbook Debloat TV now?',
    );
    expect(runs).toEqual([]);
    expect(notes).toEqual([]);
  });

  it('a Run answer that cannot start says why in the item thread (task 460)', async () => {
    const { service, s, notes, project } = setup('ask');
    await service.runNow(s.id, { actor: 'owner', project: null });
    const item = db.repos.inbox.list({ project_id: project.id, status: 'open' })[0]!;
    const failing = new ScheduleService({
      repos: db.repos,
      actions: fakeActions().actions,
      now: () => t,
      runbooks: {
        get: (id) => db.repos.runbooks.get(id),
        run: async () => {
          throw new Error('input serial is required');
        },
        ask: () => ({ id: 'x' }),
        note: (itemId, text) => notes.push(`${itemId} ${text}`),
      },
    });
    await failing.onInboxAnswered(answer(item, 'run'));
    expect(notes).toEqual([`${item.id} Runbook start failed: input serial is required`]);
    expect(db.repos.schedules.get(s.id)).toMatchObject({
      last_status: 'failed',
      last_error: 'input serial is required',
    });
  });
});
