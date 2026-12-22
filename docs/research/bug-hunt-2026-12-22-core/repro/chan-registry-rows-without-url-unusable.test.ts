// VM-2222: a GHCR, Docker Hub or Harbor integration made the way its dialog and SPEC §17.44.2 describe (ghcr/dockerhub
// have no URL field, Harbor's images project is `settings.project`) cannot be the registry: every use answers 409
// `incomplete`, although Test of the same integration passes. Expected: SPEC §17.44.5 lists `harbor`, `ghcr`, `github`
// and `dockerhub` for the `registry` role; the adapters know their host and default namespace (`ghcrFacet`, `credentialFacet`).
import { ExtensionRegistry } from '../../../../packages/shared/src/index.js';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { FakeGitProvider } from '../../../../packages/master/src/git/fake.js';
import type { FetchLike } from '../../../../packages/master/src/git/fetch.js';
import { createLogger } from '../../../../packages/master/src/logger.js';
import { Redactor } from '../../../../packages/master/src/redact.js';
import { HarborRegistryAdapter } from '../../../../packages/master/src/registry/harbor-adapter.js';
import { OciRegistryAdapter } from '../../../../packages/master/src/registry/oci-adapter.js';
import { RegistryService } from '../../../../packages/master/src/registry/service.js';
import { SecretVault } from '../../../../packages/master/src/secrets/index.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

const TOKEN = 'fake-registry-token-not-real-0123'; // secret-scan: allow (fake)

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

  /** Adds the integration, makes it the project's registry and asks for a registry test (no node is connected). */
  async function use(row: Record<string, unknown>) {
    const created = await api('POST', '/integrations', { name: 'reg', kinds: ['registry'], ...row });
    expect(created.statusCode, created.body).toBe(201);
    const role = await api('PATCH', '/projects/shop/config', { integrations: { roles: { registry: 'reg' } } });
    expect(role.statusCode, role.body).toBe(200);
    const res = await api('POST', '/registry/test', { project: 'shop' });
    const err = res.json().error as { message: string; details: { reason: string } };
    return `${err.details.reason}: ${err.message}`;
  }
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
  });

  it('dockerhub with the Docker ID and a token', async () => {
    expect(
      await use({ provider: 'dockerhub', auth: { method: 'basic', username: 'team', secret: { value: TOKEN } } }),
    ).toMatch(usable);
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
      auth: { method: 'basic', username: 'robot$team+ci', secret: { value: TOKEN } },
      settings: { project: 'team', namespace: 'team' },
    });
    expect(created.statusCode, created.body).toBe(201);
    db.repos.config.put({ integrations: { roles: { registry: 'images' } } } as never);
    const adapters = new ExtensionRegistry();
    adapters.registerBuiltin('adapter', new HarborRegistryAdapter({ fetch }));
    adapters.registerBuiltin('adapter', new OciRegistryAdapter({ fetch }));
    const svc = new RegistryService({ repos: db.repos, gitProviders: { list: () => [] }, vault, adapters });
    await svc.facet().repositories('team/');
    expect(seen).toEqual(['/api/v2.0/projects/team/repositories']);
  });
});
