/* eslint-disable @typescript-eslint/no-explicit-any -- API and config bodies are inspected loosely in assertions */
// VM-1993: PATCH /config builds its writer with the caller's explicit permissions (`config.write_security`, …), so an
// owner's `permissions.global_controller.config.write_security: deny` closes the security keys for the global
// controller. A history revert/undo builds its writer from the token kind only ({owner, globalController}), so the
// global controller's standing rights apply again and it can set a security key back to an older value.
// Expected: "permissions.<role> (VM-898): an explicit false closes its keys whatever standing right or switch would
// open them" (config/service.ts checkOwnerOnly; SPEC §12); a revert "follows the rules of PATCH /config" (§17.18).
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
let globalCtl: string;

beforeEach(async () => {
  mdb = memoryDb();
  const tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  globalCtl = tokens.create({ scope: 'controller:global' }).secret;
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

async function call(method: 'GET' | 'POST' | 'PATCH', url: string, payload: object | undefined, bearer: string) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${bearer}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as Record<string, any> };
}
const version = () => mdb.repos.config.get()?.version ?? 0;
const policy = () => ((mdb.repos.config.get()?.data ?? {}) as Record<string, any>).network?.default?.policy;

describe("VM-1993 history revert and the owner's explicit deny of config.write_security", () => {
  it('the global controller cannot set network back to full by a revert when a patch is refused', async () => {
    // The owner closes the security keys for the global controller (explicit deny beats its standing rights).
    const deny = { permissions: { global_controller: { config: { write_security: 'deny' } } } };
    expect((await call('PATCH', '/config', deny, owner)).status).toBe(200);
    expect((await call('PATCH', '/config', { network: { default: { policy: 'full' } } }, owner)).status).toBe(200);
    const open = version();
    expect((await call('PATCH', '/config', { network: { default: { policy: 'none' } } }, owner)).status).toBe(200);

    // A patch by the global controller is refused, as the deny says.
    const patch = await call('PATCH', '/config', { network: { default: { policy: 'full' } } }, globalCtl);
    expect(patch.status, JSON.stringify(patch.body)).toBe(403);

    // The same change through a revert to the owner's earlier version.
    const res = await call('POST', '/history/revert', { entity: 'config', id: 'global', version: open }, globalCtl);
    expect(res.status, `revert ${JSON.stringify(res.body).slice(0, 200)}; policy now ${policy()}`).toBe(403);
    expect(policy()).toBe('none');
  });
});
