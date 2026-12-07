// GHCR and Docker Hub registry adapters (task VM-836) on the adapter contract and the registry contract:
//  - in the normal gate against the fakes of `fake-cloud-registries.ts` (their APIs and /v2/ over the master's real
//    built-in registry), and
//  - live with the owner's test accounts (owner check, never in the gate; pushes, reads and deletes in a test
//    namespace): GHCR with VIBEM_IT_GHCR_TOKEN (classic PAT: write:packages, delete:packages) + VIBEM_IT_GHCR_OWNER
//    [+ VIBEM_IT_GHCR_SCOPED_TOKEN with read:packages only]; Docker Hub with VIBEM_IT_DOCKERHUB_USER +
//    VIBEM_IT_DOCKERHUB_TOKEN (read, write, delete) [+ VIBEM_IT_DOCKERHUB_NAMESPACE, VIBEM_IT_DOCKERHUB_SCOPED_TOKEN
//    read-only].
import { ExtensionRegistry, type IntegrationConfig } from '@vibem/shared';
import { afterAll, describe, expect, it } from 'vitest';
import type { FetchLike } from '../src/git/fetch.js';
import { GitHubIntegrationAdapter } from '../src/git/github-adapter.js';
import { Redactor } from '../src/redact.js';
import { CatalogError } from '../src/registry/catalog.js';
import { DockerhubRegistryAdapter, dockerhubNamespace } from '../src/registry/dockerhub-adapter.js';
import { GhcrRegistryAdapter, ghcrCapabilities, ghcrOwner } from '../src/registry/ghcr-adapter.js';
import { OciRegistryAdapter } from '../src/registry/oci-adapter.js';
import { RegistryService } from '../src/registry/service.js';
import { SecretVault } from '../src/secrets/index.js';
import { memoryDb } from './db.js';
import { startFakeDockerhub, startFakeGhcr, type FakeService } from './fake-cloud-registries.js';
import { contractConfig, describeIntegrationAdapterContract, type ContractScenario } from './integration-contract.js';
import { describeRegistryFacetContract } from './registry-contract.js';

const refused: FetchLike = () =>
  Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }));

const fakes: FakeService[] = [];
afterAll(async () => {
  for (const f of fakes.splice(0)) await f.close();
});
const keep = <T extends FakeService>(f: T): T => (fakes.push(f), f);

// ── GHCR ────────────────────────────────────────────────────────────────────

const GH_TOKEN = 'fake-gh-write-token-not-real'; // secret-scan: allow (fake)
const GH_READ = 'fake-gh-read-token-not-real'; // secret-scan: allow (fake)
const GH_FINE = 'fake-gh-fine-grained-not-real'; // secret-scan: allow (fake)

const ghcr = () =>
  startFakeGhcr({
    orgs: ['vibem-org'],
    tokens: {
      [GH_TOKEN]: { login: 'vibem-bot', scopes: ['repo', 'write:packages', 'delete:packages'] },
      [GH_READ]: { login: 'vibem-reader', scopes: ['read:packages'] },
      [GH_FINE]: { login: 'vibem-bot', scopes: null },
    },
  }).then(keep);

const ghConfig = (token: string, settings: Record<string, unknown> = { owner: 'vibem-org' }): IntegrationConfig =>
  contractConfig({ name: 'ghcr', kinds: ['registry'] }, token, { url: null, settings });

describeIntegrationAdapterContract('ghcr on the fake GHCR', {
  async setup(scenario: ContractScenario) {
    if (scenario === 'unreachable')
      return { adapter: new GhcrRegistryAdapter({ fetch: refused }), config: ghConfig(GH_TOKEN) };
    const f = await ghcr();
    const adapter = new GhcrRegistryAdapter({ fetch: f.fetch });
    if (scenario === 'missing_scopes') {
      return {
        adapter,
        config: ghConfig(GH_READ),
        missing: { capability: 'registry.push', scopes: ['write:packages'] },
      };
    }
    return { adapter, config: ghConfig(scenario === 'ok' ? GH_TOKEN : 'wrong-gh-token-not-real') };
  },
});

describeRegistryFacetContract('ghcr on the fake GHCR (organisation owner)', async () => {
  const f = await ghcr();
  const adapter = new GhcrRegistryAdapter({ fetch: f.fetch });
  return {
    facet: adapter.facets.registry(ghConfig(GH_TOKEN)),
    rejected: adapter.facets.registry(ghConfig('wrong-gh-token-not-real')),
    fetch: f.fetch,
    secrets: [GH_TOKEN],
  };
});

