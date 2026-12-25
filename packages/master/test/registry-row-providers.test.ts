// VM-2393: the `registry` role on GHCR, GitHub, Docker Hub, Harbor and Forgejo integrations made the way their dialog and
// SPEC §17.44.2 describe them: host, namespace, login and catalog come from the row's own provider. They answered 409
// `incomplete` although Test of the same integration passed. A row that cannot be a registry is refused by the role.
import { ExtensionRegistry } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { UNKNOWN_HEALTH } from '../src/db/repositories/integrations.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider } from '../src/git/fake.js';
import type { FetchLike } from '../src/git/fetch.js';
import { createLogger } from '../src/logger.js';
import { Redactor } from '../src/redact.js';
import { HarborRegistryAdapter } from '../src/registry/harbor-adapter.js';
import { OciRegistryAdapter } from '../src/registry/oci-adapter.js';
import { RegistryService } from '../src/registry/service.js';
import { SecretVault } from '../src/secrets/index.js';
import { memoryDb } from './db.js';

const TOKEN = 'fake-registry-token-not-real-0123'; // secret-scan: allow (fake)

const ROW = {
  name: 'reg',
  capabilities: [],
  allowed_projects: [],
  enabled: true,
  mcp: { enabled: false },
  health: UNKNOWN_HEALTH,
  source: 'owner' as const,
  migrated_table: null,
  migrated_key: null,
};

