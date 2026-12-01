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
import { SecretVault } from '../src/secrets/index.js';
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

  it('defaults to none; the test explains that nothing is configured', async () => {
    const cfg = (await api('GET', '/config?effective=1')).json();
    expect(cfg.effective.registry).toEqual({
      kind: 'none',
      provider: null,
      url: null,
      namespace: null,
      username: null,
      secret: null,
      pull_secret: null,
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
