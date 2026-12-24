// VM-2948: a write whose entity has no version refuses `If-Match` instead of ignoring it. The compiler finds a handler
// that checks a version on an unmarked route; the last test finds a mark whose handler checks nothing.
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { routeList, type Run } from '@vibem/shared';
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
let tokens: TokenService;
let owner: string;

beforeAll(async () => {
  mdb = memoryDb();
  tokens = new TokenService({ repos: mdb.repos });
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

type Refusal = { error?: { code: string; details?: Record<string, unknown> } };
async function call(method: string, url: string, ifMatch?: string, payload?: object, token = owner) {
  const res = await app.inject({
    method: method as 'GET',
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${token}`, ...(ifMatch ? { 'if-match': ifMatch } : {}) },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as Refusal };
}
const refused = (operation: string) => ({
  status: 400,
  body: { error: { code: 'bad_request', details: { reason: 'if_match_unsupported', operation } } },
});

describe('If-Match on a write without a version (VM-2948)', () => {
  it('is refused and changes nothing; `*` and no header pass', async () => {
    const node = mdb.repos.nodes.create({ name: 'pi', arch: 'arm64' });
    const url = `/nodes/${node.id}/env/LEVEL`;
    const before = JSON.stringify(mdb.repos.nodes.get(node.id));
    expect(await call('PUT', url, '"1"', { value: 'debug' })).toMatchObject(refused('setNodeEnv'));
    expect(JSON.stringify(mdb.repos.nodes.get(node.id))).toBe(before);
    expect((await call('PUT', url, '*', { value: 'debug' })).status).toBe(200);
    expect((await call('PUT', url, undefined, { value: 'info' })).status).toBe(200);
  });

  it('is refused on deletes, creates and the sign-in routes; a read ignores it', async () => {
    expect(await call('DELETE', '/templates/web', '"1"')).toMatchObject(refused('deleteTemplate'));
    expect(await call('POST', '/projects', '"1"', { name: 'Two' })).toMatchObject(refused('createProject'));
    expect(await call('DELETE', '/auth/sessions/x', '"1"')).toMatchObject(refused('deleteAuthSession'));
    expect((await call('GET', '/projects/shop', '"9"')).status).toBe(200);
  });

  it('files no owner card for a call the API would refuse again', async () => {
    const p = mdb.repos.projects.list().find((x) => x.slug === 'shop')!;
    const run = mdb.repos.runs.create({
      project_id: p.id,
      mode: 'controller',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
    } as never) as Run;
    const session = tokens.create({ scope: `controller:${p.id}`, name: `run ${run.id}` }).secret;
    const control = await call('DELETE', '/templates/web', undefined, undefined, session);
    expect(control.body.error?.details, JSON.stringify(control)).toHaveProperty('owner_action_request');
    expect(await call('DELETE', '/templates/api', '"1"', undefined, session)).toMatchObject(refused('deleteTemplate'));
  });

  it('every marked route is a write whose handler checks the version', () => {
    const dir = fileURLToPath(new URL('../src/api/', import.meta.url));
    const source = readdirSync(dir)
      .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))
      .map((f) => readFileSync(dir + f, 'utf8'))
      .join('\n');
    // One block per registration; `action(…)` is the shared handler of the task and project actions.
    const blocks = source.split(/(?=\bregisterRoute\(|\n {2}action\(routes)/);
    const unchecked = routeList
      .filter((r) => r.ifMatch)
      .filter((r) => {
        const own = blocks.filter((b) =>
          new RegExp(`^\\s*(registerRoute\\(\\s*api,\\s*|action\\()routes\\.${r.operationId}\\b`).test(b),
        );
        return r.method === 'GET' || !own.some((b) => /ifMatch|expectVersion|\baction\(/.test(b));
      })
      .map((r) => r.operationId);
    expect(unchecked).toEqual([]);
  });
});
