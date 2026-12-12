// After the integrations migration (task VM-819, SPEC §17.44.8): the old git provider and account routes keep working
// and answer with Deprecation/Sunset/Link headers; writes through /integrations reach the legacy records; owner role
// changes go back to the legacy settings; and the behaviour the platform runs on — the git provider a project merges
// through, the registry a build pushes to, where notifications go and which account a run gets — is the same before
// and after the migration.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ExtensionRegistry,
  NoGitProvider,
  NOTIFICATION_CHANNELS,
  openrouterRouting,
  type GitProvider,
  type Integration,
  type JsonObject,
} from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AccountService } from '../src/accounts/service.js';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import { applyDataMigrations, DATA_MIGRATIONS } from '../src/db/data-migrations.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider } from '../src/git/fake.js';
import { GitProviderService } from '../src/git/providers.js';
import { ProviderSync } from '../src/git/provider-sync.js';
import { EventBus } from '../src/events/bus.js';
import { TaskService } from '../src/tasks/service.js';
import { AccountIntegrationAdapter } from '../src/integrations/ai-accounts.js';
import { syncLegacyIntegrations } from '../src/integrations/legacy.js';
import { PushService } from '../src/push/service.js';
import { RegistryService } from '../src/registry/service.js';
import { memoryDb } from './db.js';

class NamedFake extends FakeGitProvider {
  constructor(override readonly name: string) {
    super();
  }
}

const tick = async () => {
  for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r));
};

/** Legacy records as on a running install (fictional values). */
function seedLegacy(db: MasterDatabase) {
  const r = db.repos;
  r.gitProviders.create({ name: 'none', kind: 'none', env: true });
  r.gitProviders.create({ name: 'builtin', kind: 'builtin', env: true });
  r.gitProviders.create({
    name: 'gitea-lab',
    kind: 'gitea',
    url: 'https://lab.example.com',
    token_secret: 'LAB_TOKEN',
  });
  r.gitProviders.setDefault('builtin');
  const shop = r.projects.create({ slug: 'shop', name: 'Shop', git_provider: 'gitea-lab' });
  const docs = r.projects.create({
    slug: 'docs',
    name: 'Docs',
    git_provider: 'builtin',
    config_overrides: {
      registry: { kind: 'external', url: 'https://registry.example.com', username: 'ci', secret: 'REG_TOKEN' },
    },
  });
  r.accounts.create({ provider: 'claude', name: 'max-a', kind: 'subscription', nodes: ['n1'], priority: 1 });
  r.accounts.create({ provider: 'claude', name: 'key-b', kind: 'api_key', secret: 'CLAUDE_KEY', priority: 0 });
  r.accounts.create({
    provider: 'codex',
    name: 'cx',
    kind: 'subscription',
    nodes: ['n1'],
    allowed_projects: [docs.id],
  });
  r.config.put({
    registry: { kind: 'gitea', provider: 'gitea-lab', namespace: 'img' },
    notifications: {
      channels: ['webpush', 'ntfy'],
      ntfy: { server: 'https://ntfy.example.com', topic: 'alerts', token_secret: null },
      routes: { run_failed: ['ntfy'], inbox_blocking: ['webpush', 'ntfy'] },
    },
  });
  return { shop, docs };
}

describe('behaviour after the integrations migration is unchanged (VM-819 scenarios)', () => {
  let db: MasterDatabase;
  beforeEach(() => {
    db = memoryDb();
  });
  afterEach(() => db.close());

  /** What runs, merges, registry pushes, notifications and account selection read, as one comparable snapshot. */
  function behaviour() {
    const registry = new ExtensionRegistry();
    registry.registerBuiltin('git', new NoGitProvider());
    registry.registerBuiltin('git', new NamedFake('builtin') as GitProvider);
    const git = new GitProviderService({
      repos: db.repos,
      registry,
      env: { gitProvider: 'builtin', giteaUrl: undefined, giteaOwner: undefined, giteaTokenSecret: 'X' },
      createGitea: () => new NamedFake('gitea'),
    });
    const accounts = new AccountService({ db, repos: db.repos });
    const reg = new RegistryService({ repos: db.repos, gitProviders: git });
    const push = new PushService({ repos: db.repos });
    const projects = db.repos.projects.list({});
    const out: Record<string, unknown> = {
      new_project_provider: git.forNewProject().name,
      registry_global: (() => {
        try {
          return reg.location();
        } catch (err) {
          return String(err);
        }
      })(),
      routes: Object.fromEntries(
        ['run_failed', 'inbox_blocking', 'health'].flatMap((k) =>
          NOTIFICATION_CHANNELS.map((c) => [`${k}:${c}`, push.routed(k as never, c)]),
        ),
      ),
    };
    for (const p of projects) {
      out[`${p.slug}:merge_provider`] = git.forProject(p.id).name;
      out[`${p.slug}:registry`] = (() => {
        try {
          return reg.location(p);
        } catch (err) {
          return String(err);
        }
      })();
      for (const provider of ['claude', 'codex'] as const) {
        for (const mode of ['dev', 'test'] as const) {
          out[`${p.slug}:${provider}:${mode}`] =
            accounts.select({ provider, projectId: p.id, nodeId: 'n1', mode })?.name ?? null;
        }
      }
    }
    return out;
  }

  it('merges, registry pushes, notifications and account selection read the same before and after', async () => {
    seedLegacy(db);
    // The registry is read from the role since VM-1695: before the data migrations it is the default (builtin), so it
    // is compared with what registry.* meant (gitea-lab without an owner has no login; docs' external registry inherits
    // the global namespace, as config layers merged).
    const withoutRegistry = (b: Record<string, unknown>) =>
      Object.fromEntries(Object.entries(b).filter(([k]) => !k.endsWith('registry') && k !== 'registry_global'));
    const before = behaviour();
    await applyDataMigrations(db, DATA_MIGRATIONS, { ephemeral: true });
    expect(db.repos.integrations.list().length).toBeGreaterThan(5);
    const after = behaviour();
    expect(withoutRegistry(after)).toEqual(withoutRegistry(before));
    expect(after).toMatchObject({
      registry_global: expect.stringMatching(/no username/),
      'shop:registry': expect.stringMatching(/no username/),
      'docs:registry': {
        kind: 'external',
        source: 'project',
        registry: 'registry.example.com',
        namespace: 'img',
        username: 'ci',
        secret: 'REG_TOKEN',
        pullSecret: null,
      },
    });
    // A second mirror (a restart) changes nothing either.
    syncLegacyIntegrations(db);
    expect(behaviour()).toEqual(after);
    expect(before).toMatchObject({
      new_project_provider: 'builtin',
      'shop:merge_provider': 'gitea', // the added Gitea instance (the fake's name)
      'docs:merge_provider': 'builtin',
      'shop:claude:dev': 'max-a',
      'docs:codex:dev': 'cx',
      'shop:codex:dev': null,
    });
    expect(before.routes).toMatchObject({
      'run_failed:ntfy': true,
      'run_failed:webpush': false,
      'inbox_blocking:webpush': true,
      'inbox_blocking:telegram': false,
    });
  });
});

