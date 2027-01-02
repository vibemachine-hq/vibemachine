// A repo on a git integration without a provider record (Forgejo, Bitbucket) needs no secret while that integration is
// there (VM-3176): no hold, no "needs secrets" card; the card comes and goes with the integration.
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { buildApp } from '../app.js';
import { TokenService } from '../auth/tokens.js';
import { applyDataMigrations, DATA_MIGRATIONS } from '../db/data-migrations.js';
import type { MasterDatabase } from '../db/index.js';
import { loadEnv } from '../env.js';
import { SecretVault } from '../secrets/index.js';

let db: MasterDatabase;
let app: FastifyInstance;
let owner: string;

beforeEach(async () => {
  db = memoryDb();
  await applyDataMigrations(db, DATA_MIGRATIONS, { ephemeral: true });
  const tokens = new TokenService({ repos: db.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db,
    tokens,
    vault: new SecretVault({ repos: db.repos, key: Buffer.alloc(32, 9) }),
  } as never);
  await app.ready();
});
afterEach(async () => {
  await app.close();
  db.close();
});

const api = async (method: string, url: string, payload?: object) => {
  const res = await app.inject({
    method: method as never,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${owner}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: (res.body ? res.json() : null) as Record<string, any> }; // eslint-disable-line
};
const cards = (projectId: string) =>
  db.repos.inbox
    .list({ project_id: projectId } as never)
    .filter((i) => i.dedup_key?.startsWith('needs-secrets:') && i.status !== 'resolved');

it('a healthy Forgejo integration is no missing git provider; a disabled one is, until it is back', async () => {
  const added = await api('POST', '/integrations', {
    name: 'forge',
    provider: 'forgejo',
    kinds: ['git'],
    url: 'http://192.0.2.10:3000',
    auth: { method: 'token', secret: { value: 'forge-token-value-not-real' } }, // secret-scan: allow (fake)
  });
  expect(added.status, JSON.stringify(added.body)).toBe(201);
  const p = db.repos.projects.create({ slug: 'shop', name: 'Shop', key_prefix: 'SH', git_provider: 'none' });
  const remote = 'http://192.0.2.10:3000/ann/probe.git';
  db.repos.repos.create({
    project_id: p.id,
    name: 'probe',
    role: 'code',
    remote,
    host: 'forge',
    provider_access: true,
  });
  const needs = async () => (await api('GET', `/projects/${p.id}/secret-needs`)).body;

  // Any event of the project looks again.
  expect((await api('PATCH', `/projects/${p.id}`, { description: 'x' })).status).toBe(200);
  expect(await needs()).toEqual({ missing: [], hold: null });
  expect(cards(p.id)).toEqual([]);

  expect((await api('PATCH', '/integrations/forge', { enabled: false })).status).toBe(200);
  expect((await needs()).missing).toEqual([{ name: 'forge', kind: 'git_provider', where: ['repo probe'] }]);
  expect(cards(p.id)).toHaveLength(1);
  expect((await api('PATCH', '/integrations/forge', { enabled: true })).status).toBe(200);
  expect(cards(p.id)).toEqual([]);
});
