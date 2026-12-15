/* eslint-disable @typescript-eslint/no-explicit-any -- API and config bodies are inspected loosely in assertions */
// VM-1993: a history revert of the global config publishes `config.changed` with `data: {reverted: true}` only — no
// `layer`, no `paths`. Every path-based reaction skips it: the update check (`updates.*`, app.ts:858), the tools
// preinstall and package re-sync on nodes (tools/preinstall.ts:498, packages/service.ts:327), budget holds
// (usage/budget.ts:207) and the run time-limit drift (runs/limit-drift.ts:52), so a reverted value takes effect late.
// Expected: "A change writes entity history … and a `config.changed` event `{layer, paths}`" (API.md PATCH /config).
import type { FastifyInstance } from 'fastify';
import { pino } from '../../../../packages/master/node_modules/pino/pino.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { FakeGitProvider } from '../../../../packages/master/src/git/index.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let mdb: MasterDatabase;
let app: FastifyInstance;
let owner: string;

beforeEach(async () => {
  mdb = memoryDb();
  const tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens,
    git: new FakeGitProvider(),
  });
});
afterEach(async () => {
  await app.close();
  mdb.close();
});

async function call(method: 'POST' | 'PATCH', url: string, payload: object) {
  const res = await app.inject({ method, url: `/api/v1${url}`, headers: { authorization: `Bearer ${owner}` }, payload });
  return { status: res.statusCode, body: res.json() as Record<string, any> };
}

describe('VM-1993 config.changed of a history revert', () => {
  it('names the layer and the changed paths like a patch does', async () => {
    expect((await call('PATCH', '/config', { budget: { daily_usd: 5 }, tools: { preinstall: ['jq'] } })).status).toBe(200);
    const v = mdb.repos.config.get()!.version;
    expect((await call('PATCH', '/config', { budget: { daily_usd: 50 }, tools: { preinstall: null } })).status).toBe(200);
    const changed = () => mdb.repos.events.list({ type: 'config.changed', limit: 50 });
    const patchEvent = changed().find((e) => (e.data as { paths?: string[] }).paths?.includes('budget.daily_usd'));
    expect(patchEvent?.data).toMatchObject({ layer: 'global' });

    const res = await call('POST', '/history/revert', { entity: 'config', id: 'global', version: v });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const ev = changed().find((e) => (e.data as { reverted?: boolean }).reverted === true)!;
    expect(ev, JSON.stringify(changed().map((e) => e.data))).toBeDefined();
    expect(ev.data, `revert event ${JSON.stringify(ev)}`).toMatchObject({
      layer: 'global',
      paths: expect.arrayContaining(['budget.daily_usd', 'tools.preinstall']),
    });
  });
});
