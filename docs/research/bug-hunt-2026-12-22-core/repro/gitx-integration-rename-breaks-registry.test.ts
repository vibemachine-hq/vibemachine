// VM-2222: renaming an integration that serves as the container registry breaks the registry. The role
// `integrations.roles.registry` keeps the old name; RegistryService.effective() looks the row up by its current name
// only and answers 409 "the registry role names the integration …, which does not exist". The same happens to the row
// `registry-<slug>` the registry migration (VM-1695) made: it names its Gitea in `settings.git_provider`.
// Expected: API.md GET /projects/:id/integrations "a renamed integration's old name keeps resolving", SPEC §17.44.1
// `name` ("renameable with the usual alias"), and the rename dialog ("the old name keeps resolving for a while").
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { ExtensionRegistry, NoGitProvider, type JsonObject } from '../../../../packages/shared/src/index.js';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import { applyDataMigrations, DATA_MIGRATIONS } from '../../../../packages/master/src/db/data-migrations.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { createLogger } from '../../../../packages/master/src/logger.js';
import { SecretVault } from '../../../../packages/master/src/secrets/index.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let db: MasterDatabase;
let app: FastifyInstance;
let owner: string;

beforeEach(async () => {
  db = memoryDb();
  // An installation from before VM-1695: a Gitea, the platform's registry on it, one project with its own login.
  db.repos.gitProviders.create({
    name: 'home',
    kind: 'gitea',
    url: 'https://gitea.example.com',
    owner: 'org',
    token_secret: 'GITEA_TOKEN',
  } as never);
  db.repos.config.put({ registry: { kind: 'gitea', namespace: 'images', username: 'bot', secret: 'PKG' } });
  for (const slug of ['shop', 'blog', 'docs']) db.repos.projects.create({ slug, name: slug });
  db.repos.projects.update(db.repos.projects.getBySlug('shop')!.id, {
    config_overrides: { registry: { username: 'shop-bot', secret: 'SHOP_PKG' } } as JsonObject,
  });
  await applyDataMigrations(db, DATA_MIGRATIONS, { ephemeral: true });
  const tokens = new TokenService({ repos: db.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  const extensions = new ExtensionRegistry();
  extensions.registerBuiltin('git', new NoGitProvider());
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master', VIBEM_GIT_PROVIDER: 'none' }),
    logger: createLogger({ level: 'silent' } as never),
    vault: new SecretVault({ repos: db.repos, key: Buffer.alloc(32, 9) }),
    db,
    tokens,
    extensions,
  });
  await app.ready();
  for (const name of ['GITEA_TOKEN', 'PKG', 'SHOP_PKG'])
    await api('POST', '/secrets', { name, value: `fake-value-of-${name.toLowerCase()}` }); // secret-scan: allow (fake)
  // An added registry, used by one project.
  await api('POST', '/integrations', {
    name: 'images',
    provider: 'oci',
    kinds: ['registry'],
    url: 'https://registry.example.com',
    auth: { method: 'basic', username: 'bot', secret: { value: 'fake-registry-password' } }, // secret-scan: allow (fake)
    settings: { namespace: 'acme' },
  });
  await api('PATCH', '/projects/docs/config', { integrations: { roles: { registry: 'images' } } });
});
afterEach(async () => {
  await app.close();
  db.close();
});

async function api(method: string, url: string, payload?: unknown) {
  const res = await app.inject({
    method: method as never,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${owner}` },
    ...(payload !== undefined ? { payload: payload as never } : {}),
  });
  return { status: res.statusCode, body: res.json() };
}
/** The registry test of a project: with no node connected it stops at the node, once the registry itself is known. */
async function registryOf(project: string) {
  const { status, body } = await api('POST', '/registry/test', { project });
  return { status, reason: body.error.details.reason, message: body.error.message };
}
const KNOWN = { status: 409, reason: 'node_unavailable' };

it('control: before a rename every project has its registry', async () => {
  expect(await registryOf('docs')).toMatchObject(KNOWN);
  expect(await registryOf('blog')).toMatchObject(KNOWN);
  expect(await registryOf('shop')).toMatchObject(KNOWN);
});

it('control: after the rename the project page still shows the registry under its new name', async () => {
  expect((await api('PATCH', '/integrations/images', { name: 'images-eu' })).status).toBe(200);
  const roles = (await api('GET', '/projects/docs/integrations')).body.roles as { role: string; effective: unknown }[];
  expect(roles.find((r) => r.role === 'registry')).toMatchObject({ effective: [{ name: 'images-eu' }], warnings: [] });
});

it('a renamed registry integration stays the registry of the project that uses it', async () => {
  expect((await api('PATCH', '/integrations/images', { name: 'images-eu' })).status).toBe(200);
  expect(await registryOf('docs')).toMatchObject(KNOWN);
});

it('a renamed Gitea stays the registry of the platform (global role)', async () => {
  expect((await api('PATCH', '/integrations/home', { name: 'forge' })).status).toBe(200);
  expect(await registryOf('blog')).toMatchObject(KNOWN);
});

it('a renamed Gitea stays the registry of a project with its own registry login (row registry-shop)', async () => {
  expect((await api('PATCH', '/integrations/home', { name: 'forge' })).status).toBe(200);
  expect(await registryOf('shop')).toMatchObject(KNOWN);
});