// The GitHub git integration serves GHCR too: its registry facet is the same.
describeRegistryFacetContract('github adapter registry facet on the fake GHCR (user owner)', async () => {
  const f = await ghcr();
  const adapter = new GitHubIntegrationAdapter({ fetch: f.fetch });
  const cfg = (token: string) =>
    contractConfig({ name: 'github', kinds: ['git', 'registry'] }, token, {
      url: null,
      settings: { owner: 'vibem-bot' },
    });
  return {
    facet: adapter.facets.registry(cfg(GH_TOKEN)),
    rejected: adapter.facets.registry(cfg('wrong-gh-token-not-real')),
    fetch: f.fetch,
    secrets: [GH_TOKEN],
  };
});

describe('ghcr adapter (VM-836)', () => {
  it('capabilities follow the classic scopes; write implies read', () => {
    const by = (s: string[]) => Object.fromEntries(ghcrCapabilities(new Set(s)).map((c) => [c.name, c.ok]));
    expect(by(['write:packages'])).toEqual({
      'registry.pull': true,
      'registry.push': true,
      'registry.delete': false,
      'registry.catalog': true,
    });
    expect(by([])).toEqual({
      'registry.pull': false,
      'registry.push': false,
      'registry.delete': false,
      'registry.catalog': false,
    });
  });

  it('refuses a fine-grained token with the reason; the owner defaults to the login name', async () => {
    const f = await ghcr();
    expect(await new GhcrRegistryAdapter({ fetch: f.fetch }).test(ghConfig(GH_FINE))).toMatchObject({
      ok: false,
      reachable: true,
      error: expect.stringMatching(/classic personal access token/),
    });
    expect(ghcrOwner({ settings: {}, auth: { username: 'Vibem-Bot' } as IntegrationConfig['auth'] })).toBe('vibem-bot');
  });

  it('a token without delete:packages: cleanup gets `unsupported` naming the scope', async () => {
    const f = await ghcr();
    const facet = new GhcrRegistryAdapter({ fetch: f.fetch }).facets.registry(ghConfig(GH_TOKEN));
    // Push with the write token, delete with the read token.
    const { pushContractImage, CONTRACT_IMAGE } = await import('./registry-contract.js');
    await pushContractImage(
      f.fetch,
      facet.origin,
      'vibem-org/x-run',
      'v1',
      facet.login({ sub: 't', repos: ['*'], ttlMs: 1 }),
    );
    const reader = new GhcrRegistryAdapter({ fetch: f.fetch }).facets.registry(ghConfig(GH_READ));
    const err = await reader.remove('vibem-org/x-run', CONTRACT_IMAGE.digest).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CatalogError);
    expect(err).toMatchObject({ reason: 'unsupported', message: expect.stringMatching(/delete:packages/) });
  });
});

// ── Docker Hub ──────────────────────────────────────────────────────────────

const HUB_USER = 'vibembot';
const HUB_PAT = 'fake-hub-write-token-not-real'; // secret-scan: allow (fake)
const HUB_READ = 'fake-hub-read-token-not-real'; // secret-scan: allow (fake)

const dockerhub = () =>
  startFakeDockerhub({
    accounts: {
      [HUB_USER]: { secret: HUB_PAT, actions: ['pull', 'push', 'delete'] },
      vibemreader: { secret: HUB_READ, actions: ['pull'] },
    },
  }).then(keep);

const hubConfig = (user: string, secret: string, settings: Record<string, unknown> = {}): IntegrationConfig =>
  contractConfig({ name: 'dockerhub', kinds: ['registry'] }, secret, {
    url: null,
    settings,
    auth: { method: 'basic', username: user },
  });

describeIntegrationAdapterContract('dockerhub on the fake Docker Hub', {
  async setup(scenario: ContractScenario) {
    if (scenario === 'unreachable') {
      return { adapter: new DockerhubRegistryAdapter({ fetch: refused }), config: hubConfig(HUB_USER, HUB_PAT) };
    }
    const f = await dockerhub();
    const adapter = new DockerhubRegistryAdapter({ fetch: f.fetch });
    if (scenario === 'missing_scopes') {
      return {
        adapter,
        config: hubConfig('vibemreader', HUB_READ),
        missing: { capability: 'registry.push', scopes: ['push'] },
      };
    }
    return {
      adapter,
      config: hubConfig(HUB_USER, scenario === 'ok' ? HUB_PAT : 'wrong-hub-token-not-real'),
    };
  },
});

