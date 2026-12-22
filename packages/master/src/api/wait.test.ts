// `POST /wait` and the MCP `wait_for` tool (task VM-809): server-side waits with a cap, the reads under the caller's
// own scope.
/* eslint-disable @typescript-eslint/no-explicit-any -- JSON answers are inspected loosely in assertions */
import { WAIT_MAX_S } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import pino from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { buildApp } from '../app.js';
import { TokenService } from '../auth/tokens.js';
import type { MasterDatabase } from '../db/index.js';
import { loadEnv } from '../env.js';
import { FakeGitProvider } from '../git/index.js';

let mdb: MasterDatabase;
let app: FastifyInstance;
let owner: string;
let ctlShop: string;
let ctlOther: string;
let shopId: string;

beforeEach(async () => {
  mdb = memoryDb();
  const tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens,
    git: new FakeGitProvider('vibem'),
  });
  shopId = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' }).id;
  const other = mdb.repos.projects.create({ slug: 'other', name: 'Other' });
  ctlShop = tokens.create({ scope: `controller:${shopId}` }).secret;
  ctlOther = tokens.create({ scope: `controller:${other.id}` }).secret;
});
afterEach(async () => {
  await app.close();
  mdb.close();
});

const newRun = (status: string) =>
  mdb.repos.runs.create({
    project_id: shopId,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status,
  } as never);

const wait = async (body: object, bearer = owner) => {
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/wait',
    headers: { authorization: `Bearer ${bearer}` },
    payload: body,
  });
  return { status: res.statusCode, body: res.json() as any };
};

describe('POST /wait (VM-809)', () => {
  it('answers at once when reached, and after timeout_s with the current state otherwise', async () => {
    const done = newRun('succeeded');
    const r = await wait({ kind: 'run', id: done.id });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ outcome: 'reached', state: `run ${done.id} succeeded`, item: { id: done.id } });

    const running = newRun('running');
    const once = await wait({ kind: 'run', id: running.id, timeout_s: 0 });
    expect(once.body).toMatchObject({ outcome: 'timeout', state: `run ${running.id} running` });
    // The state changes while the server waits.
    setTimeout(() => mdb.repos.runs.update(running.id, { status: 'failed' } as never), 300);
    const later = await wait({ kind: 'run', id: running.id, timeout_s: 5 });
    expect(later.body).toMatchObject({ outcome: 'reached', state: `run ${running.id} failed` });
    expect(later.body.waited_ms).toBeGreaterThanOrEqual(250);
    expect(later.body.waited_ms).toBeLessThan(5000);
    // A run waited for `running` that already ended: never.
    expect((await wait({ kind: 'run', id: done.id, until: 'running' })).body.outcome).toBe('never');
  });

  it('caps the wait and refuses incomplete specs', async () => {
    expect((await wait({ kind: 'run', id: 'x', timeout_s: WAIT_MAX_S + 1 })).status).toBe(400);
    const noId = await wait({ kind: 'node' });
    expect(noId.status).toBe(400);
    expect(JSON.stringify(noId.body)).toContain('node waits need an id');
    expect((await wait({ kind: 'run', id: 'x', until: 'whenever' })).status).toBe(400);
    expect((await wait({ kind: 'artifact', name: '*.png' })).status).toBe(400);
  });

  it("reads under the caller's scope: a controller of another project cannot wait for the run", async () => {
    const run = newRun('succeeded');
    expect((await wait({ kind: 'run', id: run.id }, ctlShop)).body.outcome).toBe('reached');
    const foreign = await wait({ kind: 'run', id: run.id }, ctlOther);
    expect(foreign.status).toBeGreaterThanOrEqual(403);
    expect(foreign.status).toBeLessThan(405);
    expect((await wait({ kind: 'run', id: '01J00000000000000000000000' })).status).toBe(404);
  });

  it('a node that has not joined yet is pending, not an error', async () => {
    const r = await wait({ kind: 'node', id: 'ghost', timeout_s: 0 });
    expect(r.body).toMatchObject({ outcome: 'timeout', state: 'node ghost not joined yet', item: null });
    const node = mdb.repos.nodes.create({ name: 'ghost', arch: 'arm64' } as never);
    // Joined, but its agent never connected: not online yet (VM-2375).
    expect((await wait({ kind: 'node', id: 'ghost', timeout_s: 0 })).body).toMatchObject({
      outcome: 'timeout',
      state: 'node ghost unreachable',
    });
    mdb.repos.nodes.recordHeartbeat(node.id, { at: new Date().toISOString() } as never);
    expect((await wait({ kind: 'node', id: 'ghost' })).body).toMatchObject({ outcome: 'reached' });
  });

  it('is the MCP tool wait_for', async () => {
    const rpc = async (method: string, params: object) =>
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1/vibem-mcp',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${owner}` },
          payload: { jsonrpc: '2.0', id: 1, method, params },
        })
      ).json() as any;
    const list = await rpc('tools/list', {});
    const tool = list.result.tools.find((t: any) => t.name === 'wait_for');
    expect(tool).toBeDefined();
    expect(tool.inputSchema.properties.body.properties.timeout_s.maximum).toBe(WAIT_MAX_S);
    const run = newRun('running');
    setTimeout(() => mdb.repos.runs.update(run.id, { status: 'succeeded' } as never), 200);
    const res = await rpc('tools/call', { name: 'wait_for', arguments: { body: { kind: 'run', id: run.id } } });
    expect(res.result.isError).toBeUndefined();
    expect(res.result.structuredContent).toMatchObject({ outcome: 'reached', state: `run ${run.id} succeeded` });
  });
});
