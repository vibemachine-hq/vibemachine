// The `harbor` registry adapter (task VM-835) on the adapter contract and the registry contract:
//  - in the normal gate against the fake Harbor of `fake-harbor.ts` (Harbor's API and /v2/ over the master's real
//    built-in registry, in process), and
//  - live against a real Harbor when one is given (a test Harbor on a node that fits it, nightly; see
//    `scripts/it-services.mjs ls`): VIBEM_IT_HARBOR_URL, VIBEM_IT_HARBOR_PROJECT, VIBEM_IT_HARBOR_USER +
//    VIBEM_IT_HARBOR_PASSWORD (a robot with pull, push, delete, list) and optionally VIBEM_IT_HARBOR_SCOPED_USER +
//    VIBEM_IT_HARBOR_SCOPED_PASSWORD (a robot with pull only).
import { ExtensionRegistry, type IntegrationConfig } from '@vibem/shared';
import { afterAll, describe, expect, it } from 'vitest';
import type { FetchLike } from '../src/git/fetch.js';
import { Redactor } from '../src/redact.js';
import { CatalogError } from '../src/registry/catalog.js';
import { HarborRegistryAdapter, harborCatalog, harborProject, isRobot } from '../src/registry/harbor-adapter.js';
import { OciRegistryAdapter } from '../src/registry/oci-adapter.js';
import { RegistryService } from '../src/registry/service.js';
import { SecretVault } from '../src/secrets/index.js';
import { memoryDb } from './db.js';
import { startFakeHarbor, type FakeHarbor, type HarborAction } from './fake-harbor.js';
import { contractConfig, describeIntegrationAdapterContract, type ContractScenario } from './integration-contract.js';
import { describeRegistryFacetContract } from './registry-contract.js';
import { setRegistry, type RegistryInput } from './registry-setting.js';

const ROBOT = 'robot$vibem+ci';
const SECRET = 'fake-robot-secret-not-real'; // secret-scan: allow (fake)
const READER = 'robot$vibem+reader';
const READER_SECRET = 'fake-reader-secret-not-real'; // secret-scan: allow (fake)
const ALL: HarborAction[] = ['pull', 'push', 'delete', 'list'];

const refused: FetchLike = () =>
  Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }));

const harbors: FakeHarbor[] = [];
afterAll(async () => {
  for (const h of harbors.splice(0)) await h.close();
});

async function fake(over: Partial<Parameters<typeof startFakeHarbor>[0]> = {}): Promise<FakeHarbor> {
  const h = await startFakeHarbor({
    project: 'vibem',
    accounts: {
      [ROBOT]: { secret: SECRET, actions: ALL },
      [READER]: { secret: READER_SECRET, actions: ['pull', 'list'] },
    },
    ...over,
  });
  harbors.push(h);
  return h;
}

function config(url: string, user: string, secret: string, settings: Record<string, unknown> = {}): IntegrationConfig {
  return contractConfig({ name: 'harbor', kinds: ['registry'] }, secret, {
    url,
    settings: { project: 'vibem', ...settings },
    auth: { method: 'basic', username: user },
  });
}

describeIntegrationAdapterContract('harbor on the fake Harbor', {
  async setup(scenario: ContractScenario) {
    if (scenario === 'unreachable') {
      return {
        adapter: new HarborRegistryAdapter({ fetch: refused }),
        config: config('https://harbor.example.com', ROBOT, SECRET),
      };
    }
    const h = await fake();
    const adapter = new HarborRegistryAdapter({ fetch: h.fetch });
    if (scenario === 'missing_scopes') {
      return {
        adapter,
        config: config(h.origin, READER, READER_SECRET),
        missing: { capability: 'registry.push', scopes: ['repository:push'] },
      };
    }
    return { adapter, config: config(h.origin, ROBOT, scenario === 'ok' ? SECRET : 'wrong-secret-not-real') };
  },
});

describeRegistryFacetContract('harbor on the fake Harbor (robot account)', async () => {
  const h = await fake();
  const adapter = new HarborRegistryAdapter({ fetch: h.fetch });
  return {
    facet: adapter.facets.registry(config(h.origin, ROBOT, SECRET)),
    rejected: adapter.facets.registry(config(h.origin, ROBOT, 'wrong-secret-not-real')),
    fetch: h.fetch,
    secrets: [SECRET],
  };
});

