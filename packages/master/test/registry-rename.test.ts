/**
 * A renamed integration stays the container registry of the platform and the projects that use it (task VM-2454): the
 * rename rewrites the roles of every config layer and the Gitea a `registry-<slug>` row (VM-1695) names, and a name
 * renamed away before that still resolves (SPEC §17.44.1).
 */
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ExtensionRegistry, NoGitProvider, type JsonObject } from '@vibem/shared';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import { applyDataMigrations, DATA_MIGRATIONS } from '../src/db/data-migrations.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { createLogger } from '../src/logger.js';
import { SecretVault } from '../src/secrets/index.js';
import { memoryDb } from './db.js';
import { seedGitProviders } from './legacy-git-providers.js';

let db: MasterDatabase;
let app: FastifyInstance;
let owner: string;

beforeEach(async () => {
  db = memoryDb();
  // An installation from before VM-1695: a Gitea, the platform's registry on it, one project with its own login.
  seedGitProviders(db, [
    { name: 'home', kind: 'gitea', url: 'https://gitea.example.com', owner: 'org', token_secret: 'GITEA_TOKEN' },
  ]);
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

const role = (project?: string) => {
  const layer = project ? db.repos.projects.getBySlug(project)!.config_overrides : db.repos.config.get()!.data;
  return (layer as { integrations: { roles: { registry?: string } } }).integrations.roles.registry;
};

it('the stored names follow, so another integration may take the old one', async () => {
  // A role may name the integration in another case.
  await api('PATCH', '/projects/docs/config', { integrations: { roles: { registry: 'Images' } } });
  await api('PATCH', '/integrations/images', { name: 'images-eu' });
  expect(role('docs')).toBe('images-eu');
  await api('PATCH', '/integrations/home', { name: 'forge' });
  expect(role()).toBe('forge');
  expect(role('shop')).toBe('registry-shop');
  expect(db.repos.integrations.byName('registry-shop')!.settings.git_provider).toBe('forge');
  // Neither newcomer is a registry with all it needs: a role still naming it would answer `incomplete`.
  for (const name of ['images', 'home']) {
    const res = await api('POST', '/integrations', {
      name,
      provider: 'oci',
      kinds: ['registry'],
      url: 'https://other.example.com',
    });
    expect(res.status).toBe(201);
  }
  for (const project of ['docs', 'blog', 'shop']) expect(await registryOf(project)).toMatchObject(KNOWN);
});

it('a Gitea renamed through the old git provider API keeps its roles too', async () => {
  expect((await api('PATCH', '/git/providers/home', { name: 'forge' })).status).toBe(200);
  // Before and after the mirror moved the integration row.
  expect(await registryOf('blog')).toMatchObject(KNOWN);
  expect(await registryOf('shop')).toMatchObject(KNOWN);
  await vi.waitFor(() => expect(db.repos.integrations.byName('forge')).toBeDefined());
  expect(role()).toBe('forge');
  expect(await registryOf('blog')).toMatchObject(KNOWN);
  expect(await registryOf('shop')).toMatchObject(KNOWN);
});

it('names left behind by a rename before VM-2454 resolve through the former name', async () => {
  await api('PATCH', '/integrations/images', { name: 'images-eu' });
  await api('PATCH', '/integrations/home', { name: 'forge' });
  db.repos.projects.update(db.repos.projects.getBySlug('docs')!.id, {
    config_overrides: { integrations: { roles: { registry: 'images' } } } as JsonObject,
  });
  db.repos.config.put({ integrations: { roles: { registry: 'home' } } });
  const own = db.repos.integrations.byName('registry-shop')!;
  db.repos.integrations.update(own.id, { settings: { ...own.settings, git_provider: 'home' } });
  for (const project of ['docs', 'blog', 'shop']) expect(await registryOf(project)).toMatchObject(KNOWN);
});
