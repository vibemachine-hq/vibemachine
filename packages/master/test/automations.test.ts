// Automations (task 159, SPEC §17.11): rule matching and templates, the four actions, once per event, failures in the
// inbox, the loop guards (automation-caused events, max_per_hour), signed webhooks, and the API + outbox wiring.
import { createHmac } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ActivityEvent, Automation, AutomationExecution } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import { AutomationService, fillTemplate, whenMatches, contextOf } from '../src/automations/index.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { EventBus } from '../src/events/index.js';
import { memoryDb } from './db.js';
import { freeTestPort } from './ports.js';

let db: MasterDatabase;
let t: number;

const row = (over: Partial<ActivityEvent> = {}): ActivityEvent =>
  ({
    id: '01JEVENT00000000000000000' + String(over.seq ?? 1).padStart(1, '0'),
    seq: 1,
    ts: new Date(t).toISOString(),
    type: 'task.updated',
    project_id: null,
    actor: 'owner',
    summary: 'T-1: review → done (approve)',
    data: { task: { id: 'x', key: 'T-1', title: 'Login' }, action: 'approve', from: 'review', to: 'done' },
    ...over,
  }) as ActivityEvent;

function fakeActions() {
  const calls: string[] = [];
  let fail: string | null = null;
  return {
    calls,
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
    },
  };
}

beforeEach(() => {
  t = Date.parse('2026-11-27T10:00:00.000Z');
  db = memoryDb();
});
afterEach(() => db.close());

describe('rule matching and templates', () => {
  it('matches event types/prefixes and every condition (scalar or any-of)', () => {
    const ctx = contextOf(row());
    expect(whenMatches({ events: ['task'] }, ctx)).toBe(true);
    expect(whenMatches({ events: ['task.updated'], if: { 'data.to': 'done' } }, ctx)).toBe(true);
    expect(whenMatches({ events: ['task.updated'], if: { 'data.to': ['ready', 'done'], actor: 'owner' } }, ctx)).toBe(
      true,
    );
    expect(whenMatches({ events: ['task.updated'], if: { 'data.to': 'ready' } }, ctx)).toBe(false);
    expect(whenMatches({ events: ['run.ended'] }, ctx)).toBe(false);
    expect(whenMatches({ events: ['tas'] }, ctx)).toBe(false); // a prefix is a whole segment
    // A missing path equals null.
    expect(whenMatches({ events: ['task'], if: { 'data.nope': null } }, ctx)).toBe(true);
  });

  it('fills {{path}} placeholders from the event', () => {
    const ctx = contextOf(row());
    expect(fillTemplate('Follow up {{data.task.key}} ({{ data.to }}) {{data.missing}}by {{actor}}', ctx)).toBe(
      'Follow up T-1 (done) by owner',
    );
  });
});

