// Runaway guards and per-token rate limits (task 171, SPEC §17.19).
import type { Project, Run } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider } from '../src/git/index.js';
import { memoryDb } from './db.js';

let mdb: MasterDatabase;
let app: FastifyInstance;
let tokens: TokenService;
let owner: string;
let project: Project;
let clock: number;

beforeEach(async () => {
  clock = Date.parse('2026-11-25T10:00:00.000Z');
  mdb = memoryDb();
  tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  project = mdb.repos.projects.create({
    slug: 'sync-music',
    name: 'Sync Music',
    config_overrides: { guards: { run: { dev: { tasks_created: 3 } }, rate: { run: { per_minute: 60, burst: 20 } } } },
  });
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens,
    git: new FakeGitProvider(),
    now: () => clock,
  });
});
afterEach(async () => {
  await app.close();
  mdb.close();
});

function devRun(): { run: Run; secret: string } {
  const run = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
  });
  return { run, secret: tokens.create({ scope: `run:${run.id}` }).secret };
}
/** Unlike each other, so that the duplicate check has nothing to refuse. */
const TITLES = [
  'Export invoices as PDF',
  'Rename the login button',
  'Rotate nightly logs',
  'Cache avatars',
  'Fix dates',
];

/** At most 3 tasks per controller or chat session, for every project. */
function guardSessions(): void {
  mdb.repos.config.put({ guards: { controller: { tasks_created: 3 } } } as never);
}