describeRegistryFacetContract('dockerhub on the fake Docker Hub', async () => {
  const f = await dockerhub();
  const adapter = new DockerhubRegistryAdapter({ fetch: f.fetch });
  return {
    facet: adapter.facets.registry(hubConfig(HUB_USER, HUB_PAT)),
    rejected: adapter.facets.registry(hubConfig(HUB_USER, 'wrong-hub-token-not-real')),
    fetch: f.fetch,
    secrets: [HUB_PAT],
  };
});

describe('dockerhub adapter (VM-836)', () => {
  it('images are named docker.io/<namespace>/…; the namespace defaults to the Docker ID', async () => {
    const f = await dockerhub();
    const facet = new DockerhubRegistryAdapter({ fetch: f.fetch }).facets.registry(
      hubConfig(HUB_USER, HUB_PAT, { namespace: 'VibemOrg' }),
    );
    expect(facet).toMatchObject({ host: 'docker.io', origin: 'https://registry-1.docker.io', namespace: 'vibemorg' });
    expect(dockerhubNamespace({ settings: {}, auth: { username: 'Me' } as IntegrationConfig['auth'] })).toBe('me');
  });

  it('push and pull come from the token the registry grants (no write); delete is unknown until a cleanup', async () => {
    const f = await dockerhub();
    const r = await new DockerhubRegistryAdapter({ fetch: f.fetch }).test(hubConfig(HUB_USER, HUB_PAT));
    const by = new Map(r.capabilities.map((c) => [c.name, c]));
    expect(by.get('registry.push')?.ok).toBe(true);
    expect(by.get('registry.delete')).toMatchObject({ ok: false, detail: expect.stringMatching(/not detectable/) });
    expect(f.seen.some((s) => s.startsWith('PUT') || s.startsWith('DELETE') || s.includes('/blobs/uploads'))).toBe(
      false,
    );
  });

  it('a read-only token: cleanup gets `unsupported` naming the delete permission', async () => {
    const f = await dockerhub();
    const writer = new DockerhubRegistryAdapter({ fetch: f.fetch }).facets.registry(hubConfig(HUB_USER, HUB_PAT));
    const { pushContractImage, CONTRACT_IMAGE } = await import('./registry-contract.js');
    await pushContractImage(
      f.fetch,
      writer.origin,
      'vibembot/x-run',
      'v1',
      writer.login({ sub: 't', repos: ['*'], ttlMs: 1 }),
    );
    const reader = new DockerhubRegistryAdapter({ fetch: f.fetch }).facets.registry(
      hubConfig('vibemreader', HUB_READ, { namespace: HUB_USER }),
    );
    const err = await reader.remove('vibembot/x-run', CONTRACT_IMAGE.digest).catch((e: unknown) => e);
    expect(err).toMatchObject({ reason: 'unsupported', message: expect.stringMatching(/delete permission/) });
  });
});

// ── the registry setting on these providers ──────────────────────────────────

describe('external registry settings on ghcr.io and docker.io go through their adapters (VM-836)', () => {
  it('run image access and the catalog use the GHCR / Docker Hub APIs', async () => {
    const gh = await ghcr();
    const hub = await dockerhub();
    const both: FetchLike = (url, init) =>
      /github\.com|ghcr\.io/.test(url) ? gh.fetch(url, init) : hub.fetch(url, init);
    const db = memoryDb();
    try {
      const vault = new SecretVault({ repos: db.repos, key: Buffer.alloc(32, 8), redactor: new Redactor() });
      vault.put({ name: 'GH', value: GH_TOKEN });
      vault.put({ name: 'HUB', value: HUB_PAT });
      const project = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
      const adapters = new ExtensionRegistry();
      adapters.registerBuiltin('adapter', new GhcrRegistryAdapter({ fetch: both }));
      adapters.registerBuiltin('adapter', new DockerhubRegistryAdapter({ fetch: both }));
      adapters.registerBuiltin('adapter', new OciRegistryAdapter({ fetch: refused }));
      const svc = new RegistryService({ repos: db.repos, gitProviders: { list: () => [] }, vault, adapters });

      db.repos.config.put({
        registry: {
          kind: 'external',
          url: 'https://ghcr.io',
          namespace: 'vibem-org',
          username: 'vibem-bot',
          secret: 'GH',
        },
      } as never);
      expect(svc.imageAccess(project).access).toMatchObject({
        registry: 'ghcr.io',
        prefix: 'ghcr.io/vibem-org/shop-',
        username: 'vibem-bot',
        password: GH_TOKEN,
      });
      expect(await svc.facet(project).repositories('vibem-org/')).toEqual([]);
      expect(gh.seen).toContain(
        'GET api.github.com/orgs/vibem-org/packages?package_type=container&per_page=100&page=1',
      );

      db.repos.config.put({
        registry: {
          kind: 'external',
          url: 'https://docker.io',
          namespace: 'vibembot',
          username: HUB_USER,
          secret: 'HUB',
        },
      } as never);
      expect(svc.imageAccess(project).access).toMatchObject({
        registry: 'docker.io',
        prefix: 'docker.io/vibembot/shop-',
        username: HUB_USER,
        password: HUB_PAT,
      });
      expect(await svc.facet(project).repositories('vibembot/')).toEqual([]);
      expect(hub.seen).toContain('GET hub.docker.com/v2/namespaces/vibembot/repositories?page_size=100&page=1');
    } finally {
      db.close();
    }
  });
});

