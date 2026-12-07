// The registry setting on registry integrations (task VM-834), scenario tests: with the master's adapters in place,
// node image pulls, run image pushes, registry tests and cleanup go through the `registry` facet of the setting's
// provider (`vibemachine`, `gitea`, `oci`) and answer exactly what the setting answered before — the same logins,
// images and deletions. The cleanup scenario runs against the real built-in registry, in process.
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ExtensionRegistry,
  NoGitProvider,
  type GitProviderEntry,
  type IntegrationAdapter,
  type Job,
  type Project,
} from '@vibem/shared';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MasterDatabase } from '../src/db/index.js';
import { BuiltinGitIntegrationAdapter } from '../src/git/builtin-adapter.js';
import { GiteaIntegrationAdapter } from '../src/git/gitea-adapter.js';
import type { JobContext } from '../src/jobs/index.js';
import { Redactor } from '../src/redact.js';
import { RegistryTokens } from '../src/registry/builtin/auth.js';
import { BUILTIN_REGISTRY_ORIGIN, inProcessFetch, registerBuiltinRegistry } from '../src/registry/builtin/http.js';
import { RegistryStore } from '../src/registry/builtin/store.js';
import { httpRegistryCatalog } from '../src/registry/catalog.js';
import { RegistryCleanup } from '../src/registry/cleanup.js';
import type { BuiltinRegistryDeps } from '../src/registry/facet.js';
import { OciRegistryAdapter } from '../src/registry/oci-adapter.js';
import { RegistryService, type RegistryNodes } from '../src/registry/service.js';
import { SecretVault } from '../src/secrets/index.js';
import { memoryDb } from './db.js';

const noNetwork = () => Promise.reject(new Error('no network in this test'));

let db: MasterDatabase;
let vault: SecretVault;
let project: Project;
let dir: string;
let tokens: RegistryTokens;

const gitea = {
  name: 'gitea-home',
  kind: 'gitea',
  url: 'https://gitea.example.com/',
  owner: 'vibemachine',
  token_secret: 'GITEA_TOKEN_HOME',
  is_default: true,
} as GitProviderEntry;