describe('harbor adapter (VM-835)', () => {
  it('names robot accounts, the version, the project setting (namespace accepted too)', async () => {
    const h = await fake();
    const r = await new HarborRegistryAdapter({ fetch: h.fetch }).test(config(h.origin, ROBOT, SECRET));
    expect(r).toMatchObject({ ok: true, version: 'v2.11.1-6b7ecba1', identity: `${ROBOT} (robot account)` });
    expect(r.capabilities.every((c) => c.ok)).toBe(true);
    expect(isRobot(ROBOT)).toBe(true);
    expect(isRobot('admin')).toBe(false);
    expect(harborProject({ settings: { namespace: 'team' } })).toBe('team');
    expect(harborProject({ settings: { project: 'p', namespace: 'team' } })).toBe('p');
  });

  it('a missing project or no access is a clear Test error; a retention policy is named', async () => {
    const h = await fake({ retentionId: 7 });
    const a = new HarborRegistryAdapter({ fetch: h.fetch });
    expect(await a.test(config(h.origin, ROBOT, SECRET, { project: 'nope' }))).toMatchObject({
      ok: false,
      reachable: true,
      error: 'Harbor has no project nope (create it in Harbor, or set settings.project)',
    });
    expect(await a.test(config(h.origin, ROBOT, SECRET, { project: '' }))).toMatchObject({
      ok: false,
      error: 'settings.project is not set',
    });
    const ok = await a.test(config(h.origin, ROBOT, SECRET));
    expect(ok.capabilities.find((c) => c.name === 'registry.delete')?.detail).toMatch(/retention policy \(id 7\)/);
  });

  it('without the permission API it falls back to a listing: push assumed, delete unknown', async () => {
    const h = await fake({ noPermissionApi: true });
    const r = await new HarborRegistryAdapter({ fetch: h.fetch }).test(config(h.origin, READER, READER_SECRET));
    const by = new Map(r.capabilities.map((c) => [c.name, c]));
    expect(by.get('registry.pull')?.ok).toBe(true);
    expect(by.get('registry.catalog')?.ok).toBe(true);
    expect(by.get('registry.push')).toMatchObject({ ok: true, detail: expect.stringMatching(/^assumed/) });
    expect(by.get('registry.delete')?.ok).toBe(false);
  });

  it('an index without a date of its own has its first platform image’s (VM-2262)', async () => {
    const artifacts: Record<string, object> = {
      '1.2': {
        digest: 'sha256:idx',
        size: 30,
        extra_attrs: {},
        references: [
          { child_digest: 'sha256:att', platform: { os: 'unknown' } },
          { child_digest: 'sha256:amd', platform: { os: 'linux' } },
        ],
      },
      'sha256:amd': { digest: 'sha256:amd', size: 20, extra_attrs: { created: '2026-12-10T00:00:00Z' } },
    };
    const fetch: FetchLike = (url) => {
      const ref = decodeURIComponent(new URL(String(url)).pathname.split('/artifacts/')[1] ?? '');
      return Promise.resolve(Response.json(artifacts[ref] ?? {}, { status: artifacts[ref] ? 200 : 404 }));
    };
    const target = { origin: 'https://harbor.example.com', username: ROBOT, password: SECRET };
    expect(await harborCatalog({ fetch }).manifest(target, 'vibem/shop-web', '1.2')).toEqual({
      digest: 'sha256:idx',
      size_bytes: 30,
      created: '2026-12-10T00:00:00Z',
      manifests: ['sha256:att', 'sha256:amd'],
    });
  });

  it('a robot without delete: cleanup gets `unsupported` with the permission to add', async () => {
    const h = await fake();
    const facet = new HarborRegistryAdapter({ fetch: h.fetch }).facets.registry(
      config(h.origin, READER, READER_SECRET),
    );
    const err = await facet.remove('vibem/x', `sha256:${'0'.repeat(64)}`).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CatalogError);
    expect(err).toMatchObject({ reason: 'unsupported', message: expect.stringMatching(/delete permission/) });
  });

  it('a robot as Harbor’s UI creates it (repository permissions only): project found by listing, artifact permissions named (VM-1181)', async () => {
    const UI = 'robot$vibem+ui';
    const UI_SECRET = 'fake-ui-secret-not-real'; // secret-scan: allow (fake)
    const NONE = 'robot$vibem+none';
    const NONE_SECRET = 'fake-none-secret-not-real'; // secret-scan: allow (fake)
    const h = await fake({
      accounts: {
        [UI]: { secret: UI_SECRET, actions: ALL, permissions: [] },
        [NONE]: { secret: NONE_SECRET, actions: [], permissions: [] },
      },
    });
    const a = new HarborRegistryAdapter({ fetch: h.fetch });
    const cfg = config(h.origin, UI, UI_SECRET);
    const r = await a.test(cfg);
    expect(r).toMatchObject({ ok: true, error: null });
    expect(h.seen).toContain('GET /api/v2.0/projects?name=vibem&page=1&page_size=100');
    const by = new Map(r.capabilities.map((c) => [c.name, c]));
    expect(by.get('registry.pull')?.ok).toBe(true);
    expect(by.get('registry.push')?.ok).toBe(true);
    expect(by.get('registry.delete')).toMatchObject({
      ok: false,
      missing_scopes: ['artifact:delete'],
      detail: 'the robot account lacks artifact delete in vibem',
    });
    expect(by.get('registry.catalog')).toMatchObject({
      ok: false,
      missing_scopes: ['artifact:list', 'artifact:read'],
      detail: 'the robot account lacks artifact list, artifact read in vibem',
    });
    expect(await a.health(cfg)).toEqual({ ok: true });
    // What the catalog and the cleanup then say: the permission to add.
    const facet = a.facets.registry(cfg);
    const del = await facet.remove('vibem/x', `sha256:${'0'.repeat(64)}`).catch((e: unknown) => e);
    expect(del).toMatchObject({ reason: 'unsupported', message: expect.stringMatching(/artifact delete permission/) });
    // A login with no permission in the project: not listed either, the 403 names what to give it.
    expect(await a.test(config(h.origin, NONE, NONE_SECRET))).toMatchObject({
      ok: false,
      error: expect.stringMatching(/no access to the Harbor project vibem \(403: give it project read/),
    });
  });

  it('pull-only logins use the read-only robot (settings.pull_robot + pull_secret), never the write secret', () => {
    const adapter = new HarborRegistryAdapter({ fetch: refused });
    const cfg = config('https://harbor.example.com', ROBOT, SECRET, { pull_robot: READER });
    const withPull = { ...cfg, auth: { ...cfg.auth, extra: { pull_secret: READER_SECRET } } };
    const use = { sub: 'join', repos: ['vibemachine'], ttlMs: 1000 };
    expect(adapter.facets.registry(withPull).login({ ...use, pullOnly: true })).toEqual({
      username: READER,
      password: READER_SECRET,
    });
    expect(adapter.facets.registry(cfg).login({ ...use, pullOnly: true })).toEqual({ username: null, password: null });
    expect(adapter.facets.registry(cfg).login(use)).toEqual({ username: ROBOT, password: SECRET });
  });

  it('an external registry setting on a Harbor host goes through the harbor adapter (run pushes, cleanup)', async () => {
    const h = await fake({ origin: 'https://harbor.example.com' });
    const db = memoryDb();
    try {
      const vault = new SecretVault({ repos: db.repos, key: Buffer.alloc(32, 6), redactor: new Redactor() });
      vault.put({ name: 'HARBOR', value: SECRET });
      setRegistry(db, {
        kind: 'external',
        url: h.origin,
        namespace: 'vibem',
        username: ROBOT,
        secret: 'HARBOR',
      } as RegistryInput);
      const project = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
      const adapters = new ExtensionRegistry();
      adapters.registerBuiltin('adapter', new HarborRegistryAdapter({ fetch: h.fetch }));
      adapters.registerBuiltin('adapter', new OciRegistryAdapter({ fetch: refused }));
      const svc = new RegistryService({ repos: db.repos, gitProviders: { list: () => [] }, vault, adapters });
      expect(svc.imageAccess(project).access).toMatchObject({
        registry: 'harbor.example.com',
        prefix: 'harbor.example.com/vibem/shop-',
        username: ROBOT,
        password: SECRET,
      });
      // The catalog goes to the Harbor API, not /v2/_catalog (robots cannot list it).
      expect(await svc.facet(project).repositories('vibem/')).toEqual([]);
      expect(h.seen).toContain('GET /api/v2.0/projects/vibem/repositories?page=1&page_size=100');
      expect(h.seen.some((s) => s.includes('_catalog'))).toBe(false);
    } finally {
      db.close();
    }
  });
});