describe('AutomationService', () => {
  const setup = () => {
    const fake = fakeActions();
    const service = new AutomationService({ repos: db.repos, actions: fake.actions, now: () => t });
    const project = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
    return { fake, service, project };
  };
  const rule = (service: AutomationService, over: Partial<Parameters<AutomationService['create']>[0]> = {}) =>
    service.create(
      {
        name: 'follow up',
        when: { events: ['task.updated'], if: { 'data.to': 'done' } },
        then: { kind: 'create_task', title: 'Follow up {{data.task.key}}' },
        ...over,
      },
      'owner',
    );
  const executions = (a: Automation): AutomationExecution[] => db.repos.automations.executions(a.id);

  it('a rename publishes automation.renamed (task VM-103)', () => {
    const fake = fakeActions();
    const service = new AutomationService({
      repos: db.repos,
      actions: fake.actions,
      events: new EventBus({ repos: db.repos }),
      now: () => t,
    });
    const a = rule(service);
    service.patch(a.id, { enabled: false }, undefined, 'owner');
    expect(service.patch(a.id, { name: 'follow-up task' }, undefined, 'owner').name).toBe('follow-up task');
    const renamed = db.repos.events.list({ type: 'automation.renamed' });
    expect(renamed).toHaveLength(1);
    expect(renamed[0]).toMatchObject({ data: { automation_id: a.id, from: 'follow up', name: 'follow-up task' } });
  });

  it('template deploy-dev (VM-27): deploys the environment once per run.integrated, failures go to the inbox', async () => {
    const fake = fakeActions();
    const deploys: string[] = [];
    let busy = false;
    const service = new AutomationService({
      repos: db.repos,
      actions: {
        ...fake.actions,
        deploy: (projectId: string, environment: string, actor: string) => {
          if (busy) throw new Error('environment dev has a deployment running');
          deploys.push(`${projectId} ${environment} by ${actor}`);
          return { deployment_id: 'D1', status: 'queued' };
        },
      },
      now: () => t,
    });
    const project = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
    // The environment must exist (checked like any deploy rule).
    expect(() => service.createFromTemplate({ template: 'deploy-dev', project: 'shop' }, 'owner')).toThrow();
    db.repos.environments.create({ project_id: project.id, name: 'dev', deploy: { kind: 'script', command: 'x' } });
    const a = service.createFromTemplate({ template: 'deploy-dev', project: 'shop' }, 'owner');
    expect(a).toMatchObject({
      name: 'deploy dev after merges',
      project_id: project.id,
      when: { events: ['run.integrated'] },
      then: { kind: 'deploy', environment: 'dev' },
      max_per_hour: 12,
    });
    const integrated = (seq: number) =>
      row({
        seq,
        type: 'run.integrated',
        project_id: project.id,
        data: { mode: 'dev', repos: [{ repo: 'app', base: 'main', status: 'merged' }] } as never,
      });
    await service.onEvent(integrated(10));
    await service.onEvent(integrated(10)); // redelivery
    await service.onEvent(row({ seq: 11, type: 'run.merged', project_id: project.id })); // per-repo events: no
    expect(deploys).toEqual([`${project.id} dev by automation:${a.id}`]);
    expect(executions(a)).toEqual([
      expect.objectContaining({
        event_seq: 10,
        status: 'succeeded',
        result: { deployment_id: 'D1', status: 'queued' },
      }),
    ]);
    busy = true;
    await service.onEvent(integrated(12));
    expect(executions(a)[0]).toMatchObject({ event_seq: 12, status: 'failed' });
    expect(fake.calls).toEqual([`inbox ${project.id} Automation deploy dev after merges failed by automation:${a.id}`]);
  });

  it('runs the action once per event, logs it, and only for its project', async () => {
    const { fake, service, project } = setup();
    const a = rule(service, { project: 'shop' });
    await service.onEvent(row({ seq: 5, project_id: project.id }));
    await service.onEvent(row({ seq: 5, project_id: project.id })); // redelivery
    await service.onEvent(row({ seq: 6, project_id: null })); // not the rule's project
    await service.onEvent(row({ seq: 7, project_id: project.id, data: { to: 'ready' } as never }));
    expect(fake.calls).toEqual([`task ${project.id} Follow up T-1 by automation:${a.id}`]);
    expect(executions(a)).toEqual([
      expect.objectContaining({ event_seq: 5, status: 'succeeded', result: { task_id: 'task1', task_key: 'T-9' } }),
    ]);
  });

  it('global rules act in the event project; project-less actions fail into the inbox', async () => {
    const { fake, service, project } = setup();
    const a = rule(service);
    await service.onEvent(row({ seq: 1, project_id: project.id }));
    await service.onEvent(row({ seq: 2, project_id: null }));
    expect(fake.calls[0]).toBe(`task ${project.id} Follow up T-1 by automation:${a.id}`);
    expect(fake.calls[1]).toBe(`inbox global Automation follow up failed by automation:${a.id}`);
    expect(executions(a)[0]).toMatchObject({
      event_seq: 2,
      status: 'failed',
      error: expect.stringMatching(/needs a project/),
    });
  });

  it('a failing action is logged and reported; disabled rules do nothing', async () => {
    const { fake, service, project } = setup();
    const a = rule(service, { project: project.id });
    fake.failWith('boom');
    await service.onEvent(row({ seq: 3, project_id: project.id }));
    expect(executions(a)[0]).toMatchObject({ status: 'failed', error: 'boom' });
    expect(fake.calls).toEqual([`inbox ${project.id} Automation follow up failed by automation:${a.id}`]);
    service.patch(a.id, { enabled: false }, undefined, 'owner');
    fake.failWith(null);
    await service.onEvent(row({ seq: 4, project_id: project.id }));
    expect(fake.calls).toHaveLength(1);
  });

  it('never reacts to events caused by automations; max_per_hour skips and reports once', async () => {
    const { fake, service, project } = setup();
    const a = rule(service, { project: project.id, max_per_hour: 2, then: { kind: 'start_run', mode: 'test' } });
    await service.onEvent(row({ seq: 1, project_id: project.id, actor: `automation:${a.id}` }));
    await service.onEvent(row({ seq: 2, project_id: project.id, type: 'automation.executed' }));
    expect(fake.calls).toEqual([]);
    for (let seq = 10; seq < 15; seq++) await service.onEvent(row({ seq, project_id: project.id }));
    expect(fake.calls.filter((c) => c.startsWith('run'))).toHaveLength(2);
    expect(fake.calls.filter((c) => c.includes('paused by its limit'))).toHaveLength(1);
    expect(executions(a).map((e) => e.status)).toEqual(['skipped', 'skipped', 'skipped', 'succeeded', 'succeeded']);
    // An hour later the rule runs again.
    t += 3_600_001;
    await service.onEvent(row({ seq: 20, project_id: project.id }));
    expect(fake.calls.filter((c) => c.startsWith('run'))).toHaveLength(3);
  });

  it('webhooks POST the event signed with a vault secret; non-2xx fails', async () => {
    const got: { body: string; headers: Record<string, string | string[] | undefined> }[] = [];
    let status = 204;
    const server: Server = createServer((req, res) => {
      let body = '';
      req.on('data', (c: Buffer) => (body += c.toString()));
      req.on('end', () => {
        got.push({ body, headers: req.headers });
        res.statusCode = status;
        res.end(status === 204 ? '' : 'nope');
      });
    });
    const port = await freeTestPort();
    await new Promise<void>((r) => server.listen(port, '127.0.0.1', r));
    try {
      const fake = fakeActions();
      const service = new AutomationService({
        repos: db.repos,
        actions: fake.actions,
        vault: { reveal: (n) => (n === 'HOOK_KEY' ? 'k3y' : '') },
        now: () => t,
      });
      const a = service.create(
        {
          name: 'notify ci',
          when: { events: ['run.ended'] },
          then: { kind: 'webhook', url: `http://127.0.0.1:${port}/hook`, secret: 'HOOK_KEY' },
        },
        'owner',
      );
      await service.onEvent(row({ seq: 30, type: 'run.ended', data: { run: { id: 'r1' } } as never }));
      expect(got).toHaveLength(1);
      const sig = createHmac('sha256', 'k3y').update(got[0]!.body).digest('hex');
      expect(got[0]!.headers['x-vibemachine-signature']).toBe(`sha256=${sig}`);
      expect(JSON.parse(got[0]!.body)).toMatchObject({
        automation: { id: a.id, name: 'notify ci' },
        event: { seq: 30, type: 'run.ended', data: { run: { id: 'r1' } } },
      });
      status = 500;
      await service.onEvent(row({ seq: 31, type: 'run.ended' }));
      expect(db.repos.automations.executions(a.id)[0]).toMatchObject({
        status: 'failed',
        error: 'webhook answered HTTP 500: nope',
      });
    } finally {
      await new Promise((r) => server.close(r));
    }
  });
});