describe('synced issues after the integrations migration (VM-845)', () => {
  let db: MasterDatabase;
  beforeEach(() => {
    db = memoryDb();
  });
  afterEach(() => db.close());

  it('an issue linked to a task before keeps its task; the sync makes no second one and new issues go through intake', async () => {
    const { shop } = seedLegacy(db);
    const remote = new FakeGitProvider();
    remote.capabilities.pullRequests = true;
    await remote.createRepo({ name: 'shop-app' });
    const registry = new ExtensionRegistry();
    registry.registerBuiltin('git', new NoGitProvider());
    registry.registerBuiltin('git', new NamedFake('builtin') as GitProvider);
    const git = new GitProviderService({
      repos: db.repos,
      registry,
      env: { gitProvider: 'builtin', giteaUrl: undefined, giteaOwner: undefined, giteaTokenSecret: 'X' },
      createGitea: () => remote,
    });
    const repo = db.repos.repos.create({
      provider_access: true,
      project_id: shop.id,
      name: 'app',
      role: 'code',
      remote: 'https://lab.example.com/vibem/shop-app.git',
      issue_sync: true,
    } as never);
    // Synced before the migration: issue #1 is task SHOP-1.
    const old = remote.addIssue('shop-app', { title: 'Old crash', author: 'carol' });
    const task = db.repos.tasks.create({ project_id: shop.id, title: 'Old crash', source: 'external:gitea' });
    const link = db.repos.gitLinks.create({
      project_id: shop.id,
      repo_id: repo.id,
      kind: 'issue',
      number: old.number,
      url: old.url,
      title: old.title,
      task_ids: [task.id],
    } as never);

    await applyDataMigrations(db, DATA_MIGRATIONS, { ephemeral: true });
    expect(db.repos.integrations.list().some((i) => i.name === 'gitea-lab')).toBe(true);

    remote.setIssueAuthor('carol', { trust: 'collaborator', merged_prs: 0 });
    const fresh = remote.addIssue('shop-app', { title: 'New crash', author: 'carol' });
    remote.addComment('shop-app', old.number, { body: 'Still there', author: 'carol' });
    const events = new EventBus({ repos: db.repos, transaction: db.transaction });
    const tasks = new TaskService({ db, events });
    const sync = new ProviderSync({ repos: db.repos, gitFor: git, tasks, events });
    const report = await sync.syncProject(shop.id);
    expect(report.errors).toEqual([]);
    // The old link keeps its task (and gets the comment); only the new issue became a task, through intake.
    expect(db.repos.gitLinks.get(link.id)?.task_ids).toEqual([task.id]);
    expect(db.repos.tasks.get(task.id)?.handoff).toContain('Still there');
    expect(report.tasks_created).toBe(1);
    const created = db.repos.gitLinks.find(repo.id, 'issue', fresh.number)!;
    expect(created).toMatchObject({ intake: 'task', author: 'carol' });
    expect(db.repos.tasks.get(created.task_ids[0]!)).toMatchObject({ untrusted: true, status: 'backlog' });
    expect(db.repos.tasks.list(shop.id).filter((t) => t.title === 'Old crash')).toHaveLength(1);
  });
});

