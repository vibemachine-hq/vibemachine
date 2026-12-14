// History revert of config (task VM-603): a revert goes through the rules of PATCH /config — owner-only keys stay the
// owner's, and danger switches are never turned back on by a revert (that needs the password, POST /config/danger).
import type { DangerState, Project } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { AuthService, type PasswordHasher } from '../src/auth/index.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider } from '../src/git/index.js';
import { memoryDb } from './db.js';

const fakeHasher: PasswordHasher = { hash: async (p) => `fake:${p}`, verify: async (h, p) => h === `fake:${p}` };
const PASSWORD = 'owner-password-1';

let mdb: MasterDatabase;
let app: FastifyInstance;
let owner: string;
let globalCtl: string;
let projectCtl: string;
let project: Project;

beforeEach(async () => {
  mdb = memoryDb();
  mdb.repos.owner.initialize(`fake:${PASSWORD}`);
  const tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  globalCtl = tokens.create({ scope: 'controller:global' }).secret;
  project = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
  projectCtl = tokens.create({ scope: `controller:${project.id}` }).secret;
  const env = loadEnv({ VIBEM_ROLE: 'master' });
  app = await buildApp({
    env,
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens,
    auth: new AuthService({ repos: mdb.repos, hasher: fakeHasher, trustedCidrs: env.trustedCidrs }),
    git: new FakeGitProvider(),
  });
});
afterEach(async () => {
  await app.close();
  mdb.close();
});

async function call<T = Record<string, unknown>>(method: string, url: string, payload?: object, bearer = owner) {
  const res = await app.inject({
    method: method as 'POST',
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${bearer}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as T & { error?: { code: string; message: string } } };
}
const configVersion = () => mdb.repos.config.get()?.version ?? 0;
const revert = (version: number, bearer = owner, entity = 'config', id = 'global') =>
  call('POST', '/history/revert', { entity, id, version }, bearer);
const active = async () => (await call<DangerState>('GET', '/config/danger')).body.active.map((a) => a.switch);

describe('history revert of config (VM-603)', () => {
  it('never turns a danger switch back on — not for the owner without the password, not for a controller', async () => {
    expect((await call('PATCH', '/config', { context: { repo_map_tokens: 1200 } })).status).toBe(200);
    const plain = configVersion();
    const on = await call('POST', '/config/danger', {
      switch: 'allow_security_changes',
      on: true,
      password: PASSWORD,
      revert_after_minutes: 60,
    });
    expect(on.status, JSON.stringify(on.body)).toBe(200);
    const onVersion = configVersion();
    expect((await call('POST', '/config/danger', { switch: 'allow_security_changes', on: false })).status).toBe(200);
    expect(await active()).toEqual([]);

    const byOwner = await revert(onVersion);
    expect(byOwner.status, JSON.stringify(byOwner.body)).toBe(403);
    expect(byOwner.body.error?.message).toMatch(/danger switches are turned on only with the owner password/);
    expect(byOwner.body.error?.message).toMatch(/a revert may only turn them off/);
    // A controller never writes the presets' markers at all.
    const byController = await revert(onVersion, globalCtl);
    expect(byController.status).toBe(403);
    expect(byController.body.error?.message).toMatch(/only the owner can change permissions_presets/);
    expect(await active()).toEqual([]);

    // Turning one off by a revert is fine (the owner reverts to the version before it was on).
    expect(
      (
        await call('POST', '/config/danger', {
          switch: 'allow_security_changes',
          on: true,
          password: PASSWORD,
          revert_after_minutes: 60,
        })
      ).status,
    ).toBe(200);
    const res = await revert(plain);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await active()).toEqual([]);
  });

  it("owner-only keys of the global layer stay the owner's through a revert", async () => {
    expect((await call('PATCH', '/config', { workflow: { max_dev_runs: 3 } })).status).toBe(200);
    const three = configVersion();
    expect((await call('PATCH', '/config', { workflow: { max_dev_runs: 5 } })).status).toBe(200);
    const refused = await revert(three, globalCtl);
    expect(refused.status).toBe(403);
    expect(refused.body.error?.message).toMatch(/only the owner can change workflow/);
    expect((await call<{ data: { workflow: { max_dev_runs: number } } }>('GET', '/config')).body).toBeTruthy();
    expect((mdb.repos.config.get()?.data as { workflow: { max_dev_runs: number } }).workflow.max_dev_runs).toBe(5);
    // The global controller may still revert what its standing rights cover; the owner reverts anything.
    expect((await revert(three)).status).toBe(200);
    expect((mdb.repos.config.get()?.data as { workflow: { max_dev_runs: number } }).workflow.max_dev_runs).toBe(3);
  });

  it("a project's config overrides follow the same rules through a project revert", async () => {
    expect((await call('PATCH', `/projects/${project.slug}/config`, { gates: ['deploy'] })).status).toBe(200);
    const before = mdb.repos.projects.get(project.id)!.version;
    expect((await call('PATCH', `/projects/${project.slug}/config`, { gates: ['deploy', 'publish'] })).status).toBe(
      200,
    );
    const refused = await revert(before, projectCtl, 'project', project.slug);
    expect(refused.status, JSON.stringify(refused.body)).toBe(403);
    expect(refused.body.error?.message).toMatch(/only the owner can change gates/);
    expect((await revert(before, owner, 'project', project.slug)).status).toBe(200);
  });
});
