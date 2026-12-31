/**
 * Task 12 acceptance: every registry route × every token scope. Each route is registered with a stub handler
 * through `registerRoute`, so the guard (scopes + project isolation) is what is under test. Path targets all belong
 * to project A, so project-confined tokens of project B must get 403 wherever a route names a project.
 */
import { allowAllOpens, routeList, type RouteDef } from '@vibem/shared';
import Fastify, { type FastifyBaseLogger, type FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { registerRoute } from '../src/api/register.js';
import { AuthService } from '../src/auth/service.js';
import { PermissionService } from '../src/auth/permissions.js';
import { syncPresetKeys } from '../src/auth/presets.js';
import { registerAuth } from '../src/auth/routes.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { installErrorHandlers } from '../src/errors.js';
import { memoryDb } from './db.js';

let mdb: MasterDatabase;
let app: FastifyInstance;
const secrets: Record<string, string> = {};
const ids: Record<string, string> = {};

type Who = 'anon' | 'invalid' | 'owner' | 'cg' | 'cA' | 'cB' | 'runA' | 'runB' | 'node' | 'join';
const WHO: Who[] = ['anon', 'invalid', 'owner', 'cg', 'cA', 'cB', 'runA', 'runB', 'node', 'join'];

beforeAll(async () => {
  mdb = memoryDb();
  const r = mdb.repos;
  const a = r.projects.create({ slug: 'alpha', name: 'Alpha' });
  const b = r.projects.create({ slug: 'beta', name: 'Beta' });
  const run = (project_id: string) =>
    r.runs.create({ project_id, mode: 'dev', provider: 'claude', model: 'm', effort: 'low', status: 'running' });
  const runA = run(a.id);
  const runB = run(b.id);
  const node = r.nodes.create({ name: 'pi', arch: 'arm64' });
  ids.project = a.slug;
  ids.task = r.tasks.create({ project_id: a.id, title: 't' }).key;
  ids.run = run(a.id).id;
  ids.memory = r.memory.create({ project_id: a.id, kind: 'note', title: 'm', source: 'owner' }).id;
  ids.inbox = r.inbox.create({ project_id: a.id, type: 'question', title: 'q' }).id;
  ids.node = node.id;
  ids.job = r.jobs.create({ kind: 'repo_sync', scope: 'project', project_id: a.id, created_by: 'owner' }).id;
  ids.artifact = r.artifacts.create({
    project_id: a.id,
    run_id: null,
    task_ids: [],
    kind: 'other',
    name: 'a.txt',
    mime: 'text/plain',
    size: 1,
    sha256: '0'.repeat(64),
    store_ref: 'x',
    created_by: 'owner',
    expires_at: '2099-01-01T00:00:00.000Z',
  }).id;
  ids.build = r.builds.create({
    project_id: a.id,
    package: 'app',
    build_version: null,
    repo: null,
    commit: null,
    run_id: null,
    pipeline_run_id: null,
    artifact_id: ids.artifact,
    file: { name: 'a.txt', size: 1, sha256: '0'.repeat(64) },
    image: null,
    facts: null,
    task_ids: [],
    tests: 'unknown',
    channel: 'test',
    recommended: false,
    notes: '',
    created_by: 'owner',
  }).id;
  ids.skill = r.skills.create({
    project_id: a.id,
    name: 'probe',
    description: 'd',
    content: '---\nname: probe\ndescription: d\n---\n',
    files: {},
  }).id;
  ids.runbook = r.runbooks.create({ project_id: a.id, name: 'rb', prompt: 'do it', created_by: 'owner' }).id;
  ids.controllerEvent = r.controllerEvents.create({
    project_id: a.id,
    kind: 'run_request',
    source: 'dev run',
    title: 'Merge it',
    text: 'Merge it',
  }).id;
  ids.chatRequest = r.chatRequests.create({
    project_id: a.id,
    run_id: runA.id,
    kind: 'text',
    spec: { title: 'q' },
    created_by: 'owner',
    expires_at: '2099-01-01T00:00:00.000Z',
  }).id;
  ids.schedule = r.schedules.create({ project_id: a.id, name: 'n', cron: '@daily', action: { kind: 'event' } }).id;
  ids.pipeline = r.pipelines.create({
    project_id: a.id,
    name: 'p',
    triggers: [{ type: 'manual' }],
    rules: {},
    vars: {},
    secrets: [],
    steps: [{ name: 's', target: { http: { url: 'https://example.com/' } } }],
    rollback_steps: [],
    created_by: 'owner',
  }).id;
  ids.pipelineRun = r.pipelineRuns.create({
    pipeline_id: ids.pipeline,
    pipeline_name: 'p',
    pipeline_version: 1,
    project_id: a.id,
    trigger: { type: 'manual', event_seq: null, ref: null, sha: null, data: {} },
    vars: {},
    status: 'failed',
    steps: [],
    rerun_of: null,
    from_step: null,
    created_by: 'owner',
  }).id;
  ids.diagnosis = r.diagnoses.create({
    project_id: a.id,
    kind: 'run_failed',
    cause: 'run_failed:dev:x',
    title: 'x',
    facts: {
      run_id: null,
      mode: 'dev',
      status: 'failed',
      reason: 'x',
      task_keys: [],
      node: null,
      log: [],
      merge: null,
    },
    target: 'project',
    status: 'sent',
    count: 1,
    run_ids: [],
    outcome: null,
    note: null,
    ref: null,
    notice_id: null,
  }).id;

  const tokens = new TokenService({ repos: r });
  const mk = (scope: string) => tokens.create({ scope }).secret;
  secrets.owner = mk('owner');
  secrets.cg = mk('controller:global');
  secrets.cA = mk('controller:alpha');
  secrets.cB = mk(`controller:${b.id}`);
  secrets.runA = mk(`run:${runA.id}`);
  secrets.runB = mk(`run:${runB.id}`);
  secrets.node = mk(`node:${node.id}`);
  secrets.join = mk('join');
  secrets.invalid = 'vbm_not-a-real-token';
  ids.token = tokens.list()[0]!.id;

  const auth = new AuthService({ repos: r });
  app = Fastify({ loggerInstance: pino({ level: 'silent' }) as FastifyBaseLogger });
  installErrorHandlers(app);
  // permissions.<role> (VM-898): no layer is set until the preset rows below, so the matrix above is the scopes'.
  app.decorate('permissions', new PermissionService(r));
  await app.register(
    async (api) => {
      await registerAuth(api, auth, tokens);
      // `/auth/*` are served by registerAuth itself (all public).
      for (const route of routeList.filter((x) => !x.path.startsWith('/auth/')))
        registerRoute(api, route, { repos: r }, () => ({ ok: true }));
    },
    { prefix: '/api/v1' },
  );
});

afterAll(async () => {
  await app.close();
  mdb.close();
});

const PARAM_BY_HEAD: Record<string, string> = {
  projects: 'project',
  tasks: 'task',
  runs: 'run',
  memory: 'memory',
  inbox: 'inbox',
  confirmations: 'inbox',
  jobs: 'job',
  artifacts: 'artifact',
  builds: 'build',
  skills: 'skill',
  diagnoses: 'diagnosis',
  schedules: 'schedule',
  pipelines: 'pipeline',
  'pipeline-runs': 'pipelineRun',
  runbooks: 'runbook',
  'chat-requests': 'chatRequest',
  'controller-events': 'controllerEvent',
  nodes: 'node',
  tokens: 'token',
};

function url(route: RouteDef): string {
  const head = route.path.split('/')[1] ?? '';
  return (
    '/api/v1' +
    route.path
      .replace(':id', ids[PARAM_BY_HEAD[head] ?? ''] ?? 'x')
      .replace(':repo', 'web')
      .replace(':mid', 'M1')
  );
}

/** Whether the route names a project-A object in its path (all path targets are in project A). */
function namesProject(route: RouteDef): boolean {
  const [, head, param] = route.path.split('/');
  return (
    param === ':id' &&
    [
      'projects',
      'tasks',
      'runs',
      'memory',
      'inbox',
      'confirmations',
      'jobs',
      'artifacts',
      'builds',
      'diagnoses',
      'pipelines',
      'pipeline-runs',
      'skills',
      'schedules',
      'runbooks',
      'chat-requests',
      'controller-events',
    ].includes(head ?? '')
  );
}

/** Expected outcome, written from the API.md rules independently of `authorize`. */
function expected(who: Who, route: RouteDef): 'allow' | 401 | 403 {
  const s = route.scopes;
  if (s.includes('public')) return 'allow';
  if (who === 'anon' || who === 'invalid') return 401;
  const foreign = namesProject(route); // targets project A
  const ok = {
    owner: s.includes('owner'),
    cg: s.includes('controller') || s.includes('global_controller'),
    cA: s.includes('controller'),
    cB: s.includes('controller') && !foreign,
    runA: s.includes('run'),
    runB: s.includes('run') && !foreign,
    node: s.includes('node'),
    join: s.includes('join'),
  }[who];
  return ok ? 'allow' : 403;
}

/** `/:head/:id` routes open to confined tokens that are not project objects (Docker actions check labels, task 296). */
// Heads whose objects belong to no project; their service confines run tokens itself (provisions: only the session's
// own agent run, task 509).
const NOT_PROJECT_HEADS = ['nodes', 'provisions'];

describe('route × scope matrix', () => {
  it('every :id route open to controller/run tokens resolves its project (task 407)', () => {
    const unresolved = routeList.filter((route) => {
      const [, head, param] = route.path.split('/');
      const confined = route.scopes.includes('controller') || route.scopes.includes('run');
      return confined && param === ':id' && !namesProject(route) && !NOT_PROJECT_HEADS.includes(head ?? '');
    });
    expect(unresolved.map((r) => `${r.method} ${r.path}`)).toEqual([]);
  });

  const cases = routeList.flatMap((route) => WHO.map((who) => ({ route, who })));

  it('covers every registry route', () => {
    expect(routeList.length).toBeGreaterThan(60);
    expect(cases.length).toBe(routeList.length * WHO.length);
  });

  it.each(cases.map((c) => [`${c.route.method} ${c.route.path} as ${c.who}`, c] as const))('%s', async (_n, c) => {
    const res = await app.inject({
      method: c.route.method,
      url: url(c.route),
      remoteAddress: '203.0.113.9',
      headers: c.who === 'anon' ? {} : { authorization: `Bearer ${secrets[c.who]}` },
    });
    const want = expected(c.who, c.route);
    if (want === 'allow') expect([401, 403], res.body).not.toContain(res.statusCode);
    else expect(res.statusCode, res.body).toBe(want);
    if (c.route.method === 'POST' && c.route.path === '/tokens' && c.who === 'cg') {
      expect(res.json().error.code).toBe('forbidden');
    }
  });
});

describe('project isolation beyond path params', () => {
  const as = (who: Who, method: 'GET' | 'POST', path: string, payload?: object) =>
    app.inject({
      method,
      url: `/api/v1${path}`,
      headers: { authorization: `Bearer ${secrets[who]}` },
      ...(payload ? { payload } : {}),
    });

  it('a run token cannot list another project through ?project=', async () => {
    expect((await as('runB', 'GET', '/inbox?project=alpha')).statusCode).toBe(403);
    expect((await as('runA', 'GET', '/inbox?project=alpha')).statusCode).toBe(200);
  });

  it('a run token cannot create items in another project through the body', async () => {
    const alpha = mdb.repos.projects.resolve('alpha')!.id;
    const res = await as('runB', 'POST', '/inbox', { type: 'question', title: 'x', project_id: alpha });
    expect(res.statusCode).toBe(403);
  });

  it.each(
    routeList
      .filter((r) => r.method !== 'GET' && !r.scopes.includes('public'))
      .flatMap((r) => (['cA', 'runA'] as const).map((who) => [`${r.method} ${r.path} as ${who}`, r, who] as const))
      .filter(([, r, who]) => expected(who, r) === 'allow'),
  )('%s: every project the request names must be its own (VM-2228)', async (_n, route, who) => {
    const send = (query: string, payload: object) =>
      app.inject({
        method: route.method,
        url: `${url(route)}?project=${query}`,
        headers: { authorization: `Bearer ${secrets[who]}` },
        payload,
      });
    expect((await send('alpha', { project: 'beta' })).statusCode).toBe(403);
    expect((await send('alpha', { project_id: 'beta' })).statusCode).toBe(403);
    expect((await send('alpha', { project_id: 'alpha', project: 'beta' })).statusCode).toBe(403);
    expect((await send('beta', { project: 'alpha' })).statusCode).toBe(403);
    expect((await send('alpha', { project: 'alpha' })).statusCode).not.toBe(403);
  });

  it('an unconfined caller cannot name two projects in query and body (VM-2228)', async () => {
    const body = { attrs: ['jq'], project: 'beta' };
    for (const who of ['owner', 'cg'] as const) {
      expect((await as(who, 'POST', '/packages?project=alpha', body)).statusCode).toBe(400);
      expect((await as(who, 'POST', '/packages', body)).statusCode).toBe(200);
      // An object in the path wins: the handler acts on it.
      expect((await as(who, 'POST', `/pipelines/${ids.pipeline}/run?project=beta`, {})).statusCode).toBe(202);
    }
  });

  it('a confined token gets 404 for objects that do not exist, an owner reaches the handler', async () => {
    expect((await as('runA', 'GET', `/tasks/${ids.task!.split('-')[0]}-999`)).statusCode).toBe(404);
    expect((await as('owner', 'GET', `/tasks/${ids.task!.split('-')[0]}-999`)).statusCode).toBe(200);
  });

  it('a project controller cannot touch a global inbox item', async () => {
    const g = mdb.repos.inbox.create({ type: 'question', title: 'global' });
    expect((await as('cA', 'POST', `/inbox/${g.id}/resolve`)).statusCode).toBe(403);
    expect((await as('cg', 'POST', `/inbox/${g.id}/resolve`)).statusCode).toBe(200);
  });
});

/**
 * Danger presets (task VM-1928): the allow_all preset, written as POST /config/danger writes it, opens exactly what the
 * switch opened before (VM-290): for the global controller every owner-only route off the never-list
 * (`allowAllOpens`), for a project controller those on its own project (path targets; project A here) — nothing for
 * another project's controller, nothing on the never-list. The expectation is the old switch rule, written from it.
 */
describe('allow_all preset × route', () => {
  const until = '2099-01-01T00:00:00.000Z';
  beforeAll(() => {
    const on = { permissions_presets: { allow_all: until } };
    mdb.repos.config.put(syncPresetKeys({}, on, 'global', Date.now()) as never);
  });
  afterAll(() => mdb.repos.config.put({}));

  const opened = (who: 'cg' | 'cA' | 'cB', route: RouteDef): boolean => {
    if (expected(who, route) === 'allow') return true;
    if (!route.scopes.includes('owner') || !allowAllOpens(route)) return false;
    if (who === 'cg') return true;
    return who === 'cA' && namesProject(route);
  };
  const rows = routeList
    .filter((r) => !r.scopes.includes('public'))
    .flatMap((route) => (['cg', 'cA', 'cB'] as const).map((who) => ({ route, who })));

  it.each(rows.map((c) => [`${c.route.method} ${c.route.path} as ${c.who}`, c] as const))('%s', async (_n, c) => {
    const res = await app.inject({
      method: c.route.method,
      url: url(c.route),
      remoteAddress: '203.0.113.9',
      headers: { authorization: `Bearer ${secrets[c.who]}` },
    });
    if (opened(c.who, c.route)) expect([401, 403], res.body).not.toContain(res.statusCode);
    else expect(res.statusCode, res.body).toBe(403);
  });
});

/**
 * Owner-only stays owner-only (task VM-1928): with every capability allowed to every role on the global layer, no
 * run or controller reaches a never-list route it lacks the scope for. One exception, by design: `execNode` (the
 * global controller's standing scope; a layer may grant `nodes.exec` to others, the preset never does).
 */
describe('never-list × a layer allowing everything', () => {
  beforeAll(() => {
    const all = { '*': 'allow' };
    const roles = ['dev', 'project_controller', 'global_controller'];
    mdb.repos.config.put({ permissions: Object.fromEntries(roles.map((r) => [r, all])) } as never);
  });
  afterAll(() => mdb.repos.config.put({}));

  const rows = routeList
    .filter((r) => r.scopes.includes('owner') && !allowAllOpens(r) && r.operationId !== 'execNode')
    .flatMap((route) => (['cg', 'cA', 'runA'] as const).map((who) => ({ route, who })))
    .filter((c) => expected(c.who, c.route) !== 'allow');

  it('lists the never-list routes', () => expect(rows.length).toBeGreaterThan(60));

  it.each(rows.map((c) => [`${c.route.method} ${c.route.path} as ${c.who}`, c] as const))('%s', async (_n, c) => {
    const res = await app.inject({
      method: c.route.method,
      url: url(c.route),
      remoteAddress: '203.0.113.9',
      headers: { authorization: `Bearer ${secrets[c.who]}` },
    });
    expect(res.statusCode, res.body).toBe(403);
  });
});