describe('registry role on the registry providers of SPEC §17.44.5', () => {
  let db: MasterDatabase;
  let app: FastifyInstance;
  let owner: string;
  let vault: SecretVault;

  beforeEach(async () => {
    db = memoryDb();
    const tokens = new TokenService({ repos: db.repos });
    owner = tokens.create({ scope: 'owner' }).secret;
    const redactor = new Redactor();
    db.repos.projects.create({ slug: 'shop', name: 'Shop' });
    vault = new SecretVault({ repos: db.repos, key: Buffer.alloc(32, 9), redactor });
    app = await buildApp({
      env: loadEnv({ VIBEM_ROLE: 'master' }),
      logger: createLogger({ level: 'silent', redactor }),
      redactor,
      vault,
      db,
      tokens,
      git: new FakeGitProvider(),
    });
    await app.ready();
  });
  afterEach(async () => {
    await app.close();
    db.close();
  });

  const api = (method: string, url: string, payload?: unknown) =>
    app.inject({
      method: method as never,
      url: `/api/v1${url}`,
      headers: { authorization: `Bearer ${owner}` },
      ...(payload !== undefined ? { payload: payload as never } : {}),
    });

  /** Adds the integration and makes it the project's registry. */
  async function assign(row: Record<string, unknown>) {
    const created = await api('POST', '/integrations', { name: 'reg', kinds: ['registry'], ...row });
    expect(created.statusCode, created.body).toBe(201);
    return api('PATCH', '/projects/shop/config', { integrations: { roles: { registry: 'reg' } } });
  }

  /** …and asks for a registry test (no node is connected). */
  async function use(row: Record<string, unknown>) {
    const role = await assign(row);
    expect(role.statusCode, role.body).toBe(200);
    const res = await api('POST', '/registry/test', { project: 'shop' });
    const err = res.json().error as { message: string; details: { reason: string } };
    return `${err.details.reason}: ${err.message}`;
  }
  /** What a run or node gets for the project's images. */
  const access = () =>
    new RegistryService({ repos: db.repos, gitProviders: { list: () => [] }, vault }).imageAccess(
      db.repos.projects.resolve('shop')!,
    ).access;
  // The setting is fine and the test only lacks a node.
  const usable = /^node_unavailable: /;

  it('control: an oci row with a URL and a namespace is usable', async () => {
    expect(
      await use({
        provider: 'oci',
        url: 'https://ghcr.io',
        auth: { method: 'basic', username: 'bot', secret: { value: TOKEN } },
        settings: { namespace: 'team' },
      }),
    ).toMatch(usable);
  });

  it('ghcr with a token and its owner', async () => {
    expect(
      await use({
        provider: 'ghcr',
        auth: { method: 'token', secret: { value: TOKEN } },
        settings: { owner: 'team' },
      }),
    ).toMatch(usable);
    expect(access()).toMatchObject({ registry: 'ghcr.io', prefix: 'ghcr.io/team/shop-', username: 'team' });
  });

  it('dockerhub with the Docker ID and a token', async () => {
    expect(
      await use({ provider: 'dockerhub', auth: { method: 'basic', username: 'team', secret: { value: TOKEN } } }),
    ).toMatch(usable);
    expect(access()).toMatchObject({ registry: 'docker.io', prefix: 'docker.io/team/shop-', username: 'team' });
  });

  it('harbor with its URL, robot account and project', async () => {
    expect(
      await use({
        provider: 'harbor',
        url: 'https://registry.example.com',
        auth: { method: 'basic', username: 'robot$team+ci', secret: { value: TOKEN } },
        settings: { project: 'team' },
      }),
    ).toMatch(usable);
    expect(access()).toMatchObject({
      registry: 'registry.example.com',
      prefix: 'registry.example.com/team/shop-',
      username: 'robot$team+ci',
      password: TOKEN,
    });
  });

  it('one GitHub integration serves git and GHCR', async () => {
    db.repos.integrations.create({
      ...ROW,
      provider: 'github',
      kinds: ['git', 'registry'],
      url: 'https://github.com',
      auth: { method: 'token', username: null, secret: vault.put({ name: 'GH', value: TOKEN }).name, extra: {} },
      settings: { owner: 'Team' },
    });
    db.repos.config.put({ integrations: { roles: { registry: 'reg' } } } as never);
    expect(access()).toMatchObject({ prefix: 'ghcr.io/team/shop-', username: 'team', password: TOKEN });
  });

  it('a Forgejo serves its packages with its owner and token', async () => {
    expect(
      await use({
        provider: 'forgejo',
        url: 'https://forgejo.example.com',
        auth: { method: 'token', secret: { value: TOKEN } },
        settings: { owner: 'team' },
      }),
    ).toMatch(usable);
    expect(access()).toMatchObject({ prefix: 'forgejo.example.com/team/shop-', username: 'team' });
  });

  it('a GitHub App is no registry login: its private key never becomes a password', async () => {
    db.repos.integrations.create({
      ...ROW,
      provider: 'github',
      kinds: ['git', 'registry'],
      url: 'https://github.com',
      auth: { method: 'app', username: null, secret: vault.put({ name: 'APP_KEY', value: TOKEN }).name, extra: {} },
      settings: { owner: 'team', app_id: '1' },
    });
    const role = await api('PATCH', '/projects/shop/config', { integrations: { roles: { registry: 'reg' } } });
    expect(role.statusCode).toBe(400);
    expect(role.json().error.message).toContain('GitHub App, which GHCR does not accept');
    // Also when the role names it already.
    db.repos.config.put({ integrations: { roles: { registry: 'reg' } } } as never);
    expect(access()).toBeNull();
  });

  it('the role refuses a row that lacks what the registry needs, naming the dialog field and the setting', async () => {
    const role = await assign({ provider: 'ghcr', auth: { method: 'token', secret: { value: TOKEN } } });
    expect(role.statusCode).toBe(400);
    expect(role.json().error).toMatchObject({
      message: expect.stringContaining('reg has no namespace for the images: set "Owner" (settings.owner)') as string,
      details: { reason: 'incomplete' },
    });
  });

  it('a Harbor whose host name does not say "harbor" is still read through the Harbor API (robots cannot list /v2/_catalog)', async () => {
    const seen: string[] = [];
    const fetch: FetchLike = (url) => {
      seen.push(new URL(url).pathname);
      return Promise.resolve(new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } }));
    };
    const created = await api('POST', '/integrations', {
      name: 'images',
      kinds: ['registry'],
      provider: 'harbor',
      url: 'https://registry.example.com',
      auth: {
        method: 'basic',
        username: 'robot$team+ci',
        secret: { value: TOKEN },
        extra: { pull_secret: { value: 'pull-robot-not-real' } }, // secret-scan: allow (fake)
      },
      settings: { project: 'team', pull_robot: 'robot$team+pull' },
    });
    expect(created.statusCode, created.body).toBe(201);
    db.repos.config.put({ integrations: { roles: { registry: 'images' } } } as never);
    const adapters = new ExtensionRegistry();
    adapters.registerBuiltin('adapter', new HarborRegistryAdapter({ fetch }));
    adapters.registerBuiltin('adapter', new OciRegistryAdapter({ fetch }));
    const svc = new RegistryService({ repos: db.repos, gitProviders: { list: () => [] }, vault, adapters });
    const facet = svc.facet();
    await facet.repositories('team/');
    expect(seen).toEqual(['/api/v2.0/projects/team/repositories']);
    // A pull uses the read-only robot with the secret the dialog stores for it (VM-2883).
    const use = { sub: 'node', repos: [], ttlMs: 60_000 };
    expect(facet.login({ ...use, pullOnly: true })).toEqual({
      username: 'robot$team+pull',
      password: 'pull-robot-not-real',
    });
    expect(facet.login(use)).toEqual({ username: 'robot$team+ci', password: TOKEN });
  });
});
