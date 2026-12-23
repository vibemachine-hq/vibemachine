/**
 * VM-2222: a project's SSH deploy key is the vault secret `VIBEM_DEPLOY_KEY_<project id>`. The secrets export writes it
 * under that name, and the import on another master stores it under the same name, although the project has a new id
 * there (a project import gives new ids). The project then generates a new key, which no remote knows: every SSH repo
 * refuses it. The old key stays in the vault and can be neither renamed nor deleted (409, "manage it with git key rotate").
 * Expected: API.md `POST /secrets/export`: "deploy keys go along"; projects "are matched by slug, then id".
 */
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { pino } from '../../../../packages/master/node_modules/pino/pino.js';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { Redactor } from '../../../../packages/master/src/redact.js';
import { SecretVault } from '../../../../packages/master/src/secrets/vault.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

const PASS = 'a long test passphrase'; // secret-scan: allow (fake)

interface World {
  db: MasterDatabase;
  app: FastifyInstance;
  call: (method: 'GET' | 'POST' | 'DELETE', url: string, body?: object) => Promise<{ status: number; body: unknown }>;
}
let dir: string;
let a: World;
let b: World;

async function world(start: number): Promise<World> {
  const db = memoryDb(start);
  const tokens = new TokenService({ repos: db.repos });
  const owner = tokens.create({ scope: 'owner' }).secret;
  const vault = new SecretVault({ repos: db.repos, key: randomBytes(32), redactor: new Redactor() });
  const app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master', VIBEM_DATA_DIR: dir }),
    logger: pino({ level: 'silent' }),
    db,
    tokens,
    vault,
  });
  return {
    db,
    app,
    async call(method, url, body) {
      const headers = { authorization: `Bearer ${owner}` };
      const res = await app.inject({ method, url: `/api/v1${url}`, headers, ...(body ? { payload: body } : {}) });
      return { status: res.statusCode, body: res.json() };
    },
  };
}
beforeEach(async () => {
  dir = mkdtempSync('/tmp/hunt/auth-');
  a = await world(Date.parse('2026-11-24T10:00:00Z'));
  b = await world(Date.parse('2026-11-25T10:00:00Z'));
});
afterEach(async () => {
  for (const w of [a, b]) {
    await w.app.close();
    w.db.close();
  }
  rmSync(dir, { recursive: true, force: true });
});

/** Moves the vault of master A to master B, where the project `shop` exists with its own id; both deploy keys. */
async function move() {
  const old = a.db.repos.projects.create({ slug: 'shop', name: 'Shop' });
  const before = await a.call('GET', `/projects/${old.id}/deploy-key`);
  expect(before.status, JSON.stringify(before.body)).toBe(200);
  await a.call('POST', '/secrets', { name: 'NPM_TOKEN', value: 'npm-fake-value', project_ids: ['shop'] }); // secret-scan: allow (fake)
  const project = b.db.repos.projects.create({ slug: 'shop', name: 'Shop' });
  const { file } = (await a.call('POST', '/secrets/export', { passphrase: PASS })).body;
  const done = await b.call('POST', '/secrets/import', { file, passphrase: PASS });
  expect(done.status, JSON.stringify(done.body)).toBe(200);
  return { old, project, fingerprint: before.body.fingerprint as string };
}

it('control: an ordinary secret of the project arrives with the project of the new master', async () => {
  const { project } = await move();
  expect(b.db.repos.secrets.get('NPM_TOKEN')?.project_ids).toEqual([project.id]);
});
it('the project keeps its deploy key on the new master', async () => {
  const { project, fingerprint } = await move();
  const now = await b.call('GET', `/projects/${project.id}/deploy-key`);
  expect(now.body.fingerprint).toBe(fingerprint);
});
it('no key is left behind that the owner cannot delete', async () => {
  const { old, project } = await move();
  await b.call('GET', `/projects/${project.id}/deploy-key`);
  const left = b.db.repos.secrets.get(`VIBEM_DEPLOY_KEY_${old.id}`);
  const del = left ? (await b.call('DELETE', `/secrets/${left.name}`)).status : 200;
  expect(del).toBe(200);
});