// ── live against a real Harbor ───────────────────────────────────────────────

const LIVE_URL = process.env.VIBEM_IT_HARBOR_URL;
const LIVE_USER = process.env.VIBEM_IT_HARBOR_USER;
const LIVE_PASSWORD = process.env.VIBEM_IT_HARBOR_PASSWORD; // secret-scan: allow (env reference)
const LIVE_PROJECT = process.env.VIBEM_IT_HARBOR_PROJECT ?? 'vibem';
if (LIVE_URL && LIVE_USER && LIVE_PASSWORD) {
  const live = (user: string, secret: string) =>
    contractConfig({ name: 'harbor', kinds: ['registry'] }, secret, {
      url: LIVE_URL,
      settings: { project: LIVE_PROJECT },
      auth: { method: 'basic', username: user },
    });
  const scopedUser = process.env.VIBEM_IT_HARBOR_SCOPED_USER;
  const scopedPassword = process.env.VIBEM_IT_HARBOR_SCOPED_PASSWORD; // secret-scan: allow (env reference)
  describeIntegrationAdapterContract('harbor live', {
    setup(scenario: ContractScenario) {
      const adapter = new HarborRegistryAdapter();
      if (scenario === 'unreachable') {
        return { adapter, config: { ...live(LIVE_USER, LIVE_PASSWORD), url: LIVE_URL.replace(/:\d+$/, ':1') } };
      }
      if (scenario === 'missing_scopes') {
        if (!scopedUser || !scopedPassword) return null;
        return { adapter, config: live(scopedUser, scopedPassword), missing: { capability: 'registry.push' } };
      }
      return { adapter, config: live(LIVE_USER, scenario === 'ok' ? LIVE_PASSWORD : 'wrong-secret-not-real') };
    },
  });
  describeRegistryFacetContract('harbor live', () => {
    const adapter = new HarborRegistryAdapter();
    return {
      facet: adapter.facets.registry(live(LIVE_USER, LIVE_PASSWORD)),
      rejected: adapter.facets.registry(live(LIVE_USER, 'wrong-secret-not-real')),
      fetch: (url, init) => fetch(url, init),
      secrets: [LIVE_PASSWORD],
    };
  });
}
