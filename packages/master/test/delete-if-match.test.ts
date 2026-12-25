// VM-2366: DELETE honours `If-Match` on every versioned entity (API.md, Conventions): a stale version answers 409
// `version_conflict` with the current entity, which stays; the current version deletes it.
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider } from '../src/git/index.js';
import { memoryDb } from './db.js';

let mdb: MasterDatabase;
let app: FastifyInstance;
let owner: string;

beforeAll(async () => {
  mdb = memoryDb();
  const tokens = new TokenService({ repos: mdb.repos });
  mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
  owner = tokens.create({ scope: 'owner' }).secret;
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens,
    git: new FakeGitProvider(),
  });
});
afterAll(async () => {
  await app.close();
  mdb.close();
});

type Entity = { id: string; name: string; version: number };
type Body = Entity & { error?: { code: string; details?: { current?: Entity } } };

async function call(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: object, version?: number) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${owner}`, ...(version ? { 'if-match': `"${version}"` } : {}) },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as Body };
}

const skill = (description: string) => `---\nname: deploy\ndescription: ${description}\n---\nSteps.`;
const CASES: { what: string; path: string; ref?: 'name'; create: object; change: object }[] = [
  {
    what: 'pipeline',
    path: '/pipelines',
    create: { project: 'shop', yaml: "name: deploy\nsteps: [{name: s, target: {node: {}}, run: 'true'}]" },
    change: { description: 'y' },
  },
  {
    what: 'skill',
    path: '/skills',
    create: { project: 'shop', content: skill('one') },
    change: { content: skill('two') },
  },
  {
    what: 'MCP server',
    path: '/mcp',
    ref: 'name',
    create: { name: 'tracker', transport: 'http', url: 'https://mcp.example.com/x' },
    change: { description: 'y' },
  },
  {
    what: 'schedule',
    path: '/schedules',
    create: { project: 'shop', name: 'Nightly', cron: '0 3 * * *', action: { kind: 'create_task', title: 'Check' } },
    change: { cron: '0 4 * * *' },
  },
  {
    what: 'automation',
    path: '/automations',
    create: { name: 'Tell me', when: { events: ['task.done'] }, then: { kind: 'inbox', title: 'Done' } },
    change: { enabled: false },
  },
  {
    what: 'integration',
    path: '/integrations',
    create: { name: 'box', provider: 'ssh', url: 'https://box.example.com' },
    change: { name: 'box-2' },
  },
];

async function check(path: string, id: string, change: object) {
  const url = `${path}/${id}`;
  const before = (await call('GET', url)).body.version;
  const changed = await call('PATCH', url, change);
  expect(changed.status, JSON.stringify(changed.body)).toBe(200);
  expect(changed.body.version).toBeGreaterThan(before);

  const stale = await call('DELETE', url, undefined, before);
  expect([stale.status, stale.body.error?.code]).toEqual([409, 'version_conflict']);
  expect(stale.body.error?.details?.current?.version).toBe(changed.body.version);
  expect((await call('GET', url)).body.version).toBe(changed.body.version);

  expect((await call('DELETE', url, undefined, changed.body.version)).status).toBe(200);
  expect((await call('GET', url)).status).toBe(404);
}

describe('DELETE with If-Match (VM-2366)', () => {
  it.each(CASES)('a changed $what is kept', async ({ path, ref, create, change }) => {
    const made = await call('POST', path, create);
    expect(made.status, JSON.stringify(made.body)).toBeLessThan(300);
    await check(path, made.body[ref ?? 'id'], change);
  });

  it('a changed runbook is kept', async () => {
    const made = await call('POST', '/projects/shop/runbooks', { name: 'Rotate', prompt: 'Do it.' });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    await check('/runbooks', made.body.id, { prompt: 'Do it twice.' });
  });

  it('a changed node is kept', async () => {
    const node = mdb.repos.nodes.create({ name: 'pi', arch: 'arm64' });
    await check('/nodes', node.id, { labels: { room: 'office' } });
  });
});