// ── live with the owner's test accounts (owner check) ───────────────────────

const GHCR_TOKEN = process.env.VIBEM_IT_GHCR_TOKEN; // secret-scan: allow (env reference)
const GHCR_OWNER = process.env.VIBEM_IT_GHCR_OWNER;
if (GHCR_TOKEN && GHCR_OWNER) {
  const scoped = process.env.VIBEM_IT_GHCR_SCOPED_TOKEN; // secret-scan: allow (env reference)
  const live = (token: string) =>
    contractConfig({ name: 'ghcr', kinds: ['registry'] }, token, { url: null, settings: { owner: GHCR_OWNER } });
  describeIntegrationAdapterContract('ghcr live', {
    setup(scenario: ContractScenario) {
      if (scenario === 'unreachable') {
        return { adapter: new GhcrRegistryAdapter({ fetch: refused }), config: live(GHCR_TOKEN) };
      }
      if (scenario === 'missing_scopes') {
        return scoped
          ? { adapter: new GhcrRegistryAdapter(), config: live(scoped), missing: { capability: 'registry.push' } }
          : null;
      }
      return {
        adapter: new GhcrRegistryAdapter(),
        config: live(scenario === 'ok' ? GHCR_TOKEN : 'wrong-gh-token-not-real'),
      };
    },
  });
  describeRegistryFacetContract('ghcr live', () => {
    const adapter = new GhcrRegistryAdapter();
    return {
      facet: adapter.facets.registry(live(GHCR_TOKEN)),
      rejected: adapter.facets.registry(live('wrong-gh-token-not-real')),
      fetch: (url, init) => fetch(url, init),
      secrets: [GHCR_TOKEN],
      repository: `vibem-contract-${Date.now().toString(36)}`,
    };
  });
}

const HUB_LIVE_USER = process.env.VIBEM_IT_DOCKERHUB_USER;
const HUB_LIVE_TOKEN = process.env.VIBEM_IT_DOCKERHUB_TOKEN; // secret-scan: allow (env reference)
if (HUB_LIVE_USER && HUB_LIVE_TOKEN) {
  const ns = process.env.VIBEM_IT_DOCKERHUB_NAMESPACE;
  const scoped = process.env.VIBEM_IT_DOCKERHUB_SCOPED_TOKEN; // secret-scan: allow (env reference)
  const live = (secret: string) => hubConfig(HUB_LIVE_USER, secret, ns ? { namespace: ns } : {});
  describeIntegrationAdapterContract('dockerhub live', {
    setup(scenario: ContractScenario) {
      if (scenario === 'unreachable') {
        return { adapter: new DockerhubRegistryAdapter({ fetch: refused }), config: live(HUB_LIVE_TOKEN) };
      }
      if (scenario === 'missing_scopes') {
        return scoped
          ? { adapter: new DockerhubRegistryAdapter(), config: live(scoped), missing: { capability: 'registry.push' } }
          : null;
      }
      return {
        adapter: new DockerhubRegistryAdapter(),
        config: live(scenario === 'ok' ? HUB_LIVE_TOKEN : 'wrong-hub-token-not-real'),
      };
    },
  });
  describeRegistryFacetContract('dockerhub live', () => {
    const adapter = new DockerhubRegistryAdapter();
    return {
      facet: adapter.facets.registry(live(HUB_LIVE_TOKEN)),
      rejected: adapter.facets.registry(live('wrong-hub-token-not-real')),
      fetch: (url, init) => fetch(url, init),
      secrets: [HUB_LIVE_TOKEN],
      repository: 'vibem-contract-run',
    };
  });
}
