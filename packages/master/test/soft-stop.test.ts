// Soft stops (VM-1656, SPEC §17.19): a stop that is not the owner's steers "commit, hand off, end" into the session,
// waits 2 minutes, then stops it hard through its node (which pushes what was committed).
import { SOFT_STOP_MS, type Node, type Project, type Run } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider } from '../src/git/index.js';
import type { RunDispatcher, RunService } from '../src/runs/index.js';
import { WIND_DOWN_CALLS } from '../src/guards/service.js';
import { memoryDb } from './db.js';

let mdb: MasterDatabase;
let app: FastifyInstance;
let tokens: TokenService;
let owner: string;
let project: Project;
let node: Node;
let clock: number;
let steered: { run: string; text: string }[];
let stopped: { run: string; reason: string; kill: boolean }[];
let steerFails: boolean;

beforeEach(async () => {
  clock = Date.parse('2026-12-12T10:00:00.000Z');
  mdb = memoryDb();
  tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  project = mdb.repos.projects.create({ slug: 'alpha', name: 'Alpha' });
  node = mdb.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never) as Node;
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens,
    git: new FakeGitProvider(),
    now: () => clock,
  });
  steered = [];
  stopped = [];
  steerFails = false;
  runs().setDispatcher({
    start: () => Promise.resolve(),
    stop: (run, reason, kill) => {
      stopped.push({ run: run.id, reason, kill: kill === true });
      return Promise.resolve(true);
    },
    steer: (run, text) => {
      if (steerFails) return Promise.reject(new Error('the node is not reachable'));
      steered.push({ run: run.id, text });
      return Promise.resolve();
    },
  } as RunDispatcher);
});
afterEach(async () => {
  await app.close();
  mdb.close();
});

const runs = () => (app as unknown as { runs: RunService }).runs;
const get = (id: string) => mdb.repos.runs.get(id) as Run;

function running(mode: Run['mode'] = 'research', overrides?: object): Run {
  return mdb.repos.runs.create({
    project_id: project.id,
    mode,
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
    node_id: node.id,
    ...overrides,
  } as never) as Run;
}

async function call(method: 'GET' | 'POST', url: string, bearer: string, payload?: object) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${bearer}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as { error?: { code: string; details?: unknown } } & Run };
}

describe('RunService.softStop', () => {
  it('steers the stop message, stamps the window and stops hard through the node once it is over', async () => {
    const run = running();
    const out = await runs().softStop(run, 'budget', 'system', 'daily budget reached');
    expect(steered).toEqual([
      { run: run.id, text: expect.stringContaining('Stop now (daily budget reached): commit') },
    ]);
    expect(out.status).toBe('running');
    expect(out.stamps.soft_stop).toEqual({
      kind: 'budget',
      reason: 'daily budget reached',
      actor: 'system',
      at: '2026-12-12T10:00:00.000Z',
      until: '2026-12-12T10:02:00.000Z',
    });
    expect(mdb.repos.events.list({ type: 'run.steer' })[0]?.summary).toMatch(/stopping in 2 min/);
    // A second stop request in the window changes nothing.
    await runs().softStop(get(run.id), 'guard', 'system', 'api_calls guard exceeded (limit 5)');
    expect(steered).toHaveLength(1);
    expect(get(run.id).stamps.soft_stop?.kind).toBe('budget');

    clock += SOFT_STOP_MS - 1000;
    expect(await runs().finishSoftStops()).toEqual([]);
    expect(stopped).toEqual([]);
    clock += 1000;
    const [ended] = await runs().finishSoftStops();
    // Not a kill: the node interrupts it, pushes what was committed and reports the exit with this reason.
    expect(stopped).toEqual([{ run: run.id, reason: 'daily budget reached', kill: false }]);
    expect(ended).toMatchObject({ status: 'running', reason: 'daily budget reached' });
    expect(runs().stopRequested(run.id)).toBe('daily budget reached');
    // Asked once: the next tick does not stop it again.
    clock += 30_000;
    await runs().finishSoftStops();
    expect(stopped).toHaveLength(1);
  });

  it('a run that ends in its window is not stopped again', async () => {
    const run = running();
    await runs().softStop(run, 'controller', 'controller:global', 'stopped by Controller');
    runs().end(get(run.id), 'succeeded', 'done', 'node:pi');
    clock += SOFT_STOP_MS;
    expect(await runs().finishSoftStops()).toEqual([]);
    expect(stopped).toEqual([]);
    expect(get(run.id).stamps.soft_stop?.kind).toBe('controller');
  });

  it('a run that cannot be steered stops at once', async () => {
    steerFails = true;
    const run = running();
    await runs().softStop(run, 'guard', 'system', 'api_calls guard exceeded (limit 5)');
    expect(stopped).toEqual([{ run: run.id, reason: 'api_calls guard exceeded (limit 5)', kill: false }]);
    expect(get(run.id).stamps.soft_stop).toBeUndefined();
    // A queued run has no session: it ends at once.
    const queued = running('dev', { status: 'queued' });
    expect(await runs().softStop(queued, 'system', 'pipeline', 'pipeline cancelled')).toMatchObject({
      status: 'stopped',
      reason: 'pipeline cancelled',
    });
  });
});

