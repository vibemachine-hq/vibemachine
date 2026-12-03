// Container registry setting and test (task VM-206): the `registry` config key at global and project level, a pasted
// token stored in the vault (only its name in config), and `POST /registry/test` through a node. Credentials never
// appear in config dumps, logs, events or the test result.
import { Writable } from 'node:stream';
import { RegistryAccess, VERSION, type GitProviderEntry, type Node, type Project } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider } from '../src/git/fake.js';
import { createLogger } from '../src/logger.js';
import { Redactor } from '../src/redact.js';
import { RegistryService, type RegistryNodes } from '../src/registry/service.js';
import type { RegistryCatalog } from '../src/registry/catalog.js';
import { SecretVault } from '../src/secrets/index.js';
import { RegistryTokens } from '../src/registry/builtin/auth.js';
import { BUILTIN_REGISTRY_ORIGIN } from '../src/registry/builtin/http.js';
import { memoryDb } from './db.js';

const TOKEN = 'ghp_registry-pasted-token-0123456789';

describe('registry setting over the API (task VM-206)', () => {
  let db: MasterDatabase;
  let app: FastifyInstance;
  let vault: SecretVault;
  let owner: string;
  let logs: string;

  beforeEach(async () => {
    db = memoryDb();
    const tokens = new TokenService({ repos: db.repos });
    owner = tokens.create({ scope: 'owner' }).secret;
    const redactor = new Redactor();
    vault = new SecretVault({ repos: db.repos, key: Buffer.alloc(32, 9), redactor });
    logs = '';
    const destination = new Writable({
      write(chunk: Buffer, _enc, cb) {
        logs += chunk.toString();
        cb();
      },
    });
    db.repos.projects.create({ slug: 'shop', name: 'Shop' });
    app = await buildApp({
      env: loadEnv({ VIBEM_ROLE: 'master' }),
      logger: createLogger({ level: 'trace', redactor, destination }),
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

  it('defaults to builtin (VM-292); without the built-in registry (no internal TLS) the test says not configured', async () => {
    const cfg = (await api('GET', '/config?effective=1')).json();
    expect(cfg.effective.registry).toEqual({
      kind: 'builtin',
      provider: null,
      url: null,
      namespace: null,
      username: null,
      secret: null,
      pull_secret: null,
      prebuild_node_images: true,
    });
    const res = await api('POST', '/registry/test', {});
    expect(res.statusCode).toBe(409);
    expect(res.json().error.details).toMatchObject({ reason: 'not_configured' });
  });

  it('external with a pasted token: only the secret name is kept; never in config, events, logs; project override', async () => {
    const patch = await api('PATCH', '/config', {
      registry: {
        kind: 'external',
        url: 'https://ghcr.io',
        namespace: 'vibemachine-hq',
        username: 'vibem-bot',
        secret: { value: TOKEN },
      },
    });
    expect(patch.statusCode, patch.body).toBe(200);
    expect(patch.json().data.registry.secret).toBe('REGISTRY_TOKEN');
    expect(vault.reveal('REGISTRY_TOKEN')).toBe(TOKEN);

    // A project overrides the kind only; the rest stays inherited.
    const proj = await api('PATCH', '/projects/shop/config', { registry: { namespace: 'shop' } });
    expect(proj.statusCode, proj.body).toBe(200);
    const eff = (await api('GET', '/projects/shop/config?effective=1&explain=1')).json();
    expect(eff.effective.registry).toMatchObject({ kind: 'external', namespace: 'shop', secret: 'REGISTRY_TOKEN' });

    // No node is connected: the test refuses before anything leaves the master.
    const test = await api('POST', '/registry/test', { project: 'shop' });
    expect(test.statusCode).toBe(409);
    expect(test.json().error.details).toMatchObject({ reason: 'node_unavailable' });

    const dumps = [
      (await api('GET', '/config')).body,
      (await api('GET', '/config?effective=1&explain=1')).body,
      (await api('GET', '/projects/shop/config?effective=1&explain=1')).body,
      JSON.stringify(db.repos.events.list({ limit: 1000 })),
      logs,
      test.body,
    ];
    for (const d of dumps) expect(d).not.toContain(TOKEN);
  });

  it('refuses an invalid setting (bad URL, upper-case namespace, raw secret name)', async () => {
    for (const registry of [
      { kind: 'external', url: 'ftp://x' },
      { namespace: 'Upper/Case' },
      { secret: 'not a secret name' },
      { kind: 'docker-hub' },
    ]) {
      expect((await api('PATCH', '/config', { registry })).statusCode, JSON.stringify(registry)).toBe(400);
    }
  });
});

describe('registry test through a node (task VM-206)', () => {
  let db: MasterDatabase;
  let vault: SecretVault;
  let project: Project;
  const node = (id: string, name: string, status = 'ready') => ({ id, name, status }) as unknown as Node;
  const gitea: GitProviderEntry = {
    name: 'gitea-home',
    kind: 'gitea',
    url: 'https://gitea.example.com/',
    owner: 'vibemachine',
    token_secret: 'GITEA_TOKEN_HOME',
    is_default: true,
  } as GitProviderEntry;

  function fakeNodes(over: Partial<RegistryNodes> = {}) {
    const sent: { nodeId: string; input: Parameters<RegistryNodes['registryTest']>[1] }[] = [];
    const nodes: RegistryNodes = {
      load: (ref) => node(ref, ref),
      connectedNodes: () => [node('n-old', 'old'), node('n-pi', 'pi-master')],
      protocolOf: (id) => (id === 'n-old' ? 28 : 29),
      channelSecure: () => true,
      registryTest: (nodeId, input) => {
        sent.push({ nodeId, input });
        return Promise.resolve({
          verdict: 'ok',
          steps: [
            { step: 'login', status: 'ok', ms: 400, error: null },
            { step: 'push', status: 'ok', ms: 1900, error: null },
            { step: 'pull', status: 'ok', ms: 800, error: null },
          ],
        });
      },
      ...over,
    };
    return { nodes, sent };
  }
  const service = (nodes: RegistryNodes, providers: GitProviderEntry[] = [gitea], allowInsecure = false) =>
    new RegistryService({ repos: db.repos, gitProviders: { list: () => providers }, vault, nodes, allowInsecure });
  const setGlobal = (registry: object) => db.repos.config.put({ registry } as never);

  beforeEach(() => {
    db = memoryDb();
    vault = new SecretVault({ repos: db.repos, key: Buffer.alloc(32, 3), redactor: new Redactor() });
    vault.put({ name: 'GITEA_TOKEN_HOME', value: 'gitea-admin-token-xyz' });
    project = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
  });
  afterEach(() => db.close());

  it('gitea: the provider host, owner and token; picks a capable secure node; the result has no credential', async () => {
    setGlobal({ kind: 'gitea' });
    const { nodes, sent } = fakeNodes();
    const r = await service(nodes).test({});
    expect(sent).toEqual([
      {
        nodeId: 'n-pi',
        input: {
          registry: 'gitea.example.com',
          image: 'gitea.example.com/vibemachine/vibem-registry-test:latest',
          username: 'vibemachine',
          password: 'gitea-admin-token-xyz',
        },
      },
    ]);
    expect(r).toMatchObject({ verdict: 'ok', kind: 'gitea', source: 'global', node_name: 'pi-master' });
    expect(JSON.stringify(r)).not.toContain('gitea-admin-token-xyz');
  });

  it('an http:// registry whose login fails with a TLS/x509 error is insecure_registry, an https:// one unreachable (VM-291)', async () => {
    vault.put({ name: 'REG', value: 'reg-pass' });
    const x509 =
      'Error response from daemon: Get "https://10.0.1.5:8085/v2/": tls: failed to verify certificate: x509: certificate signed by unknown authority';
    const { nodes } = fakeNodes({
      registryTest: () =>
        Promise.resolve({
          verdict: 'unreachable',
          steps: [
            { step: 'login', status: 'failed', ms: 30, error: x509 },
            { step: 'push', status: 'skipped', ms: null, error: null },
            { step: 'pull', status: 'skipped', ms: null, error: null },
          ],
        }),
    });
    const reg = (url: string) => ({ kind: 'external', url, namespace: 'vm', username: 'u', secret: 'REG' });
    setGlobal(reg('http://10.0.1.5:8085'));
    expect((await service(nodes).test({})).verdict).toBe('insecure_registry');
    setGlobal(reg('https://10.0.1.5:8085'));
    expect((await service(nodes).test({})).verdict).toBe('unreachable');
    // Not a TLS failure (nothing listens): unreachable even for http://.
    const refused = fakeNodes({
      registryTest: () =>
        Promise.resolve({
          verdict: 'unreachable',
          steps: [{ step: 'login', status: 'failed', ms: 30, error: 'dial tcp 10.0.1.5:8085: connection refused' }],
        }),
    });
    setGlobal(reg('http://10.0.1.5:8085'));
    expect((await service(refused.nodes).test({})).verdict).toBe('unreachable');
  });

  it('a project override wins and is reported as its source', async () => {
    setGlobal({ kind: 'gitea' });
    vault.put({ name: 'SHOP_REG', value: 'shop-registry-pass' });
    db.repos.projects.update(project.id, {
      config_overrides: {
        registry: {
          kind: 'external',
          url: 'https://registry.example.com',
          namespace: 'shop',
          username: 'ci',
          secret: 'SHOP_REG',
        },
      },
    } as never);
    const { nodes, sent } = fakeNodes();
    const r = await service(nodes).test({ project: 'shop' });
    expect(r).toMatchObject({ source: 'project', kind: 'external', registry: 'registry.example.com' });
    expect(sent[0]!.input).toMatchObject({ username: 'ci', password: 'shop-registry-pass' });
  });

  it('refuses: credentials missing, incomplete external, insecure channel, outdated node, no Gitea provider', async () => {
    const reason = async (p: Promise<unknown>) => {
      try {
        await p;
        return 'resolved';
      } catch (err) {
        return ((err as { details?: { reason?: string } }).details?.reason ?? String(err)) as string;
      }
    };
    const { nodes } = fakeNodes();
    setGlobal({ kind: 'gitea', secret: 'GONE' });
    expect(await reason(service(nodes).test({}))).toBe('credentials_missing');
    setGlobal({ kind: 'external', url: 'https://ghcr.io' });
    expect(await reason(service(nodes).test({}))).toBe('incomplete');
    setGlobal({ kind: 'gitea' });
    expect(await reason(service(nodes, []).test({}))).toBe('no_gitea_provider');
    const plain = fakeNodes({ channelSecure: () => false }).nodes;
    expect(await reason(service(plain).test({}))).toBe('insecure');
    expect(await reason(service(plain, [gitea], true).test({}))).toBe('resolved');
    expect(await reason(service(nodes).test({ node: 'n-old' }))).toBe('node_outdated');
  });
});

describe('registry access of a project for its images (task VM-208)', () => {
  let db: MasterDatabase;
  let vault: SecretVault;
  beforeEach(() => {
    db = memoryDb();
    vault = new SecretVault({ repos: db.repos, key: Buffer.alloc(32, 4), redactor: new Redactor() });
  });
  afterEach(() => db.close());
  const service = () => new RegistryService({ repos: db.repos, gitProviders: { list: () => [] }, vault });

  it('kind none: no access (not_configured), so deployments run as before', () => {
    const project = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
    expect(service().imageAccess(project)).toEqual({ access: null, reason: 'not_configured' });
  });

  it('names <registry>/<namespace>/<project>-… in lower case, the base pinned to the version, the write token', () => {
    vault.put({ name: 'REG', value: 'reg-pass' });
    db.repos.config.put({
      registry: {
        kind: 'external',
        url: 'https://Registry.Example.com:5000',
        namespace: 'team',
        username: 'ci',
        secret: 'REG',
      },
    } as never);
    const project = db.repos.projects.create({ slug: 'Shop', name: 'Shop' });
    const { access } = service().imageAccess(project);
    expect(access).toEqual({
      registry: 'registry.example.com:5000',
      prefix: 'registry.example.com:5000/team/shop-',
      base_image: `registry.example.com:5000/team/vibemachine-run:${VERSION}`.toLowerCase(),
      username: 'ci',
      password: 'reg-pass',
    });
    expect(RegistryAccess.safeParse(access).success).toBe(true);
  });

  it('a missing secret or an incomplete setting is no access with the reason', () => {
    db.repos.config.put({
      registry: { kind: 'external', url: 'https://ghcr.io', namespace: 'team', username: 'ci', secret: 'GONE' },
    } as never);
    const project = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
    expect(service().imageAccess(project)).toEqual({ access: null, reason: 'credentials_missing' });
    db.repos.config.put({ registry: { kind: 'external', url: 'https://ghcr.io' } } as never);
    expect(service().imageAccess(project)).toEqual({ access: null, reason: 'incomplete' });
  });
});

describe('built-in registry kind (task VM-292)', () => {
  let db: MasterDatabase;
  const tokens = new RegistryTokens({ key: Buffer.alloc(32, 7) });
  beforeEach(() => {
    db = memoryDb();
  });
  afterEach(() => db.close());
  const service = (host: string | null = '10.0.1.5:3100', nodes?: RegistryNodes) =>
    new RegistryService({
      repos: db.repos,
      gitProviders: { list: () => [] },
      builtin: { host: () => host, tokens },
      ...(nodes ? { nodes } : {}),
    });

  it('is the default: the master address, namespace vibemachine, minted credentials and no vault secret', () => {
    const svc = service();
    const where = svc.locate();
    expect(where).toMatchObject({
      kind: 'builtin',
      source: 'default',
      registry: '10.0.1.5:3100',
      namespace: 'vibemachine',
      username: 'vibem',
      secret: null,
      origin: BUILTIN_REGISTRY_ORIGIN,
    });
    expect(svc.nodeImageRepository()).toBe('vibemachine/vibemachine');
    expect(svc.target()).toMatchObject({ kind: 'builtin', secret: '' });
  });

  it('registry.url overrides the address; without any address it is incomplete; without the store not configured', () => {
    db.repos.config.put({
      registry: { kind: 'builtin', url: 'https://vm.example.com:3100', namespace: 'home' },
    } as never);
    expect(service(null).locate()).toMatchObject({ registry: 'vm.example.com:3100', namespace: 'home' });
    db.repos.config.put({ registry: { kind: 'builtin' } } as never);
    expect(() => service(null).locate()).toThrow(/registry.url/);
    const none = new RegistryService({ repos: db.repos, gitProviders: { list: () => [] } });
    expect(none.imageAccess(db.repos.projects.create({ slug: 'p', name: 'P' }))).toEqual({
      access: null,
      reason: 'not_configured',
    });
    expect(none.nodeImagePull('amd64')).toBeNull();
  });

  it('a join pull: the host the machine reached, a pull-only token for the node image, the CA flag', () => {
    const pull = service().nodeImagePull('amd64', '1.2.3', 'master.example.com:3100')!;
    expect(pull).toMatchObject({
      image: 'master.example.com:3100/vibemachine/vibemachine:1.2.3-amd64',
      registry: 'master.example.com:3100',
      username: expect.stringMatching(/^vibem-{0,2}$/),
      scheme: 'https',
      ca: true,
    });
    const claims = tokens.verify(pull.password!)!;
    expect(claims.repos).toEqual(['vibemachine/vibemachine']);
    expect(claims.actions).toEqual(['pull']);
    // A Host header that is not a plain host:port is not used.
    expect(service().nodeImagePull('amd64', '1.2.3', '../etc')!.registry).toBe('10.0.1.5:3100');
  });

  it("a project's image access: push and pull of its own repositories and the run base image only", () => {
    const project = db.repos.projects.create({ slug: 'Shop', name: 'Shop' });
    const { access } = service().imageAccess(project);
    expect(access).toMatchObject({
      registry: '10.0.1.5:3100',
      prefix: '10.0.1.5:3100/vibemachine/shop-',
      username: expect.stringMatching(/^vibem-{0,2}$/),
    });
    const claims = tokens.verify(access!.password)!;
    expect(claims.repos).toEqual(['vibemachine/shop-*', 'vibemachine/vibemachine-run']);
    expect(claims.actions).toEqual(['pull', 'push']);
  });

  it('logins reach dockerd intact from a node before the VM-532 fix (unpadded base64url header)', () => {
    // The N-1 node (it runs the update that installs the fix) builds X-Registry-Auth exactly like this:
    const oldNodeHeader = (r: { registry: string; username: string | null; password: string | null }) =>
      Buffer.from(JSON.stringify({ username: r.username, password: r.password, serveraddress: r.registry })).toString(
        'base64url',
      );
    // dockerd: Go's padded base64.URLEncoding; an undecodable header means an anonymous pull.
    const daemonLogin = (header: string) => {
      if (header.length % 4 !== 0 || !/^[A-Za-z0-9_-]*={0,2}$/.test(header)) return null;
      return JSON.parse(Buffer.from(header, 'base64url').toString()) as Record<string, string>;
    };
    const project = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
    const remainders = new Set<number>();
    for (const host of ['10.0.1.5:3200', '10.0.1.50:3200', '10.0.1.150:3200', 'vm.example.com:443', 'a:1']) {
      const svc = service(host);
      const logins = [
        svc.nodeImagePull('amd64', '0.4.0-3c1a7385', undefined, ['vibemachine', 'vibemachine-run'])!,
        svc.nodeImagePull('arm64', '1.2.3', host)!,
        svc.imageAccess(project).access!,
      ];
      for (const login of logins) {
        remainders.add(
          JSON.stringify({ username: 'vibem', password: login.password, serveraddress: login.registry }).length % 3,
        );
        const got = daemonLogin(oldNodeHeader(login));
        expect(got).toEqual({ username: login.username, password: login.password, serveraddress: login.registry });
        expect(tokens.verify(got!.password!)).not.toBeNull();
      }
    }
    // The hosts cover every length the plain name would have had.
    expect([...remainders].sort()).toEqual([0, 1, 2]);
  });

  it('the test sends a token scoped to the test image', async () => {
    let sent: Parameters<RegistryNodes['registryTest']>[1] | undefined;
    const nodes: RegistryNodes = {
      load: (ref) => ({ id: ref, name: ref, status: 'ready' }) as unknown as Node,
      connectedNodes: () => [{ id: 'n1', name: 'pi', status: 'ready' } as unknown as Node],
      protocolOf: () => 29,
      channelSecure: () => true,
      registryTest: (_id, input) => {
        sent = input;
        return Promise.resolve({ verdict: 'ok', steps: [] });
      },
    };
    const res = await service('10.0.1.5:3100', nodes).test({});
    expect(res).toMatchObject({ kind: 'builtin', registry: '10.0.1.5:3100', verdict: 'ok' });
    expect(sent!.image).toBe('10.0.1.5:3100/vibemachine/vibem-registry-test:latest');
    expect(tokens.verify(sent!.password)!.repos).toEqual(['vibemachine/vibem-registry-test']);
    expect(JSON.stringify(res)).not.toContain(sent!.password);
  });
});

describe('registry usage and cleanup over the API (task VM-317)', () => {
  let db: MasterDatabase;
  let app: FastifyInstance;
  let owner: string;
  const removed: string[] = [];
  const tags = new Map<string, { digest: string; created: string }>([
    ['k1', { digest: 'sha256:a1', created: '2026-11-01T00:00:00Z' }],
    ['k2', { digest: 'sha256:a2', created: '2026-11-02T00:00:00Z' }],
    ['k3', { digest: 'sha256:a3', created: '2026-11-03T00:00:00Z' }],
  ]);
  const catalog: RegistryCatalog = {
    repositories: () => Promise.resolve(['team/shop-run', 'team/vibemachine']),
    tags: (_t, name) => Promise.resolve(name === 'team/shop-run' ? [...tags.keys()] : ['0.9.0']),
    manifest: (_t, _name, tag) => {
      const m = tags.get(tag);
      return Promise.resolve(m ? { ...m, size_bytes: 1_000_000 } : null);
    },
    remove: (_t, name, digest) => {
      removed.push(`${name}@${digest}`);
      for (const [k, v] of tags) if (v.digest === digest) tags.delete(k);
      return Promise.resolve();
    },
  };

  beforeEach(async () => {
    db = memoryDb();
    const tokens = new TokenService({ repos: db.repos });
    owner = tokens.create({ scope: 'owner' }).secret;
    const redactor = new Redactor();
    const vault = new SecretVault({ repos: db.repos, key: Buffer.alloc(32, 9), redactor });
    vault.put({ name: 'REG', value: 'reg-pass' });
    db.repos.config.put({
      registry: {
        kind: 'external',
        url: 'https://registry.example.com',
        namespace: 'team',
        username: 'ci',
        secret: 'REG',
      },
    } as never);
    db.repos.projects.create({ slug: 'shop', name: 'Shop' });
    app = await buildApp({
      env: loadEnv({ VIBEM_ROLE: 'master' }),
      logger: createLogger({ level: 'silent', redactor }),
      redactor,
      vault,
      db,
      tokens,
      git: new FakeGitProvider(),
      registryCatalog: catalog,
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

  it('usage per project; keep 1 asks first, confirmed it deletes all but the current; the policy keeps two', async () => {
    const usage = (await api('GET', '/registry/usage')).json();
    expect(usage.projects).toEqual([
      expect.objectContaining({ slug: 'shop', images: 1, versions: 3, size_bytes: 3_000_000, beyond_policy: 1 }),
    ]);
    const ask = await api('POST', '/registry/cleanup', { keep: 1 });
    expect(ask.statusCode).toBe(409);
    expect(ask.json().error.details).toMatchObject({ reason: 'confirmation_required', versions: 2, bytes: 2_000_000 });
    expect(removed).toEqual([]);
    const policy = await api('POST', '/registry/cleanup', {});
    expect(policy.statusCode).toBe(202);
    const id = policy.json().job_id as string;
    for (let i = 0; i < 100 && !['succeeded', 'failed'].includes(db.repos.jobs.get(id)!.status); i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(db.repos.jobs.get(id)).toMatchObject({ status: 'succeeded', kind: 'registry.cleanup' });
    expect(removed).toEqual(['team/shop-run@sha256:a1']);
    const after = (await api('GET', '/registry/usage?refresh=true')).json();
    expect(after.projects[0]).toMatchObject({ versions: 2, beyond_policy: 0 });
    expect(after.last_cleanup).toMatchObject({ id, status: 'succeeded', deleted: 1, freed_bytes: 1_000_000 });
    const confirmed = await api('POST', '/registry/cleanup', { keep: 1, confirm_prune: true });
    expect(confirmed.statusCode).toBe(202);
  });
});