beforeEach(() => {
  db = memoryDb();
  vault = new SecretVault({ repos: db.repos, key: Buffer.alloc(32, 4), redactor: new Redactor() });
  vault.put({ name: 'GITEA_TOKEN_HOME', value: 'gitea-admin-token-xyz' });
  vault.put({ name: 'REG', value: 'reg-pass' });
  vault.put({ name: 'REG_PULL', value: 'reg-pull-only' });
  project = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
  dir = mkdtempSync(join(tmpdir(), 'vibem-registry-integrations-'));
  tokens = new RegistryTokens({ dir: join(dir, 'registry') });
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const setGlobal = (registry: object) => db.repos.config.put({ registry } as never);

/** The master's adapters, each `registry` facet call counted per provider. */
function adapters(builtin?: BuiltinRegistryDeps) {
  const reg = new ExtensionRegistry();
  const list: IntegrationAdapter[] = [
    new GiteaIntegrationAdapter({ fetch: noNetwork }),
    new OciRegistryAdapter({ fetch: noNetwork }),
    new BuiltinGitIntegrationAdapter(
      () => new NoGitProvider(),
      () => builtin,
    ),
  ];
  const used: string[] = [];
  for (const a of list) {
    const facet = a.facets!.registry!;
    vi.spyOn(a.facets!, 'registry').mockImplementation((cfg) => {
      used.push(a.name);
      return facet(cfg);
    });
    reg.registerBuiltin('adapter', a);
  }
  return { reg, used };
}

function fakeNodes() {
  const sent: Parameters<RegistryNodes['registryTest']>[1][] = [];
  const nodes: RegistryNodes = {
    load: () => ({ id: 'n1', name: 'pi', status: 'ready' }) as never,
    connectedNodes: () => [{ id: 'n1', name: 'pi', status: 'ready' } as never],
    protocolOf: () => 40,
    channelSecure: () => true,
    registryTest: (_id, input) => {
      sent.push(input);
      return Promise.resolve({ verdict: 'ok', steps: [] });
    },
  };
  return { nodes, sent };
}

describe('registry setting on registry integrations (VM-834)', () => {
  const services = (opts: { builtin?: BuiltinRegistryDeps; providers?: GitProviderEntry[] } = {}) => {
    const { reg, used } = adapters(opts.builtin);
    const common = {
      repos: db.repos,
      gitProviders: { list: () => opts.providers ?? [gitea] },
      vault,
      ...(opts.builtin ? { builtin: { host: opts.builtin.host, tokens } } : {}),
    };
    const fake = fakeNodes();
    const legacy = fakeNodes();
    return {
      viaAdapters: new RegistryService({ ...common, adapters: reg, nodes: fake.nodes }),
      direct: new RegistryService({ ...common, nodes: legacy.nodes }),
      used,
      sent: fake.sent,
      sentDirect: legacy.sent,
    };
  };

  it('external: run image pushes and node pulls through the oci adapter, unchanged; ghcr falls back to oci', () => {
    for (const url of ['https://registry.example.com', 'https://ghcr.io']) {
      setGlobal({ kind: 'external', url, namespace: 'team', username: 'ci', secret: 'REG', pull_secret: 'REG_PULL' });
      const s = services();
      expect(s.viaAdapters.imageAccess(project)).toEqual(s.direct.imageAccess(project));
      expect(s.viaAdapters.imageAccess(project).access).toMatchObject({
        registry: new URL(url).host,
        prefix: `${new URL(url).host}/team/shop-`,
        username: 'ci',
        password: 'reg-pass',
      });
      const pull = s.viaAdapters.nodeImagePull('arm64', '1.2.3');
      expect(pull).toEqual(s.direct.nodeImagePull('arm64', '1.2.3'));
      // The read-only pull secret, never the write secret.
      expect(pull).toMatchObject({ username: 'ci', password: 'reg-pull-only', scheme: 'https', ca: false });
      expect(s.used).toContain('oci');
      expect(s.used).not.toContain('gitea');
    }
    // Without a pull secret a joining machine pulls anonymously.
    setGlobal({ kind: 'external', url: 'http://10.0.1.5:5000', namespace: 'team', username: 'ci', secret: 'REG' });
    expect(services().viaAdapters.nodeImagePull('amd64', '1.2.3')).toMatchObject({
      image: '10.0.1.5:5000/team/vibemachine:1.2.3-amd64',
      username: null,
      password: null,
      scheme: 'http',
    });
  });

  it('gitea packages: the registry test and run image access through the gitea adapter, unchanged', async () => {
    setGlobal({ kind: 'gitea' });
    const s = services();
    expect(s.viaAdapters.imageAccess(project)).toEqual(s.direct.imageAccess(project));
    expect(s.viaAdapters.imageAccess(project).access).toMatchObject({
      registry: 'gitea.example.com',
      username: 'vibemachine',
      password: 'gitea-admin-token-xyz',
    });
    await s.viaAdapters.test({});
    await s.direct.test({});
    expect(s.sent).toEqual(s.sentDirect);
    expect(s.sent[0]).toMatchObject({ username: 'vibemachine', password: 'gitea-admin-token-xyz' });
    expect(s.used.every((p) => p === 'gitea')).toBe(true);
    expect(s.used.length).toBeGreaterThan(0);
    // A missing token is still the same 409 reason.
    vault.delete('GITEA_TOKEN_HOME');
    expect(services().viaAdapters.imageAccess(project)).toEqual({ access: null, reason: 'credentials_missing' });
  });

  it('built-in: join pulls and run pushes get tokens minted by the vibemachine adapter', () => {
    const builtin: BuiltinRegistryDeps = {
      tokens,
      host: () => '10.0.1.5:3100',
      catalog: httpRegistryCatalog({ fetch: noNetwork }),
      origin: BUILTIN_REGISTRY_ORIGIN,
    };
    const s = services({ builtin });
    const pull = s.viaAdapters.nodeImagePull('amd64', '1.2.3', 'master.example.com:3100')!;
    expect(pull).toMatchObject({
      image: 'master.example.com:3100/vibemachine/vibemachine:1.2.3-amd64',
      registry: 'master.example.com:3100',
      username: expect.stringMatching(/^vibem-{0,2}$/),
      scheme: 'https',
      ca: true,
    });
    expect(tokens.verify(pull.password!)).toMatchObject({ repos: ['vibemachine/vibemachine'], actions: ['pull'] });
    const { access } = s.viaAdapters.imageAccess(project);
    expect(access).toMatchObject({ registry: '10.0.1.5:3100', prefix: '10.0.1.5:3100/vibemachine/shop-' });
    expect(tokens.verify(access!.password)).toMatchObject({
      repos: ['vibemachine/shop-*', 'vibemachine/vibemachine-run'],
      actions: ['pull', 'push'],
    });
    expect(s.used).toEqual(['vibemachine', 'vibemachine']);
  });
});

describe('registry cleanup through the built-in registry facet (VM-834)', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = Fastify();
    registerBuiltinRegistry(app, {
      store: new RegistryStore(join(dir, 'registry')),
      tokens,
      apiGrant: () => undefined,
      nodeImageRepo: () => 'vibemachine/vibemachine',
    });
    await app.ready();
  });
  afterEach(() => app.close());

  const fetchAs = (actions: ('pull' | 'push' | 'delete')[]) =>
    inProcessFetch(
      () => app,
      () => `Bearer ${tokens.mint({ sub: 'master', repos: ['*'], actions, catalog: true, ttlMs: 60_000 })}`,
      noNetwork,
    );

  /** Pushes a one-layer image whose config says `created`. */
  async function push(name: string, tag: string, created: string): Promise<string> {
    const f = fetchAs(['pull', 'push']);
    const sha = (s: string) => `sha256:${createHash('sha256').update(s).digest('hex')}`;
    const config = JSON.stringify({ architecture: 'amd64', os: 'linux', created, rootfs: { type: 'layers' } });
    const layer = `layer of ${name}:${tag}`;
    for (const blob of [config, layer]) {
      const res = await f(`${BUILTIN_REGISTRY_ORIGIN}/v2/${name}/blobs/uploads/?digest=${sha(blob)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream' },
        body: Buffer.from(blob),
      });
      expect(res.status).toBe(201);
    }
    const manifest = JSON.stringify({
      schemaVersion: 2,
      mediaType: 'application/vnd.oci.image.manifest.v1+json',
      config: { mediaType: 'application/vnd.oci.image.config.v1+json', digest: sha(config), size: config.length },
      layers: [{ mediaType: 'application/vnd.oci.image.layer.v1.tar+gzip', digest: sha(layer), size: layer.length }],
    });
    const res = await f(`${BUILTIN_REGISTRY_ORIGIN}/v2/${name}/manifests/${tag}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/vnd.oci.image.manifest.v1+json' },
      body: manifest,
    });
    expect(res.status).toBe(201);
    return sha(manifest);
  }

  it('keeps current + previous per image, deletes the rest, never touches platform images', async () => {
    const builtin: BuiltinRegistryDeps = {
      tokens,
      host: () => '10.0.1.5:3100',
      catalog: httpRegistryCatalog({ fetch: fetchAs(['pull', 'delete']) }),
      origin: BUILTIN_REGISTRY_ORIGIN,
    };
    const { reg, used } = adapters(builtin);
    const registry = new RegistryService({
      repos: db.repos,
      gitProviders: { list: () => [] },
      vault,
      builtin: { host: builtin.host, tokens },
      adapters: reg,
    });
    const day = (d: number) => `2026-11-0${d}T10:00:00Z`;
    const old = await push('vibemachine/shop-run', 'k1', day(1));
    await push('vibemachine/shop-run', 'k2', day(2));
    await push('vibemachine/shop-run', 'k3', day(3));
    await push('vibemachine/vibemachine-run', 'p1', day(1));
    await push('vibemachine/vibemachine-run', 'p2', day(2));
    await push('vibemachine/vibemachine-run', 'p3', day(3));
    const cleanup = new RegistryCleanup({ repos: db.repos, registry, vault });

    const usage = await cleanup.usage(true);
    expect(usage.error).toBeNull();
    expect(usage.projects).toEqual([
      expect.objectContaining({ project_id: project.id, versions: 3, beyond_policy_bytes: 129 }),
    ]);

    const logs: string[] = [];
    const ctx = {
      job: { id: '01JJOB0000000000000000000D' } as Job,
      params: { keep: 2, dry_run: false, project_id: null },
      attempt: 1,
      signal: new AbortController().signal,
      progress: () => undefined,
      log: (l: string) => logs.push(l),
    } as unknown as JobContext;
    const result = (await cleanup.runner()(ctx)) as { deleted: { digest: string; repository: string }[] };
    expect(result.deleted.map((v) => `${v.repository}@${v.digest}`)).toEqual([`vibemachine/shop-run@${old}`]);
    const facet = registry.facet();
    expect((await facet.tags('vibemachine/shop-run')).sort()).toEqual(['k2', 'k3']);
    expect((await facet.tags('vibemachine/vibemachine-run')).sort()).toEqual(['p1', 'p2', 'p3']);
    expect(used.every((p) => p === 'vibemachine')).toBe(true);
  });
});