describe('guard stops are soft (VM-1656)', () => {
  it('the api_calls trip steers the run, still refuses creating calls, lets a few plain calls pass, then stops hard', async () => {
    mdb.repos.projects.update(project.id, { config_overrides: { guards: { run: { research: { api_calls: 3 } } } } });
    // A first hit pauses the run (VM-1763); a guard decided once (here: raised 2 → 3) trips at once (VM-1951).
    const decided = { guard: 'api_calls', decision: 'raise', from: 2, to: 3, by: 'controller', reason: 'r', at: 'x' };
    const run = running('research', { stamps: { guard_decisions: [decided] } });
    const secret = tokens.create({ scope: `run:${run.id}` }).secret;
    for (let i = 0; i < 3; i++) expect((await call('GET', '/projects/alpha/tasks', secret)).status).toBe(200);
    const trip = await call('GET', '/projects/alpha/tasks', secret);
    expect(trip.body.error).toMatchObject({ code: 'guard_exceeded', details: { guard: 'api_calls', stopped: true } });
    await new Promise((r) => setImmediate(r));
    // Not ended: the run got its window, with the reason in the steer message and a health item for the owner.
    expect(get(run.id)).toMatchObject({ status: 'running', ended_at: null });
    expect(get(run.id).stamps.soft_stop).toMatchObject({ kind: 'guard', reason: 'api_calls guard exceeded (limit 3)' });
    expect(steered[0]?.text).toContain('api_calls guard exceeded (limit 3)');
    const [health] = mdb.repos.inbox.list({ project_id: project.id, type: 'health' });
    expect(health?.title).toBe('Run stopped by the api_calls guard (limit 3)');
    expect(health?.context).toContain('what it committed in the next 2 minutes is pushed');
    // Filing stays refused; a handoff-sized number of plain calls passes.
    const file = await call('POST', '/projects/alpha/tasks', secret, { title: 'one more' });
    expect(file.status).toBe(429);
    expect(mdb.repos.tasks.list(project.id)).toHaveLength(0);
    for (let i = 0; i < WIND_DOWN_CALLS; i++)
      expect((await call('GET', '/projects/alpha/tasks', secret)).status).toBe(200);
    expect((await call('GET', '/projects/alpha/tasks', secret)).status).toBe(429);
    clock += SOFT_STOP_MS;
    await runs().finishSoftStops();
    expect(stopped).toEqual([{ run: run.id, reason: 'api_calls guard exceeded (limit 3)', kill: false }]);
  });

  it('a creating-guard loop (stop_after_refusals) is soft too', async () => {
    mdb.repos.projects.update(project.id, {
      config_overrides: { guards: { run: { research: { tasks_created: 1 } }, stop_after_refusals: 2 } },
    });
    const run = running();
    const secret = tokens.create({ scope: `run:${run.id}` }).secret;
    expect((await call('POST', '/projects/alpha/tasks', secret, { title: 'a' })).status).toBe(201);
    await call('POST', '/projects/alpha/tasks', secret, { title: 'b' });
    await call('POST', '/projects/alpha/tasks', secret, { title: 'c' });
    await new Promise((r) => setImmediate(r));
    expect(get(run.id).status).toBe('running');
    expect(get(run.id).stamps.soft_stop?.reason).toMatch(/^2 refused calls in a row past the tasks_created guard/);
  });
});

describe('a soft stop during a guard hold (VM-1970)', () => {
  it('lets the wind-down calls for the handoff and summary through; creating calls stay refused', async () => {
    mdb.repos.projects.update(project.id, {
      config_overrides: { guards: { run: { dev: { api_calls: 2 } } } },
    } as never);
    app.guards!.setHoldHooks({ ask: async () => undefined, tell: async () => undefined });
    const run = running('dev');
    const auth = tokens.create({ scope: `run:${run.id}` }).secret;
    for (let i = 0; i < 2; i++) expect((await call('GET', '/projects/alpha/tasks', auth)).status).toBe(200);
    expect((await call('GET', '/projects/alpha/tasks', auth)).body.error?.details).toMatchObject({
      paused: true,
      guard: 'api_calls',
    });
    // Still paused before a soft stop.
    expect((await call('POST', `/runs/${run.id}/summary`, auth, { text: 'x' })).status).toBe(429);
    await runs().softStop(get(run.id), 'budget', 'system', 'daily budget reached');
    expect((await call('POST', `/runs/${run.id}/summary`, auth, { text: 'Finished work' })).status).toBeLessThan(300);
    expect((await call('POST', '/projects/alpha/tasks', auth, { title: 'one more' })).status).toBe(429);
    expect(mdb.repos.tasks.list(project.id)).toHaveLength(0);
    clock += SOFT_STOP_MS - 1;
    expect((await call('GET', '/projects/alpha/tasks', auth)).status).toBe(200);
    // The allowance is bounded, as for a tripped run.
    for (let i = 2; i < WIND_DOWN_CALLS; i++) await call('GET', '/projects/alpha/tasks', auth);
    expect((await call('GET', '/projects/alpha/tasks', auth)).status).toBe(429);
    clock += 1;
    await runs().finishSoftStops();
    expect(stopped).toHaveLength(1);
  });
});

describe('who stops softly (VM-1656)', () => {
  it("a controller's stop is soft; the owner's stop and kill act at once", async () => {
    const ctl = tokens.create({ scope: `controller:${project.id}` }).secret;
    const a = running('dev');
    const res = await call('POST', `/runs/${a.id}/stop`, ctl, {});
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('running');
    expect(get(a.id).stamps.soft_stop).toMatchObject({ kind: 'controller', reason: 'stopped by project controller' });
    expect(stopped).toEqual([]);
    // The owner can still end it now, window or not.
    await call('POST', `/runs/${a.id}/stop`, owner, { kill: true });
    expect(stopped).toEqual([{ run: a.id, reason: 'killed by owner', kill: true }]);
    const b = running('dev');
    await call('POST', `/runs/${b.id}/stop`, owner, {});
    expect(stopped[1]).toEqual({ run: b.id, reason: 'stopped by owner', kill: false });
    expect(get(b.id).stamps.soft_stop).toBeUndefined();
  });
});
