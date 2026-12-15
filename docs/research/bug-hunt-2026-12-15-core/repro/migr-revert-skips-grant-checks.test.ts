/* eslint-disable @typescript-eslint/no-explicit-any -- API and config bodies are inspected loosely in assertions */
// VM-1993: a history revert of a config layer writes the old version after checkConfigLayerWrite only (owner-only keys
// and danger switches). It skips the rest of PATCH /config: a dangerous permission grant comes back without the
// owner's confirmation (409 dangerous_grant) and without the `permissions.changed` audit, and `full_access` turns on
// without the `project.full_access` audit event. Expected: "A revert of a config layer … follows the rules of
// PATCH /config (VM-603)" (SPEC §17.18); dangerous grants need ?confirm_danger and every change of permissions* is
// audited as permissions.changed (SPEC §12, VM-900); full_access changes are audited as project.full_access (SPEC §3.1,
// decision 67, VM-36).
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

async function call(method: 'GET' | 'POST' | 'PATCH', url: string, payload?: object) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${owner}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as Record<string, any> };
}
const version = () => mdb.repos.config.get()?.version ?? 0;
const events = (type: string) => mdb.repos.events.list({ type });

describe('VM-1993 history revert of the global config and the PATCH /config rules it skips', () => {
  it('a dangerous grant brought back by a revert needs the confirmation (or is at least audited)', async () => {
    const grant = { permissions: { global_controller: { nodes: { host_exec: 'allow' } } } };
    expect((await call('PATCH', '/config?confirm_danger=1', grant)).status).toBe(200);
    const granted = version();
    expect((await call('PATCH', '/config', { permissions: null })).status).toBe(200);
    const audits = events('permissions.changed').length;

    const res = await call('POST', '/history/revert', { entity: 'config', id: 'global', version: granted });
    const stored = (mdb.repos.config.get()?.data ?? {}) as Record<string, any>;
    const why = `revert ${res.status}; stored ${JSON.stringify(stored)}; permissions.changed events ${audits} → ${events('permissions.changed').length}`;
    // Like PATCH /config without ?confirm_danger: refused with 409 dangerous_grant …
    expect(res.status, why).toBe(409);
    // … and whatever it answers, a grant that reached the layer is audited.
    if (stored.permissions) expect(events('permissions.changed').length, why).toBeGreaterThan(audits);
  });

  it('full_access turned on by a revert is audited as project.full_access', async () => {
    expect((await call('PATCH', '/config', { full_access: true })).status).toBe(200);
    const on = version();
    expect((await call('PATCH', '/config', { full_access: false })).status).toBe(200);
    const before = events('project.full_access').length;
    expect(before).toBe(2);

    const res = await call('POST', '/history/revert', { entity: 'config', id: 'global', version: on });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const effective = (await call('GET', '/config?effective=1')).body.effective as { full_access: boolean };
    expect(effective.full_access).toBe(true);
    const after = events('project.full_access');
    expect(after.length, `events ${JSON.stringify(after.map((e) => [e.actor, e.summary]))}`).toBe(before + 1);
  });
});