describe('automations API + outbox (task 159)', () => {
  let app: FastifyInstance;
  let dir: string;
  let owner: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'vibem-automations-'));
    const tokens = new TokenService({ repos: db.repos });
    owner = tokens.create({ scope: 'owner' }).secret;
    app = await buildApp({
      env: loadEnv({ VIBEM_ROLE: 'master', VIBEM_DATA_DIR: dir }),
      logger: pino({ level: 'silent' }),
      db,
      tokens,
    });
    await app.ready();
  });
  afterEach(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });
  const api = (method: string, url: string, payload?: unknown, token = owner) =>
    app.inject({
      method: method as never,
      url: `/api/v1${url}`,
      headers: { authorization: `Bearer ${token}` },
      ...(payload !== undefined ? { payload: payload as never } : {}),
    });

  it('owner CRUD; a task approved to done creates the follow-up task through the outbox', async () => {
    const project = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
    const created = await api('POST', '/automations', {
      project: 'shop',
      name: 'follow up',
      when: { events: ['task.updated'], if: { 'data.to': 'done' } },
      then: { kind: 'create_task', title: 'Check {{data.task.key}} in production', priority: 1 },
    });
    expect(created.statusCode).toBe(201);
    const rule = created.json() as Automation;
    expect(rule).toMatchObject({ project_id: project.id, enabled: true, max_per_hour: 20, version: 1 });
    expect((await api('GET', '/automations')).json().items).toHaveLength(1);
    // Validation: unknown action kinds and bad paths are 400.
    expect((await api('POST', '/automations', { ...rule, then: { kind: 'shell' } })).statusCode).toBe(400);
    expect(
      (
        await api('POST', '/automations', {
          name: 'x',
          when: { events: ['task'], if: { 'data..x': 1 } },
          then: { kind: 'inbox', title: 'x' },
        })
      ).statusCode,
    ).toBe(400);
    // Deploy rules (task 436): only on a project rule, naming one of its environments.
    const deploy = { name: 'redeploy', when: { events: ['run.ended'] }, then: { kind: 'deploy', environment: 'dev' } };
    expect((await api('POST', '/automations', deploy)).statusCode).toBe(400);
    const noEnv = await api('POST', '/automations', { ...deploy, project: 'shop' });
    expect(noEnv.statusCode).toBe(400);
    expect(noEnv.body).toContain('no environment dev');
    db.repos.environments.create({ project_id: project.id, name: 'dev', deploy: { kind: 'script', command: 'true' } });
    const okDeploy = await api('POST', '/automations', { ...deploy, project: 'shop' });
    expect(okDeploy.statusCode).toBe(201);
    const bad = await api('PATCH', `/automations/${(okDeploy.json() as Automation).id}`, {
      then: { kind: 'deploy', environment: 'prod' },
    });
    expect(bad.statusCode).toBe(400);
    expect((await api('DELETE', `/automations/${(okDeploy.json() as Automation).id}`)).statusCode).toBe(200);
    // A controller token may not manage automations.
    const ctl = new TokenService({ repos: db.repos }).create({ scope: `controller:${project.id}` }).secret;
    expect((await api('GET', '/automations', undefined, ctl)).statusCode).toBe(403);

    const task = (await api('POST', '/projects/shop/tasks', { title: 'Login page' })).json() as {
      id: string;
      key: string;
    };
    db.repos.tasks.update(task.id, { status: 'review' } as never);
    const approved = await api('POST', `/tasks/${task.id}/done`, {});
    expect(approved.statusCode, approved.body).toBe(200);
    await app.outbox!.idle();
    const titles = ((await api('GET', '/projects/shop/tasks')).json().items as { title: string }[]).map((x) => x.title);
    expect(titles).toContain(`Check ${task.key} in production`);
    // The follow-up's history is written as the automation, not as the owner who approved (task 409).
    const followUp = ((await api('GET', '/projects/shop/tasks')).json().items as { id: string; title: string }[]).find(
      (x) => x.title.startsWith('Check '),
    )!;
    const versions = (await api('GET', `/history?entity=task&id=${followUp.id}`)).json().items as {
      version: number;
      actor: string;
    }[];
    expect(versions.find((v) => v.version === 1)?.actor).toBe(`automation:${rule.id}`);
    const since = '2000-01-01T00:00:00.000Z';
    const undoOwner = (await api('POST', '/history/undo', { actor: 'owner', since, dry_run: true })).json() as {
      items: { entity_id: string }[];
    };
    expect(undoOwner.items.map((i) => i.entity_id)).not.toContain(followUp.id);
    const undoRule = (
      await api('POST', '/history/undo', { actor: `automation:${rule.id}`, since, dry_run: true })
    ).json() as { items: { entity_id: string; action: string }[] };
    expect(undoRule.items).toEqual([expect.objectContaining({ entity_id: followUp.id, action: 'delete' })]);
    const log = (await api('GET', `/automations/${rule.id}/executions`)).json().items as AutomationExecution[];
    expect(log).toEqual([expect.objectContaining({ status: 'succeeded', event_type: 'task.updated' })]);

    const patched = await api('PATCH', `/automations/${rule.id}`, { enabled: false });
    expect(patched.json()).toMatchObject({ enabled: false, version: 2 });
    expect((await api('DELETE', `/automations/${rule.id}`)).statusCode).toBe(200);
    expect((await api('GET', `/automations/${rule.id}`)).statusCode).toBe(404);
  });

  it('a failing rule keeps one non-blocking inbox item, counted and resolved by the next success (task 362)', async () => {
    db.repos.projects.create({ slug: 'beta', name: 'Beta' });
    let status = 500;
    const server: Server = createServer((_req, res) => {
      res.statusCode = status;
      res.end(status === 200 ? 'ok' : 'down');
    });
    const port = await freeTestPort();
    await new Promise<void>((done) => server.listen(port, '127.0.0.1', done));
    try {
      // Credentials in the URL are refused (they would be stored and shown in plain text).
      const withCreds = await api('POST', '/automations', {
        project: 'beta',
        name: 'creds',
        when: { events: ['task.created'] },
        then: { kind: 'webhook', url: `http://user:pw@127.0.0.1:${port}/hook` },
      });
      expect(withCreds.statusCode).toBe(400);
      expect(withCreds.body).toContain('credentials in the URL');

      const created = await api('POST', '/automations', {
        project: 'beta',
        name: 'hook-fail',
        when: { events: ['task.created'] },
        then: { kind: 'webhook', url: `http://127.0.0.1:${port}/hook` },
      });
      expect(created.statusCode).toBe(201);
      const rule = created.json() as Automation;
      const failures = () =>
        db.repos.inbox.list({ status: 'open' }).filter((i) => i.created_by === `automation:${rule.id}`);
      for (let i = 0; i < 3; i++) {
        expect((await api('POST', '/projects/beta/tasks', { title: `Task ${i}` })).statusCode).toBe(201);
        await app.outbox!.idle();
      }
      expect(failures()).toHaveLength(1);
      expect(failures()[0]).toMatchObject({
        title: 'Automation hook-fail failed (3 times)',
        blocking: false,
        type: 'health',
        dedup_key: `failure:automation:${rule.id}`,
      });
      const failureId = failures()[0]!.id;
      expect(failures()[0]!.thread.length).toBeGreaterThanOrEqual(2);

      status = 200;
      await api('POST', '/projects/beta/tasks', { title: 'Task ok' });
      await app.outbox!.idle();
      expect(failures()).toHaveLength(0);
      expect(db.repos.inbox.get(failureId)?.context).toMatch(/Recovered after .*: it succeeded again\./);
      const log = (await api('GET', `/automations/${rule.id}/executions`)).json().items as AutomationExecution[];
      expect(log.map((e) => e.status).sort()).toEqual(['failed', 'failed', 'failed', 'succeeded']);
    } finally {
      await new Promise<void>((done) => server.close(() => done()));
    }
  });
});