/** A running session with the token `NodeRunDispatcher.sessionEnv` gives it. */
function session(kind: 'chat' | 'controller' | 'global controller'): { run: Run; secret: string } {
  const home =
    kind === 'global controller'
      ? mdb.repos.projects.create({ slug: 'internal', name: 'Internal', internal: true } as never)
      : project;
  const run = mdb.repos.runs.create({
    project_id: home.id,
    mode: kind === 'chat' ? 'chat' : 'controller',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
  });
  const scope =
    kind === 'chat' ? `run:${run.id}` : kind === 'controller' ? `controller:${project.id}` : 'controller:global';
  return { run, secret: tokens.create({ scope, name: `run ${run.id}` }).secret };
}
async function call(method: 'GET' | 'POST', url: string, bearer: string, payload?: object) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${bearer}` },
    ...(payload ? { payload } : {}),
  });
  return {
    status: res.statusCode,
    body: res.json() as { error?: { code: string; details?: unknown } },
    headers: res.headers,
  };
}

describe('run guards', () => {
  it('a run creating tasks beyond its guard gets 429 for that call and goes on; one notice counts the refusals (VM-1309)', async () => {
    const { run, secret } = devRun();
    for (let i = 0; i < 3; i++) {
      expect((await call('POST', '/projects/sync-music/tasks', secret, { title: `t${i}` })).status).toBe(201);
    }
    const over = await call('POST', '/projects/sync-music/tasks', secret, { title: 'one too many' });
    expect(over.status).toBe(429);
    expect(over.body.error).toMatchObject({
      code: 'guard_exceeded',
      details: { guard: 'tasks_created', limit: 3, count: 3, refused: 1, stopped: false },
    });
    expect((over.body.error?.details as { hint: string }).hint).toContain('report or handoff');
    expect(mdb.repos.tasks.list(project.id)).toHaveLength(3);
    // Not stopped, no health item, no run.ended; the token still works.
    expect(mdb.repos.runs.get(run.id)).toMatchObject({ status: 'running' });
    expect(mdb.repos.events.list({ type: 'run.ended' })).toHaveLength(0);
    expect(mdb.repos.inbox.list({ project_id: project.id, type: 'health' })).toHaveLength(0);
    expect((await call('GET', '/projects/sync-music/tasks', secret)).status).toBe(200);
    // Two more refusals update the one notice in place.
    for (let i = 0; i < 2; i++) {
      expect((await call('POST', '/projects/sync-music/tasks', secret, { title: `more ${i}` })).status).toBe(429);
    }
    const notices = mdb.repos.inbox.list({ project_id: project.id });
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({
      type: 'notice',
      urgency: 'low',
      blocking: false,
      run_id: run.id,
      dedup_key: `guard-limit:${run.id}:tasks_created`,
      title: `Dev run ${run.id} reached its tasks_created limit 3; 3 further calls refused`,
    });
    expect(notices[0]?.context).toContain('guards.run.dev.tasks_created');
    expect(app.guards?.counts(run.id)).toMatchObject({ tasks_created: 3 });
    expect(mdb.repos.runs.get(run.id)?.status).toBe('running');
  });

  it('inbox items, memory entries and prompt edits over their guard are refused the same way (VM-1309)', async () => {
    mdb.repos.projects.update(project.id, {
      config_overrides: { guards: { run: { dev: { inbox_items: 1, memory_entries: 1, prompt_edits: 1 } } } },
    });
    const { run } = devRun();
    const guards = app.guards!;
    const principal = {
      via: 'token',
      scope: `run:${run.id}`,
      grant: { kind: 'run', run: run.id, project: project.id },
      token: { id: 'tok-x' },
    } as never;
    for (const [op, guard] of [
      ['createInboxItem', 'inbox_items'],
      ['createMemory', 'memory_entries'],
      ['putPrompt', 'prompt_edits'],
    ] as const) {
      guards.check(principal, op, 'POST', '/x', {});
      let err: unknown;
      try {
        guards.check(principal, op, 'POST', '/x', {});
      } catch (e) {
        err = e;
      }
      expect(err, guard).toMatchObject({ statusCode: 429, code: 'guard_exceeded', details: { guard, stopped: false } });
    }
    expect(mdb.repos.runs.get(run.id)?.status).toBe('running');
    const keys = mdb.repos.inbox.list({ project_id: project.id }).map((i) => [i.type, i.dedup_key]);
    expect(keys.sort()).toEqual(
      ['inbox_items', 'memory_entries', 'prompt_edits'].map((g) => ['notice', `guard-limit:${run.id}:${g}`]),
    );
  });

  it('guards.level strict: the inbox-item limit no layer set is halved (VM-1684)', async () => {
    // dev inbox_items: 10 built in, 5 under strict; tasks_created stays at the project's own 3.
    mdb.repos.projects.update(project.id, {
      config_overrides: { guards: { level: 'strict', run: { dev: { tasks_created: 3 } } } },
    });
    const { secret } = devRun();
    const ask = (n: number) =>
      call('POST', '/inbox', secret, { type: 'question', urgency: 'low', title: `q${n}`, context: 'x' });
    for (let i = 0; i < 5; i++) expect((await ask(i)).status, `item ${i}`).toBe(201);
    const over = await ask(5);
    expect(over.status).toBe(429);
    expect(over.body.error?.details).toMatchObject({ guard: 'inbox_items', limit: 5 });
  });

  it('guards.stop_after_refusals: that many refused creating calls in a row stop the run as a loop (VM-1309)', async () => {
    mdb.repos.projects.update(project.id, {
      config_overrides: { guards: { run: { dev: { tasks_created: 1 } }, stop_after_refusals: 3 } },
    });
    const { run, secret } = devRun();
    const add = (title: string) => call('POST', '/projects/sync-music/tasks', secret, { title });
    expect((await add('one')).status).toBe(201);
    expect((await add('two')).body.error?.details).toMatchObject({ refused: 1, stopped: false });
    expect((await add('three')).body.error?.details).toMatchObject({ refused: 2, stopped: false });
    expect(mdb.repos.runs.get(run.id)?.status).toBe('running');
    const third = await add('four');
    expect(third.status).toBe(429);
    expect(third.body.error?.details).toMatchObject({ guard: 'tasks_created', refused: 3, stopped: true });
    expect(mdb.repos.runs.get(run.id)).toMatchObject({ status: 'stopped', reason: 'guard' });
    const [health] = mdb.repos.inbox.list({ project_id: project.id, type: 'health' });
    expect(health?.title).toBe('Run stopped after 3 refused tasks_created calls in a row (limit 1)');
    expect(mdb.repos.events.list({ type: 'run.ended' })[0]?.data).toMatchObject({ refused_in_a_row: 3 });
  });

  it('bulk creates of a run count op by op: a bulk past the limit is refused whole, the run goes on (VM-880)', async () => {
    const { run, secret } = devRun();
    const ops = (n: number, from = 0) =>
      Array.from({ length: n }, (_, i) => ({
        op: 'create',
        project_id: project.id,
        task: { title: `bulk ${from + i}` },
      }));
    const first = await call('POST', '/tasks/bulk', secret, { ops: ops(2) });
    expect(first.status).toBe(200);
    expect(mdb.repos.tasks.list(project.id)).toHaveLength(2);
    // 2 + 2 > 3: nothing of the second request is created.
    const over = await call('POST', '/tasks/bulk', secret, { ops: ops(2, 2) });
    expect(over.status).toBe(429);
    expect(over.body.error).toMatchObject({ code: 'guard_exceeded', details: { guard: 'tasks_created', limit: 3 } });
    expect(mdb.repos.tasks.list(project.id)).toHaveLength(2);
    expect(mdb.repos.runs.get(run.id)).toMatchObject({ status: 'running' });
    // The one that still fits is created.
    expect((await call('POST', '/tasks/bulk', secret, { ops: ops(1, 4) })).status).toBe(200);
    expect(mdb.repos.tasks.list(project.id)).toHaveLength(3);
  });

  it('every request counts against api_calls; its first excess still stops the run', async () => {
    mdb.repos.projects.update(project.id, { config_overrides: { guards: { run: { dev: { api_calls: 5 } } } } });
    const { run, secret } = devRun();
    for (let i = 0; i < 5; i++) expect((await call('GET', '/projects/sync-music/tasks', secret)).status).toBe(200);
    expect(app.guards?.counts(run.id)?.api_calls).toBe(5);
    const r = await call('GET', '/projects/sync-music/tasks', secret);
    expect(r.body.error).toMatchObject({
      code: 'guard_exceeded',
      details: { guard: 'api_calls', limit: 5, stopped: true },
    });
    expect(mdb.repos.runs.get(run.id)).toMatchObject({ status: 'stopped', reason: 'guard' });
    expect(mdb.repos.inbox.list({ project_id: project.id, type: 'health' })[0]?.dedup_key).toBe(`guard:${run.id}`);
    // The trip ended the run; its counters went with it (VM-688).
    expect(mdb.repos.runs.get(run.id)?.ended_at).toBeTruthy();
    expect(app.guards?.counts(run.id)).toBeUndefined();
  });

  it('the owner and a standing controller token are not run-guarded', async () => {
    guardSessions();
    const standing = tokens.create({ scope: `controller:${project.id}`, name: 'my script' }).secret;
    for (const [i, title] of TITLES.entries()) {
      expect((await call('POST', '/projects/sync-music/tasks', owner, { title: `o${i}` })).status).toBe(201);
      expect((await call('POST', '/projects/sync-music/tasks', standing, { title })).status).toBe(201);
    }
  });

  it.each(['chat', 'controller', 'global controller'] as const)(
    'a %s session counts against guards.controller, per 24 h (VM-2481)',
    async (kind) => {
      guardSessions();
      const { run, secret } = session(kind);
      const create = async (prefix: string) => {
        const statuses: number[] = [];
        for (const title of TITLES) {
          const r = await call('POST', '/projects/sync-music/tasks', secret, { title: `${title} ${prefix}` });
          statuses.push(r.status);
        }
        return statuses;
      };
      expect(await create('one')).toEqual([201, 201, 201, 429, 429]);
      expect(app.guards!.counts(run.id)).toMatchObject({ tasks_created: 3, api_calls: 5 });
      clock += 24 * 3600_000 - 1;
      expect(await create('two')).toEqual([429, 429, 429, 429, 429]);
      clock += 1;
      expect(await create('three')).toEqual([201, 201, 201, 429, 429]);
    },
  );
});

describe('rate limits', () => {
  it('token bucket per credential: burst, then 429 with Retry-After, refilled over time', async () => {
    const { secret } = devRun();
    for (let i = 0; i < 20; i++) expect((await call('GET', '/projects/sync-music/tasks', secret)).status).toBe(200);
    const limited = await call('GET', '/projects/sync-music/tasks', secret);
    expect(limited.status).toBe(429);
    expect(limited.body.error?.code).toBe('rate_limited');
    expect(limited.headers['retry-after']).toBe('1');
    clock += 1000; // 60/min → one request per second
    expect((await call('GET', '/projects/sync-music/tasks', secret)).status).toBe(200);
    expect((await call('GET', '/projects/sync-music/tasks', secret)).status).toBe(429);
    // Another run's token has its own bucket.
    expect((await call('GET', '/projects/sync-music/tasks', devRun().secret)).status).toBe(200);
  });

  it('the owner token is unaffected under normal load', async () => {
    for (let i = 0; i < 300; i++) {
      const r = await call('GET', '/projects/sync-music/tasks', owner);
      expect(r.status).toBe(200);
    }
  });
});

describe('guards and idempotent replays (task 188)', () => {
  // Bug 188 (fixed): guards.check used to run before the idempotency replay, so CLI retries of one create (same key, same body)
  // count as new task creates and stop the run although only one task exists.
  it('replays of one create do not count against tasks_created', async () => {
    const { run, secret } = devRun();
    const send = () =>
      app.inject({
        method: 'POST',
        url: '/api/v1/projects/sync-music/tasks',
        headers: { authorization: `Bearer ${secret}`, 'idempotency-key': 'retry-188' },
        payload: { title: 'created once' },
      });
    for (let i = 0; i < 5; i++) expect((await send()).statusCode).toBe(201);
    expect(mdb.repos.runs.get(run.id)?.status).toBe('running');
    expect(app.guards?.counts(run.id)?.tasks_created).toBe(1);
  });
});

describe('every call of a run that opens a task or an inbox item counts (VM-2367)', () => {
  const guarded = [true, true, 429, 429];
  async function attempts(url: (runId: string, taskId: string) => string, body: object, inbox: object = {}) {
    mdb.repos.projects.update(project.id, {
      config_overrides: { guards: { run: { dev: { tasks_created: 2, inbox_items: 2 } } }, inbox },
    } as never);
    const { run, secret } = devRun();
    const task = mdb.repos.tasks.create({ project_id: project.id, title: 'Release 1.0', created_by: 'owner' });
    const out: (number | true)[] = [];
    for (let n = 1; n <= 4; n++) {
      const text = Object.fromEntries(
        Object.entries(body).map(([k, v]) => [
          k,
          v === '#' ? `Number ${n}` : v === 'merged:#' ? `merged:${task.key}` : v,
        ]),
      );
      const { status } = await call('POST', url(run.id, task.id), secret, text);
      out.push(status === 200 || status === 201 ? true : status);
    }
    return out;
  }

  it('follow-ups, notices and controller requests', async () => {
    expect(await attempts(() => '/projects/sync-music/followups', { title: '#', when: 'merged:#' })).toEqual(guarded);
    expect(await attempts(() => '/projects/sync-music/notices', { text: '#' })).toEqual(guarded);
    expect(await attempts((run) => `/runs/${run}/controller-request`, { summary: '#' })).toEqual(guarded);
  });

  it('assumptions only when they open a card', async () => {
    const url = (_run: string, task: string) => `/tasks/${task}/assumptions`;
    const free = [true, true, true, true];
    expect(await attempts(url, { text: '#', risky: true })).toEqual(guarded);
    expect(await attempts(url, { text: '#', risk: 'money' })).toEqual(guarded);
    expect(await attempts(url, { text: '#' })).toEqual(free);
    expect(await attempts(url, { text: '#' }, { assumption_cards: 'all' })).toEqual(guarded);
    expect(await attempts(url, { text: '#', risky: true }, { assumption_cards: 'off' })).toEqual(free);
  });
});