describe('old routes as aliases and writes through /integrations (VM-819)', () => {
  let db: MasterDatabase;
  let app: FastifyInstance;
  let dir: string;
  let ids: ReturnType<typeof seedLegacy>;
  const tok: Record<string, string> = {};
  const modelCalls: string[] = [];
  let orKey: Record<string, unknown> = {};

  beforeEach(async () => {
    modelCalls.length = 0;
    db = memoryDb();
    dir = await mkdtemp(join(tmpdir(), 'vibem-vm819-'));
    ids = seedLegacy(db);
    // As at master start: the data migration first, then the app.
    await applyDataMigrations(db, DATA_MIGRATIONS, { ephemeral: true });
    const tokens = new TokenService({ repos: db.repos });
    tok.owner = tokens.create({ scope: 'owner' }).secret;
    const registry = new ExtensionRegistry();
    registry.registerBuiltin('git', new NamedFake('builtin') as GitProvider);
    // The claude adapter with a fake model list (tests never call providers); codex comes from the app's own wiring.
    registry.registerBuiltin(
      'adapter',
      new AccountIntegrationAdapter('claude', {
        account: (id) => db.repos.accounts.get(id),
        fetch: async (url, init) => {
          modelCalls.push(url);
          const ok = init.headers['x-api-key'] === 'value-of-claude_key';
          return { ok, status: ok ? 200 : 401 };
        },
      }),
    );
    // The gemini adapter likewise (VM-1155): the Gemini API's model list, faked.
    registry.registerBuiltin(
      'adapter',
      new AccountIntegrationAdapter('gemini', {
        account: (id) => db.repos.accounts.get(id),
        fetch: async (url, init) => {
          modelCalls.push(url);
          const ok = init.headers['x-goog-api-key'] === 'value-of-gemini_key';
          return { ok, status: ok ? 200 : 400 };
        },
      }),
    );
    // The openrouter adapter (VM-1313): the key's record with credits, faked; credits go to the account service.
    const accounts = new AccountService({ db, repos: db.repos });
    registry.registerBuiltin(
      'adapter',
      new AccountIntegrationAdapter('openrouter', {
        account: (id) => db.repos.accounts.get(id),
        credits: (id, c) => accounts.recordCredits(id, c),
        fetch: async (url, init) => {
          modelCalls.push(url);
          const ok = init.headers.authorization === 'Bearer value-of-or_key';
          return { ok, status: ok ? 200 : 401, json: async () => ({ data: orKey }) };
        },
      }),
    );
    app = await buildApp({
      env: loadEnv({ VIBEM_ROLE: 'master', VIBEM_DATA_DIR: dir, VIBEM_GIT_PROVIDER: 'builtin' }),
      logger: pino({ level: 'silent' }),
      db,
      tokens,
      extensions: registry,
    });
    await app.ready();
    await tick();
    for (const name of ['LAB_TOKEN', 'HOME_TOKEN', 'CLAUDE_KEY', 'GEMINI_KEY', 'OR_KEY']) {
      const s = await api('POST', '/secrets', { name, value: `value-of-${name.toLowerCase()}` });
      expect(s.statusCode, s.body).toBe(201);
    }
  });
  afterEach(async () => {
    await app.close();
    db.close();
    await rm(dir, { recursive: true, force: true });
  });
  const api = (method: string, url: string, payload?: unknown) =>
    app.inject({
      method: method as never,
      url: `/api/v1${url}`,
      headers: { authorization: `Bearer ${tok.owner}` },
      ...(payload !== undefined ? { payload: payload as never } : {}),
    });
  const integration = async (ref: string) => {
    const res = await api('GET', `/integrations/${encodeURIComponent(ref)}`);
    return res.statusCode === 200 ? (res.json() as Integration) : undefined;
  };

  it('old git provider routes keep working, with Deprecation, Sunset and a successor Link', async () => {
    const list = await api('GET', '/git/providers');
    expect(list.statusCode).toBe(200);
    expect(list.headers.deprecation).toMatch(/^@\d+$/);
    expect(list.headers.sunset).toBe(new Date('2027-02-04T00:00:00Z').toUTCString());
    expect(list.headers.link).toBe('</api/v1/integrations?kind=git>; rel="successor-version"');
    const added = await api('POST', '/git/providers', {
      name: 'gitea-home',
      kind: 'gitea',
      url: 'https://home.example.com',
      token_secret: 'HOME_TOKEN',
    });
    expect(added.statusCode, added.body).toBe(201);
    expect(added.headers.deprecation).toBeDefined();
    await tick();
    expect(await integration('gitea-home')).toMatchObject({
      provider: 'gitea',
      source: 'migrated',
      auth: { secret: 'HOME_TOKEN' },
      migrated_from: { table: 'git_providers', key: 'gitea-home' },
    });
    const renamed = await api('PATCH', '/git/providers/gitea-home', { name: 'gitea-house' });
    expect(renamed.statusCode, renamed.body).toBe(200);
    expect(renamed.headers.link).toBe('</api/v1/integrations/gitea-home>; rel="successor-version"');
    await tick();
    const house = await integration('gitea-house');
    expect(house?.migrated_from).toEqual({ table: 'git_providers', key: 'gitea-house' });
    // The default through the old route moves the global repo_host role.
    expect((await api('POST', '/git/providers/gitea-house/default')).statusCode).toBe(200);
    await tick();
    const roles = (await api('GET', `/projects/${ids.shop.id}/integrations`)).json() as {
      roles: { role: string; value: unknown; source: string }[];
    };
    // The project keeps its pinned provider.
    expect(roles.roles.find((r) => r.role === 'repo_host')).toMatchObject({ value: 'gitea-lab', source: 'project' });
    expect(((await api('GET', '/config?effective=1')).json() as { effective: JsonObject }).effective).toMatchObject({
      integrations: { roles: { repo_host: 'gitea-house' } },
    });
    // Kind-specific routes are not deprecated.
    expect((await api('GET', '/accounts')).headers.deprecation).toBeUndefined();
    expect((await api('POST', '/git/providers/gitea-lab/test')).headers.deprecation).toBeUndefined();
  });

  it('a pasted provider token is used by the provider only; removing it deletes the token (VM-1091)', async () => {
    const added = await api('POST', '/git/providers', {
      name: 'gitea-paste',
      kind: 'gitea',
      url: 'https://paste.example.com',
      token_secret: { value: 'pasted-token-0123456789' },
    });
    expect(added.statusCode, added.body).toBe(201);
    await tick();
    const secret = 'GITEA_TOKEN_PASTE_EXAMPLE_COM';
    expect(await integration('gitea-paste')).toMatchObject({ auth: { secret } });
    // The mirrored integration is the provider itself, not a second user of its token.
    const listed = (await api('GET', '/secrets')).json() as {
      items: { name: string; used_by?: { kind: string; label: string }[] }[];
    };
    expect(listed.items.find((x) => x.name === secret)?.used_by).toEqual([
      expect.objectContaining({ kind: 'git_provider', label: 'git provider gitea-paste' }),
    ]);
    const removed = await api('DELETE', '/git/providers/gitea-paste?delete_secret=true');
    expect(removed.statusCode, removed.body).toBe(200);
    expect(removed.json()).toMatchObject({ deleted_secrets: [secret], unused_secrets: [] });
    expect((await api('GET', `/secrets/${secret}`)).statusCode).toBe(404);
    await tick();
    expect(await integration('gitea-paste')).toBeUndefined();
  });

  it('old account routes keep working: create and delete are mirrored with the same id', async () => {
    const created = await api('POST', '/accounts', { provider: 'codex', name: 'cx-2', kind: 'subscription' });
    expect(created.statusCode, created.body).toBe(201);
    expect(created.headers.link).toBe('</api/v1/integrations>; rel="successor-version"');
    await tick();
    const id = created.json().id as string;
    expect(await integration(id)).toMatchObject({ name: 'cx-2', provider: 'codex', kinds: ['ai'] });
    const patched = await api('PATCH', `/accounts/${id}`, { enabled: false });
    expect(patched.statusCode).toBe(200);
    expect(patched.headers.deprecation).toBeUndefined();
    await tick();
    expect((await integration(id))?.enabled).toBe(false);
    const gone = await api('DELETE', `/accounts/${id}`);
    expect(gone.statusCode).toBe(200);
    expect(gone.headers.link).toBe(`</api/v1/integrations/${id}>; rel="successor-version"`);
    await tick();
    expect(await integration(id)).toBeUndefined();
  });

  it('accounts are AI integrations with Test and health (VM-824)', async () => {
    const list = (await api('GET', '/integrations')).json() as { items: Integration[] };
    const ai = list.items.filter((i) => i.kinds.includes('ai')).map((i) => [i.name, i.provider, i.adapter]);
    expect(ai.sort()).toEqual([
      ['cx', 'codex', true],
      ['key-b', 'claude', true],
      ['max-a', 'claude', true],
    ]);
    const sub = await api('POST', '/integrations/max-a/test');
    expect(sub.statusCode, sub.body).toBe(200);
    expect(sub.json()).toMatchObject({ ok: true, identity: 'subscription' });
    const cx = await api('POST', '/integrations/cx/test');
    expect(cx.json()).toMatchObject({ ok: true, capabilities: [{ name: 'runs' }, { name: 'device_login', ok: true }] });
    const key = await api('POST', '/integrations/key-b/test');
    expect(key.json()).toMatchObject({
      ok: true,
      identity: 'api key',
      capabilities: [{}, { name: 'models', ok: true }],
    });
    expect(modelCalls).toEqual(['https://api.anthropic.com/v1/models?limit=1']);
    expect(key.body).not.toContain('value-of-claude_key');
    expect((await integration('key-b'))?.last_test).toMatchObject({ ok: true });
  });

  it('a gemini integration (VM-1155): an API key secret ref, Test against the models API, the dev provider', async () => {
    const sub = await api('POST', '/integrations', { name: 'gem-sub', provider: 'gemini', kinds: ['ai'] });
    expect(sub.statusCode, sub.body).toBe(400);
    const add = await api('POST', '/integrations', {
      name: 'gem',
      provider: 'gemini',
      kinds: ['ai'],
      auth: { method: 'token', secret: 'GEMINI_KEY' },
    });
    expect(add.statusCode, add.body).toBe(201);
    expect(add.json()).toMatchObject({
      provider: 'gemini',
      adapter: true,
      allowed_modes: ['chat', 'research', 'dev'],
    });
    // The account behind it (same id): an API key whose secret goes to gemini runs.
    const account = db.repos.accounts.get((add.json() as Integration).id);
    expect(account).toMatchObject({ provider: 'gemini', kind: 'api_key', secret: 'GEMINI_KEY' });
    const test = await api('POST', '/integrations/gem/test');
    expect(test.json()).toMatchObject({
      ok: true,
      identity: 'api key',
      capabilities: [{}, { name: 'models', ok: true }],
    });
    expect(modelCalls).toEqual(['https://generativelanguage.googleapis.com/v1beta/models?pageSize=1']);
    expect(test.body).not.toContain('value-of-gemini_key');
    const dev = await api('PATCH', '/config', { modes: { dev: { provider: 'gemini', model: 'gemini-4-hydrogen' } } });
    expect(dev.statusCode, dev.body).toBe(200);
    // Gemini's default run modes leave out test runs.
    expect((await api('PATCH', '/config', { modes: { test: { provider: 'gemini' } } })).statusCode).toBe(400);
  });

  it('an openrouter integration (VM-1313): API key only, Test reads credits into the account, the dev provider', async () => {
    const sub = await api('POST', '/integrations', { name: 'or-sub', provider: 'openrouter', kinds: ['ai'] });
    expect(sub.statusCode, sub.body).toBe(400);
    const add = await api('POST', '/integrations', {
      name: 'or',
      provider: 'openrouter',
      kinds: ['ai'],
      auth: { method: 'token', secret: 'OR_KEY' },
    });
    expect(add.statusCode, add.body).toBe(201);
    expect(add.json()).toMatchObject({
      provider: 'openrouter',
      adapter: true,
      allowed_modes: ['chat', 'research', 'dev'],
    });
    const id = (add.json() as Integration).id;
    expect(db.repos.accounts.get(id)).toMatchObject({ provider: 'openrouter', kind: 'api_key', secret: 'OR_KEY' });
    orKey = { label: 'vibem', limit: 10, limit_remaining: 6, usage: 4, limit_reset: null };
    const test = await api('POST', '/integrations/or/test');
    expect(test.json()).toMatchObject({ ok: true, identity: 'api key · vibem' });
    expect(modelCalls).toEqual(['https://openrouter.ai/api/v1/key']);
    expect(test.body).not.toContain('value-of-or_key');
    expect(db.repos.accounts.get(id)?.provider_limits?.windows).toEqual([
      { name: 'credits', utilization: 0.4, resets_at: null, status: 'allowed', window_minutes: null },
    ]);
    // Used-up credits: the Test fails and the account is exhausted (no run picks it).
    orKey = { label: 'vibem', limit: 10, limit_remaining: 0, usage: 10, limit_reset: null };
    expect((await api('POST', '/integrations/or/test')).json()).toMatchObject({ ok: false });
    expect(db.repos.accounts.get(id)).toMatchObject({ state: 'exhausted' });
    const dev = await api('PATCH', '/config', {
      modes: { dev: { provider: 'openrouter', model: 'openrouter/anthropic/claude-sonnet-5.5' } },
    });
    expect(dev.statusCode, dev.body).toBe(200);
    expect((await api('PATCH', '/config', { modes: { test: { provider: 'openrouter' } } })).statusCode).toBe(400);
  });

  it('openrouter routing settings (VM-1314, VM-1316): provider_order or preset, data_collection, harness; strict', async () => {
    const base = { provider: 'openrouter', kinds: ['ai'], auth: { method: 'token', secret: 'OR_KEY' } };
    const refused = async (name: string, settings: Record<string, unknown>, match: RegExp) => {
      const res = await api('POST', '/integrations', { ...base, name, settings });
      expect(res.statusCode, res.body).toBe(400);
      expect(res.json().error.message).toMatch(match);
      expect(db.repos.accounts.list().some((a) => a.name === name)).toBe(false);
    };
    await refused('or-unknown', { provider_order: ['anthropic'], sort: 'price' }, /unrecognized key.*sort/i);
    await refused('or-both', { provider_order: ['anthropic'], preset: 'coding' }, /exclude each other/);
    await refused('or-dc', { data_collection: 'maybe' }, /settings\.data_collection/);
    await refused('or-slug', { provider_order: ['Anthropic Inc'] }, /provider slug/);
    await refused('or-list', { provider_order: 'anthropic' }, /settings\.provider_order/);
    await refused('or-empty', { provider_order: [] }, /settings\.provider_order/);
    await refused('or-twice', { provider_order: ['anthropic', 'anthropic'] }, /listed twice/);
    await refused('or-preset', { preset: '@preset/coding' }, /preset slug/);

    const add = await api('POST', '/integrations', {
      ...base,
      name: 'or-routed',
      settings: { provider_order: ['anthropic', 'google-vertex'], data_collection: 'allow' },
    });
    expect(add.statusCode, add.body).toBe(201);
    const id = (add.json() as Integration).id;
    expect(db.repos.integrations.get(id)?.settings).toEqual({
      account_kind: 'api_key',
      provider_order: ['anthropic', 'google-vertex'],
      data_collection: 'allow',
    });
    expect(openrouterRouting(db.repos.integrations.get(id)?.settings)).toEqual({
      order: ['anthropic', 'google-vertex'],
      data_collection: 'allow',
    });
    // The settings are replaced (the order goes when a preset comes); the account's kind stays.
    const patch = await api('PATCH', '/integrations/or-routed', { settings: { preset: 'coding' } });
    expect(patch.statusCode, patch.body).toBe(200);
    expect(db.repos.integrations.get(id)?.settings).toEqual({ account_kind: 'api_key', preset: 'coding' });
    expect(openrouterRouting(db.repos.integrations.get(id)?.settings)).toEqual({
      preset: 'coding',
      data_collection: 'deny',
    });
    const both = await api('PATCH', '/integrations/or-routed', {
      settings: { preset: 'coding', provider_order: ['anthropic'] },
    });
    expect(both.statusCode, both.body).toBe(400);
    expect(db.repos.integrations.get(id)?.settings).toEqual({ account_kind: 'api_key', preset: 'coding' });
    // The settings fields the dialog offers: the routing keys with their help.
    // harness claude (VM-1316): no routing, data collection allowed explicitly; anthropic/* models then run Claude Code.
    const cc = async (settings: Record<string, unknown>) =>
      api('PATCH', '/integrations/or-routed', { settings: settings as JsonObject });
    expect((await cc({ harness: 'claude' })).json().error.message).toMatch(/harness claude cannot enforce/);
    expect((await cc({ harness: 'claude', data_collection: 'allow', preset: 'coding' })).statusCode).toBe(400);
    expect((await cc({ harness: 'codex', data_collection: 'allow' })).statusCode).toBe(400);
    const ok = await cc({ harness: 'claude', data_collection: 'allow' });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(db.repos.integrations.get(id)?.settings).toEqual({
      account_kind: 'api_key',
      harness: 'claude',
      data_collection: 'allow',
    });
    // The dialog's fields: preset, data collection and harness (the order is a list: `--setting provider_order=[…]`).
    const providers = (await api('GET', '/integration-providers')).json() as {
      items: { provider: string; settings_fields: { key: string; options?: string[] }[] }[];
    };
    const or = providers.items.find((p) => p.provider === 'openrouter');
    expect(or?.settings_fields.map((f) => f.key)).toEqual(['preset', 'data_collection', 'harness']);
    // Data collection and harness are selects of their enum values (VM-1340).
    expect(or?.settings_fields.map((f) => f.options)).toEqual([undefined, ['allow', 'deny'], ['opencode', 'claude']]);
    // No settings at all: data collection denied.
    expect(openrouterRouting(undefined)).toEqual({ data_collection: 'deny' });
  });

  it('run_modes (VM-903): owner-only, defaults per provider, config refuses a mode no integration serves', async () => {
    // Defaults: claude and codex serve every mode.
    const cx = (await integration('cx'))!;
    expect(cx).toMatchObject({
      run_modes: null,
      allowed_modes: ['dev', 'test', 'merge', 'controller', 'chat', 'research', 'design'],
    });
    expect((await integration('gitea-lab'))?.allowed_modes).toBeNull();
    // A controller cannot narrow or widen them (not even with permissions: the field is the owner's).
    const ctl = new TokenService({ repos: db.repos }).create({ scope: 'controller:global' }).secret;
    const denied = await app.inject({
      method: 'PATCH',
      url: '/api/v1/integrations/cx',
      headers: { authorization: `Bearer ${ctl}` },
      payload: { run_modes: ['chat'] },
    });
    expect(denied.statusCode, denied.body).toBe(403);
    // Only ai integrations take them.
    const wrong = await api('PATCH', '/integrations/gitea-lab', { run_modes: ['dev'] });
    expect(wrong.statusCode).toBe(400);
    // The owner narrows codex to chat + research (order normalised).
    const set = await api('PATCH', '/integrations/cx', { run_modes: ['research', 'chat'] });
    expect(set.statusCode, set.body).toBe(200);
    expect(set.json()).toMatchObject({ run_modes: ['chat', 'research'], allowed_modes: ['chat', 'research'] });
    expect(db.repos.accounts.getByName('cx')).toMatchObject({ provider: 'codex' }); // still the same account

    // Config: pointing dev at codex is refused; claude stays fine; unrelated writes are not blocked.
    const dev = await api('PATCH', '/config', { modes: { dev: { provider: 'codex' } } });
    expect(dev.statusCode, dev.body).toBe(400);
    expect(dev.json()).toMatchObject({
      error: { details: { reason: 'mode_not_allowed', paths: ['modes.dev.provider'] } },
    });
    expect(dev.body).toContain('no enabled codex integration serves dev runs');
    const fallback = await api('PATCH', '/config', { limits: { fallback: { test: 'codex' } } });
    expect(fallback.statusCode).toBe(400);
    expect(fallback.json()).toMatchObject({ error: { details: { paths: ['limits.fallback.test'] } } });
    const rule = await api('PATCH', '/config', {
      model_policy: { rules: [{ when: { modes: ['research'] }, set: { provider: 'codex' }, reason: 'r' }] },
    });
    expect(rule.statusCode, rule.body).toBe(200); // research is served
    const rule2 = await api('PATCH', '/config', {
      model_policy: { rules: [{ when: {}, set: { provider: 'codex' }, reason: 'every mode' }] },
    });
    expect(rule2.statusCode).toBe(400);
    expect((await api('PATCH', '/config', { modes: { dev: { provider: 'claude' } } })).statusCode).toBe(200);

    // Selection: a dev run never gets the codex account, a research run does.
    const accounts = new AccountService({ db, repos: db.repos });
    const docs = ids.docs.id;
    expect(accounts.select({ provider: 'codex', projectId: docs, nodeId: 'n1', mode: 'dev' })).toBeUndefined();
    expect(accounts.select({ provider: 'codex', projectId: docs, nodeId: 'n1', mode: 'research' })?.name).toBe('cx');
    // Back to the default.
    const reset = await api('PATCH', '/integrations/cx', { run_modes: null });
    expect(reset.json()).toMatchObject({ run_modes: null });
    expect(accounts.select({ provider: 'codex', projectId: docs, nodeId: 'n1', mode: 'dev' })?.name).toBe('cx');
  });

  it('writes through /integrations reach accounts and git providers', async () => {
    const acc = await api('POST', '/integrations', {
      name: 'key-c',
      provider: 'claude',
      auth: { method: 'token', secret: 'CLAUDE_KEY' },
      allowed_projects: ['shop'],
    });
    expect(acc.statusCode, acc.body).toBe(201);
    const id = (acc.json() as Integration).id;
    expect(db.repos.accounts.get(id)).toMatchObject({
      name: 'key-c',
      kind: 'api_key',
      secret: 'CLAUDE_KEY',
      allowed_projects: [ids.shop.id],
    });
    const off = await api('PATCH', '/integrations/key-c', { enabled: false, name: 'key-d' });
    expect(off.statusCode, off.body).toBe(200);
    expect(db.repos.accounts.get(id)).toMatchObject({ name: 'key-d', enabled: false });
    expect((off.json() as Integration).name).toBe('key-d');
    expect((await api('DELETE', '/integrations/key-d')).statusCode).toBe(200);
    expect(db.repos.accounts.get(id)).toBeUndefined();

    const git = await api('POST', '/integrations', {
      name: 'gitea-new',
      provider: 'gitea',
      url: 'https://new.example.com',
      auth: { method: 'token', secret: 'HOME_TOKEN' },
      settings: { owner: 'team', events: 'poll', poll_seconds: 120 },
    });
    expect(git.statusCode, git.body).toBe(201);
    expect(db.repos.gitProviders.get('gitea-new')).toMatchObject({
      kind: 'gitea',
      owner: 'team',
      token_secret: 'HOME_TOKEN',
    });
    expect((git.json() as Integration).migrated_from).toEqual({ table: 'git_providers', key: 'gitea-new' });
    // Settings the git provider record has no column for stay on the row (VM-1176: they were dropped).
    expect((git.json() as Integration).settings).toEqual({ owner: 'team', events: 'poll', poll_seconds: 120 });
    // Settings are replaced: a cleared owner goes from the row and the record (the dialog's empty Owner field).
    const cleared = await api('PATCH', '/integrations/gitea-new', { settings: { events: 'poll' } });
    expect(cleared.statusCode, cleared.body).toBe(200);
    expect((cleared.json() as Integration).settings).toEqual({ events: 'poll' });
    expect(db.repos.gitProviders.get('gitea-new')?.owner).toBeNull();
    const owned = await api('PATCH', '/integrations/gitea-new', { settings: { owner: 'team-b', events: 'poll' } });
    expect((owned.json() as Integration).settings).toEqual({ owner: 'team-b', events: 'poll' });
    expect(db.repos.gitProviders.get('gitea-new')?.owner).toBe('team-b');
    const moved = await api('PATCH', '/integrations/gitea-new', { url: 'https://moved.example.com' });
    expect(moved.statusCode, moved.body).toBe(200);
    expect(db.repos.gitProviders.get('gitea-new')?.url).toBe('https://moved.example.com');
    expect((await api('DELETE', '/integrations/gitea-new')).statusCode).toBe(200);
    expect(db.repos.gitProviders.get('gitea-new')).toBeUndefined();

    // The registry row the data migration made from docs' registry.* is its own record since VM-1695.
    const reg = await api('PATCH', '/integrations/registry-docs', { settings: { namespace: 'other' } });
    expect(reg.statusCode, reg.body).toBe(200);
    expect((reg.json() as Integration).settings).toEqual({ namespace: 'other' });
    expect((reg.json() as Integration).migrated_from).toBeNull();
    // A notification channel's row is its own record since VM-1693: edited like any integration.
    const ntfy = await api('PATCH', '/integrations/ntfy', { settings: { topic: 'other' } });
    expect(ntfy.statusCode, ntfy.body).toBe(200);
    expect((ntfy.json() as Integration).settings).toEqual({ topic: 'other' });
  });

  it('owner role changes go back to the legacy settings; legacy setting changes move the roles', async () => {
    const set = await api('PATCH', '/config', {
      integrations: { roles: { notify: ['webpush'], registry: 'builtin' } },
    });
    expect(set.statusCode, set.body).toBe(200);
    await tick();
    await tick();
    const global = db.repos.config.get()!.data as { notifications: { channels: string[] } };
    expect(global.notifications.channels).toEqual(['webpush']);
    // The registry role is read as it is (VM-1695): no registry.* is written back.
    expect(global).not.toHaveProperty('registry');
    // And the other way: the old config key moves the role.
    expect((await api('PATCH', '/config', { notifications: { channels: ['webpush', 'ntfy'] } })).statusCode).toBe(200);
    await tick();
    await tick();
    const eff = (await api('GET', '/config?effective=1')).json() as { effective: JsonObject };
    expect(eff.effective).toMatchObject({
      integrations: { roles: { notify: ['webpush', 'ntfy'], registry: 'builtin' } },
      notifications: { channels: ['webpush', 'ntfy'] },
    });
  });

  it('GitHub rows keep App auth and extra secrets their git provider record cannot hold (VM-1159/VM-1210)', async () => {
    const app = await api('POST', '/integrations', {
      name: 'gh-app',
      provider: 'github',
      url: 'https://github.com',
      auth: { method: 'app', secret: { value: 'pem-of-the-app-not-real' } },
      settings: { owner: 'acme', app_id: '1234' },
    });
    expect(app.statusCode, app.body).toBe(201);
    expect((app.json() as Integration).auth.method).toBe('app');
    expect((app.json() as Integration).run_tokens).toEqual({ problem: null });
    expect(db.repos.gitProviders.get('gh-app')).toMatchObject({ kind: 'github', owner: 'acme' });
    // A record change (a rename through the integration) keeps the App auth.
    const renamed = await api('PATCH', '/integrations/gh-app', { name: 'gh-app2' });
    expect(renamed.statusCode, renamed.body).toBe(200);
    expect((renamed.json() as Integration).auth.method).toBe('app');

    const pat = await api('POST', '/integrations', {
      name: 'gh-pat',
      provider: 'github',
      url: 'https://github.com',
      auth: { method: 'token', secret: { value: 'pat-not-real-1234' } },
      settings: { owner: 'acme', app_id: '1234' },
    });
    expect(pat.statusCode, pat.body).toBe(201);
    expect((pat.json() as Integration).run_tokens?.problem).toMatch(/app_private_key/);
    const key = await api('PATCH', '/integrations/gh-pat', {
      auth: { method: 'token', extra: { app_private_key: { value: 'pem-for-run-tokens-not-real' } } },
    });
    expect(key.statusCode, key.body).toBe(200);
    const withKey = key.json() as Integration;
    expect(Object.keys(withKey.auth.extra)).toEqual(['app_private_key']);
    expect(withKey.auth.secret).toBe((pat.json() as Integration).auth.secret);
    expect(withKey.run_tokens).toEqual({ problem: null });
    const moved = await api('PATCH', '/integrations/gh-pat', { url: 'https://github.com/' });
    expect(Object.keys((moved.json() as Integration).auth.extra)).toEqual(['app_private_key']);
    const removed = await api('PATCH', '/integrations/gh-pat', { auth: { method: 'token', extra: {} } });
    expect((removed.json() as Integration).auth.extra).toEqual({});
  });

  it('a git integration keeps its allowed projects through create, patch and the legacy sync (VM-1358)', async () => {
    const created = await api('POST', '/integrations', {
      name: 'gh-hq',
      provider: 'github',
      url: 'https://github.com',
      auth: { method: 'token', secret: 'HOME_TOKEN' },
      settings: { owner: 'acme' },
      allowed_projects: ['shop'],
    });
    expect(created.statusCode, created.body).toBe(201);
    expect((created.json() as Integration).allowed_projects).toEqual([ids.shop.id]);
    expect((await integration('gh-hq'))?.allowed_projects).toEqual([ids.shop.id]);

    // A legacy record change (the old route, a direct write) re-mirrors the row: the projects stay.
    db.repos.gitProviders.update('gh-hq', { owner: 'acme-2' });
    syncLegacyIntegrations(db);
    expect(await integration('gh-hq')).toMatchObject({
      allowed_projects: [ids.shop.id],
      settings: { owner: 'acme-2' },
    });

    // Patch (integration set --projects): persisted on the row, kept by the next sync and by a record change.
    const moved = await api('PATCH', '/integrations/gh-hq', { allowed_projects: ['docs'] });
    expect(moved.statusCode, moved.body).toBe(200);
    expect((moved.json() as Integration).allowed_projects).toEqual([ids.docs.id]);
    const renamed = await api('PATCH', '/integrations/gh-hq', { name: 'gh-hq2', url: 'https://github.com/' });
    expect(renamed.statusCode, renamed.body).toBe(200);
    syncLegacyIntegrations(db);
    expect((await integration('gh-hq2'))?.allowed_projects).toEqual([ids.docs.id]);

    // Role resolution refuses it for a project it is not allowed for.
    const role = await api('PATCH', '/projects/shop/config', { integrations: { roles: { repo_host: 'gh-hq2' } } });
    expect(role.statusCode, role.body).toBe(400);
    expect(role.json().error.details).toMatchObject({ reason: 'not_allowed' });
    expect(
      (await api('PATCH', '/projects/docs/config', { integrations: { roles: { repo_host: 'gh-hq2' } } })).statusCode,
    ).toBe(200);
    // Narrowing it away from docs now answers 409 (docs' role uses it); `all` widens it again.
    expect((await api('PATCH', '/integrations/gh-hq2', { allowed_projects: ['shop'] })).statusCode).toBe(409);
    const all = await api('PATCH', '/integrations/gh-hq2', { allowed_projects: [] });
    expect((all.json() as Integration).allowed_projects).toEqual([]);
    syncLegacyIntegrations(db);
    expect((await integration('gh-hq2'))?.allowed_projects).toEqual([]);
  });

  it('a GitLab integration as the registry role is its container registry (VM-837, read from the role since VM-1695)', async () => {
    const gl = await api('POST', '/integrations', {
      name: 'gitlab-team',
      provider: 'gitlab',
      url: 'https://gitlab.com',
      kinds: ['git', 'registry'],
      auth: { method: 'token', secret: 'HOME_TOKEN' },
      settings: { owner: 'Team' },
    });
    expect(gl.statusCode, gl.body).toBe(201);
    expect((gl.json() as Integration).kinds).toContain('registry');
    const set = await api('PATCH', '/config', { integrations: { roles: { registry: 'gitlab-team' } } });
    expect(set.statusCode, set.body).toBe(200);
    await tick();
    await tick();
    expect(db.repos.config.get()!.data).not.toHaveProperty('registry');
    const registry = new RegistryService({ repos: db.repos, gitProviders: { list: () => [] } });
    expect(registry.location()).toMatchObject({
      kind: 'external',
      source: 'global',
      registry: 'registry.gitlab.com',
      namespace: 'team/vibemachine-images',
      username: 'vibemachine',
      secret: 'HOME_TOKEN',
    });
  });
});
