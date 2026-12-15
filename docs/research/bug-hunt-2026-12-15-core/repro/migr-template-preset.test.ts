/* eslint-disable @typescript-eslint/no-explicit-any -- API and config bodies are inspected loosely in assertions */
// VM-1993: VM-1929 moved the danger switches from `controllers.*` to `permissions_presets` (+ allow keys in
// `permissions`/`permissions_until`), but save-as-template still strips only `controllers` (template-service.ts
// NOT_COPIED). A template saved while a project preset is on carries the preset; applying it is a config patch that
// may not set a preset (403), so the template's whole config is skipped with a note.
// Expected: "Settings a saved template never copies: danger switches, …" (template-service.ts:36; SPEC §17.14).
import type { Project, ProjectTemplate } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from '../../../../packages/master/node_modules/pino/pino.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../../../packages/master/src/app.js';
import { AuthService, type PasswordHasher } from '../../../../packages/master/src/auth/index.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { FakeGitProvider } from '../../../../packages/master/src/git/index.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

const fakeHasher: PasswordHasher = { hash: async (p) => `fake:${p}`, verify: async (h, p) => h === `fake:${p}` };
const PASSWORD = 'owner-password-1'; // secret-scan: allow (fake)

let db: MasterDatabase;
let app: FastifyInstance;
let owner: string;

async function call<T = Record<string, any>>(method: 'GET' | 'POST' | 'PATCH', url: string, payload?: object) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${owner}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as T };
}

beforeEach(async () => {
  db = memoryDb();
  db.repos.owner.initialize(`fake:${PASSWORD}`);
  const tokens = new TokenService({ repos: db.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  const env = loadEnv({ VIBEM_ROLE: 'master' });
  app = await buildApp({
    env,
    logger: pino({ level: 'silent' }),
    db,
    tokens,
    auth: new AuthService({ repos: db.repos, hasher: fakeHasher, trustedCidrs: env.trustedCidrs }),
    git: new FakeGitProvider(),
  });
});
afterEach(async () => {
  await app.close();
  db.close();
});

describe('VM-1993 save-as-template while a project danger preset is on', () => {
  it('the template carries no preset and its config still applies to a new project', async () => {
    const src = (await call<Project>('POST', '/projects', { name: 'Source' })).body;
    expect((await call('PATCH', '/projects/source/config', { gates: ['deploy'] })).status).toBe(200);
    const on = await call('POST', '/config/danger', {
      switch: 'allow_security_changes',
      on: true,
      project: src.slug,
      password: PASSWORD,
      revert_after_minutes: 60,
    });
    expect(on.status, JSON.stringify(on.body)).toBe(200);

    const saved = await call<ProjectTemplate>('POST', '/projects/source/template', { name: 'mine' });
    expect(saved.status, JSON.stringify(saved.body)).toBe(201);
    const cfg = saved.body.bundle.config as Record<string, unknown>;
    const dst = await call<Project & { notes?: string[] }>('POST', '/projects', { name: 'Copy', template: 'mine' });
    expect(dst.status, JSON.stringify(dst.body)).toBe(201);
    const copied = (await call<{ data: Record<string, any> }>('GET', '/projects/copy/config')).body.data;
    // The owner's ordinary setting travels with the template ...
    expect(copied.gates, `template config ${JSON.stringify(cfg).slice(0, 300)}; new project ${JSON.stringify(copied)}`).toEqual(['deploy']);
    // ... and the danger preset does not.
    expect(cfg.permissions_presets).toBeUndefined();
  });
});
