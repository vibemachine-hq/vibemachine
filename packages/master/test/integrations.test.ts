// Integrations (SPEC §17.44, task VM-817): CRUD over the API and the generated MCP tools with secret refs and allowed
// projects, Test connection through a fake adapter (capabilities + missing scopes), and no secret value in answers,
// events (the audit log) or the master's log.
/* eslint-disable @typescript-eslint/no-explicit-any -- JSON answers are inspected loosely in assertions */
import { Writable } from 'node:stream';
import { ExtensionRegistry, type Integration } from '@vibem/shared';
import { FakeIntegrationAdapter } from '@vibem/shared/testing';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { z } from 'zod';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider } from '../src/git/index.js';
import { settingsFields } from '../src/integrations/service.js';
import { Redactor } from '../src/redact.js';
import { SecretVault } from '../src/secrets/index.js';
import { memoryDb } from './db.js';

const TOKEN = 'fake-integration-token-value-4711'; // no provider token shape: the secret scan stays quiet

describe('integrations API (VM-817)', () => {
  let db: MasterDatabase;
  let app: FastifyInstance;
  let owner: string;
  let ctlShop: string;
  let ctlGlobal: string;
  let shopId: string;
  let adapter: FakeIntegrationAdapter;
  let logs: string;

  beforeEach(async () => {
    db = memoryDb();
    logs = '';
    const tokens = new TokenService({ repos: db.repos });
    owner = tokens.create({ scope: 'owner' }).secret;
    ctlGlobal = tokens.create({ scope: 'controller:global' }).secret;
    shopId = db.repos.projects.create({ slug: 'shop', name: 'Shop' }).id;
    db.repos.projects.create({ slug: 'other', name: 'Other' });
    ctlShop = tokens.create({ scope: `controller:${shopId}` }).secret;
    adapter = new FakeIntegrationAdapter('fakehub', ['git', 'registry', 'tracker']);
    const registry = new ExtensionRegistry();
    registry.register('adapter', adapter);
    const redactor = new Redactor();
    const vault = new SecretVault({ repos: db.repos, key: Buffer.alloc(32, 7), redactor });
    const sink = new Writable({
      write(chunk, _enc, done) {
        logs += String(chunk);
        done();
      },
    });
    app = await buildApp({
      env: loadEnv({ VIBEM_ROLE: 'master' }),
      logger: pino({ level: 'trace' }, sink),
      redactor,
      vault,
      db,
      tokens,
      git: new FakeGitProvider('vibem'),
      extensions: registry,
    });
    await app.ready();
  });
  afterEach(async () => {
    await app.close();
    db.close();
  });

  const api = (method: string, url: string, payload?: unknown, bearer = owner, headers: object = {}) =>
    app.inject({
      method: method as never,
      url: `/api/v1${url}`,
      headers: { authorization: `Bearer ${bearer}`, ...headers },
      ...(payload !== undefined ? { payload: payload as object } : {}),
    });

  const add = async (body: object = {}) => {
    const res = await api('POST', '/integrations', {
      name: 'FakeHub Main',
      provider: 'fakehub',
      url: 'https://hub.example.com/',
      auth: { method: 'token', secret: { value: TOKEN }, username: 'bot' },
      settings: { org: 'acme' },
      ...body,
    });
    expect(res.statusCode, res.body).toBe(201);
    return res.json() as Integration;
  };

  it('creates with a pasted token stored as a vault secret ref; reads, renames (alias), changes and deletes', async () => {
    const created = await add({ allowed_projects: ['shop'] });
    expect(created).toMatchObject({
      name: 'FakeHub Main',
      provider: 'fakehub',
      kinds: ['git', 'registry', 'tracker'],
      url: 'https://hub.example.com',
      auth: { method: 'token', secret: 'INTEGRATION_FAKEHUB_MAIN_TOKEN', username: 'bot', extra: {} },
      allowed_projects: [shopId],
      enabled: true,
      source: 'owner',
      adapter: true,
      health: { state: 'unknown' },
    });
    expect(db.repos.secrets.get('INTEGRATION_FAKEHUB_MAIN_TOKEN')).toMatchObject({
      created_for: `integration:${created.id}`,
    });
    // Names are unique ignoring case.
    const dup = await api('POST', '/integrations', { name: 'fakehub main', provider: 'fakehub' });
    expect(dup.statusCode).toBe(409);
    // By id, by name (any case).
    expect((await api('GET', `/integrations/${created.id}`)).json().name).toBe('FakeHub Main');
    expect((await api('GET', '/integrations/fakehub%20main')).json().id).toBe(created.id);

    // Rename with If-Match; the old name keeps resolving.
    const stale = await api('PATCH', `/integrations/${created.id}`, { name: 'hub' }, owner, { 'if-match': '"7"' });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error.code).toBe('version_conflict');
    const renamed = await api('PATCH', '/integrations/FakeHub Main'.replace(' ', '%20'), {
      name: 'hub',
      kinds: ['git'],
    });
    expect(renamed.statusCode, renamed.body).toBe(200);
    expect(renamed.json()).toMatchObject({ name: 'hub', kinds: ['git'], version: 2 });
    expect((await api('GET', '/integrations/FakeHub%20Main')).json().name).toBe('hub');

    // Allowed projects: a project controller sees only what its project may use.
    expect((await api('GET', '/integrations', undefined, ctlShop)).json().items).toHaveLength(1);
    const narrowed = await api('PATCH', '/integrations/hub', { allowed_projects: ['other'] });
    expect(narrowed.statusCode).toBe(200);
    expect((await api('GET', '/integrations', undefined, ctlShop)).json().items).toHaveLength(0);
    expect((await api('GET', '/integrations/hub', undefined, ctlShop)).statusCode).toBe(404);

    // The global controller may rename/toggle, not touch credentials or where they go.
    expect((await api('PATCH', '/integrations/hub', { enabled: false }, ctlGlobal)).statusCode).toBe(200);
    expect((await api('PATCH', '/integrations/hub', { auth: { method: 'none' } }, ctlGlobal)).statusCode).toBe(403);
    expect((await api('PATCH', '/integrations/hub', { url: 'https://evil.example.com' }, ctlGlobal)).statusCode).toBe(
      403,
    );

    const del = await api('DELETE', '/integrations/hub?delete_secret=true');
    expect(del.statusCode, del.body).toBe(200);
    expect(del.json()).toMatchObject({ ok: true, deleted_secrets: ['INTEGRATION_FAKEHUB_MAIN_TOKEN'] });
    expect((await api('GET', '/integrations')).json().items).toEqual([]);
    const types = db.repos.events
      .list({ limit: 500 })
      .map((e) => e.type)
      .filter((t) => t.startsWith('integration.'));
    expect(types).toEqual(
      expect.arrayContaining([
        'integration.created',
        'integration.renamed',
        'integration.updated',
        'integration.deleted',
      ]),
    );
  });

  it('lists the providers the add flow offers: spec table plus registered adapters (VM-1037)', async () => {
    const res = await api('GET', '/integration-providers');
    expect(res.statusCode, res.body).toBe(200);
    const items = (res.json() as { items: { provider: string }[] }).items;
    expect(items.find((i) => i.provider === 'fakehub')).toMatchObject({
      kinds: ['git', 'registry', 'tracker'],
      adapter: true,
      auth_methods: ['token', 'basic', 'none'],
      needs_url: false,
      presets: [],
    });
    // Forgejo has an adapter with the Codeberg preset (VM-829); harbor is still only in the spec table.
    expect(items.find((i) => i.provider === 'forgejo')).toMatchObject({
      kinds: ['git', 'registry', 'tracker'],
      adapter: true,
      auth_methods: ['token'],
      needs_url: true,
      presets: [{ id: 'codeberg', label: 'Codeberg', url: 'https://codeberg.org', settings: {} }],
    });
    expect(items.find((i) => i.provider === 'ssh')).toMatchObject({
      adapter: false,
      auth_methods: [],
      needs_url: null,
    });
    expect(items.find((i) => i.provider === 'harbor')).toMatchObject({
      kinds: ['registry'],
      adapter: true,
      auth_methods: ['basic', 'token'],
      needs_url: true,
    });
    expect(items.map((i) => i.provider)).toEqual([...items.map((i) => i.provider)].sort());
    // Provider settings for the dialog (VM-1176): the provider's list, with or without an adapter.
    const fields = (p: string) =>
      (items as { provider: string; settings_fields: { key: string; required: boolean }[] }[]).find(
        (i) => i.provider === p,
      )!.settings_fields;
    expect(fields('harbor').map((f) => [f.key, f.required])).toEqual([
      ['project', true],
      ['pull_robot', false],
    ]);
    expect(fields('forgejo')).toEqual([
      expect.objectContaining({ key: 'owner', label: 'Owner', required: false }),
      expect.objectContaining({ key: 'clone_from_url', boolean: true, required: false }),
    ]);
    expect(fields('bitbucket')).toEqual([
      expect.objectContaining({ key: 'owner', label: 'Workspace', required: true }),
    ]);
    expect(fields('ntfy')).toEqual([expect.objectContaining({ key: 'topic', label: 'Topic', required: true })]);
    // GitHub App for per-run MCP tokens (VM-1210): its settings and its private key as an extra secret.
    expect(fields('github').map((f) => f.key)).toEqual(['owner', 'app_id', 'app_installation_id']);
    const extras = (p: string) =>
      (items as { provider: string; extra_secret_fields: { key: string; multiline: boolean }[] }[]).find(
        (i) => i.provider === p,
      )!.extra_secret_fields;
    expect(extras('github')).toEqual([expect.objectContaining({ key: 'app_private_key', multiline: true })]);
    // A Gitea's registry token and pull token (VM-1695); registry rows offer the pull token.
    expect(extras('gitea').map((f) => f.key)).toEqual(['registry', 'pull_secret']);
    for (const p of ['oci', 'harbor', 'gitlab'])
      expect(
        extras(p).map((f) => f.key),
        p,
      ).toEqual(['pull_secret']);
    // ntfy's adapter (VM-838) reads `topic`; the dialog offers it from the adapter schema.
    expect(fields('ntfy').map((f) => f.key)).toEqual(['topic']);
  });

  it("offers an adapter schema's text settings the provider list misses, never events/poll_seconds or deprecated aliases (VM-1176)", () => {
    const schema = z
      .object({
        project: z.string().max(255).optional(),
        namespace: z.string().describe('Path prefix of the images'),
        pull_robot: z.string().optional(),
        events: z.string().optional(),
        legacy_alias: z.string().optional().meta({ deprecated: true }),
        max_blob_mb: z.number().optional(),
      })
      .passthrough();
    const listed = [{ key: 'project', label: 'Project', required: true }];
    expect(settingsFields(listed, schema)).toEqual([
      { key: 'project', label: 'Project', help: null, placeholder: null, required: true },
      { key: 'namespace', label: 'Namespace', help: 'Path prefix of the images', placeholder: null, required: true },
      { key: 'pull_robot', label: 'Pull robot', help: null, placeholder: null, required: false },
    ]);
    expect(settingsFields([], undefined)).toEqual([]);
  });

  it('offers an enum setting with its options so the dialog shows a select (VM-1340)', () => {
    const schema = z.strictObject({
      mode: z.enum(['fast', 'safe']).optional().describe('fast or safe'),
      level: z.enum(['a', 'b']),
    });
    expect(settingsFields([{ key: 'kind', label: 'Kind', options: ['x', 'y'] }], schema)).toEqual([
      { key: 'kind', label: 'Kind', help: null, placeholder: null, required: false, options: ['x', 'y'] },
      {
        key: 'mode',
        label: 'Mode',
        help: 'fast or safe',
        placeholder: null,
        required: false,
        options: ['fast', 'safe'],
      },
      { key: 'level', label: 'Level', help: null, placeholder: null, required: true, options: ['a', 'b'] },
    ]);
  });

  it('offers a boolean setting as an on/off field (VM-1692)', () => {
    const schema = z.object({ allow_self_signed: z.boolean().optional(), count: z.number().optional() }).passthrough();
    expect(settingsFields([{ key: 'chat', label: 'Chat', boolean: true }], schema)).toEqual([
      { key: 'chat', label: 'Chat', help: null, placeholder: null, required: false, boolean: true },
      {
        key: 'allow_self_signed',
        label: 'Allow self signed',
        help: null,
        placeholder: null,
        required: false,
        boolean: true,
      },
    ]);
  });

  it('validates provider, kinds, auth, settings and allowed projects', async () => {
    const bad = async (body: object) =>
      (await api('POST', '/integrations', { name: 'x', provider: 'fakehub', ...body })).json().error;
    expect((await bad({ provider: 'nope' })).message).toMatch(/unknown provider nope/);
    expect((await bad({ kinds: ['notify'] })).message).toMatch(/cannot serve notify/);
    expect((await bad({ auth: { method: 'token' } })).message).toMatch(/needs a secret/);
    expect((await bad({ settings: { api_token: 'abc123' } })).message).toMatch(
      /settings.api_token looks like a secret/,
    );
    expect((await bad({ settings: { nested: { password: 'hunter22' } } })).message).toMatch(/looks like a secret/);
    expect((await bad({ allowed_projects: ['ghost'] })).message).toMatch(/project ghost not found/);
    expect((await bad({ name: 'a/b' })).code).toBe('validation_failed');
    expect((await bad({ url: 'https://user:pw@hub.example.com' })).code).toBe('validation_failed');
    // A spec provider without an adapter here can be recorded (migration, later milestones).
    const chat = await api('POST', '/integrations', {
      name: 'chat',
      provider: 'ssh',
      url: 'https://box.example.com',
    });
    expect(chat.statusCode, chat.body).toBe(201);
    expect(chat.json()).toMatchObject({ kinds: ['deploy'], adapter: false });
    const t = (await api('POST', '/integrations/chat/test')).json();
    expect(t).toMatchObject({
      ok: false,
      not_tested: true,
      error: expect.stringMatching(/no connection test for provider ssh/),
    });
  });

  it('Test connection reports capabilities and missing scopes, stores them and never returns the credential', async () => {
    const created = await add();
    adapter.missing = { pull_requests: ['pull_requests: write'], 'registry.push': ['write:packages'] };
    const res = await api('POST', `/integrations/${created.id}/test`);
    expect(res.statusCode, res.body).toBe(200);
    const result = res.json();
    expect(result).toMatchObject({ ok: true, reachable: true, version: '1.0.0-fake', identity: 'bot' });
    expect(result.missing_scopes).toEqual(['pull_requests: write', 'write:packages']);
    expect(result.capabilities).toContainEqual({
      name: 'pull_requests',
      ok: false,
      missing_scopes: ['pull_requests: write'],
      detail: 'missing scopes',
    });
    expect(result.capabilities).toContainEqual({ name: 'repos.read', ok: true, missing_scopes: [], detail: null });
    // The adapter got the resolved credential; nothing returned carries it.
    expect(adapter.calls.at(-1)?.cfg.auth.secret).toBe(TOKEN);
    const stored = (await api('GET', `/integrations/${created.id}`)).json();
    expect(stored.capabilities.items).toHaveLength(result.capabilities.length);
    expect(stored.last_test.missing_scopes).toEqual(['pull_requests: write', 'write:packages']);
    // registry.push is what the registry role needs (VM-2187): degraded with the scope; pull_requests is informational.
    expect(stored.health).toMatchObject({
      state: 'degraded',
      error: 'missing scope write:packages (registry.push, registry)',
    });
    expect(db.repos.events.list({ type: 'integration.tested', limit: 5 })[0]?.data).toMatchObject({
      ok: true,
      missing_scopes: ['pull_requests: write', 'write:packages'],
    });

    // A failing adapter that echoes the credential: scrubbed.
    adapter.failWith = `401 for token ${TOKEN}`;
    const failed = (await api('POST', '/integrations/FakeHub%20Main/test')).json();
    expect(failed).toMatchObject({ ok: false, error: '401 for token ***' });

    // Dry run before adding: nothing stored, the pasted value is not kept.
    adapter.failWith = null;
    const secretsBefore = db.repos.secrets.list().length;
    const draft = await api('POST', '/integrations/test', {
      name: 'draft',
      provider: 'fakehub',
      auth: { method: 'token', secret: { value: 'draft-token-value-0815' } },
    });
    expect(draft.statusCode, draft.body).toBe(200);
    expect(draft.json()).toMatchObject({ ok: true });
    expect(adapter.calls.at(-1)?.cfg.auth.secret).toBe('draft-token-value-0815');
    expect(db.repos.secrets.list()).toHaveLength(secretsBefore);
    expect((await api('GET', '/integrations')).json().items).toHaveLength(1);

    // No secret value in any answer above, in events or in the master's log.
    const events = JSON.stringify(db.repos.events.list({ limit: 500 }));
    expect(events).not.toContain(TOKEN);
    expect(events).not.toContain('draft-token-value-0815');
    expect(logs).not.toContain(TOKEN);
    expect(logs).not.toContain('draft-token-value-0815');
    expect(JSON.stringify(stored)).not.toContain(TOKEN);
  });

  it('rotating the token re-tests and keeps the same secret name', async () => {
    const created = await add();
    const res = await api('PATCH', `/integrations/${created.id}`, {
      auth: { method: 'token', secret: { value: 'rotated-token-value-1234' } },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().auth.secret).toBe('INTEGRATION_FAKEHUB_MAIN_TOKEN');
    await new Promise((r) => setTimeout(r, 20));
    expect(adapter.calls.some((c) => c.op === 'test' && c.cfg.auth.secret === 'rotated-token-value-1234')).toBe(true);
    expect(JSON.stringify(db.repos.events.list({ limit: 500 }))).not.toContain('rotated-token-value-1234');
  });

  it('CRUD through the generated MCP tools', async () => {
    let seq = 0;
    const call = async (name: string, args: object) => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/vibem-mcp',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${owner}` },
        payload: { jsonrpc: '2.0', id: ++seq, method: 'tools/call', params: { name, arguments: args } },
      });
      return res.json().result as any;
    };
    const created = await call('create_integration', {
      body: { name: 'mcp-hub', provider: 'fakehub', auth: { method: 'token', secret: { value: TOKEN } } },
    });
    expect(created.isError, JSON.stringify(created)).toBeUndefined();
    expect(created.structuredContent).toMatchObject({ name: 'mcp-hub', auth: { secret: 'INTEGRATION_MCP_HUB_TOKEN' } });
    const listed = await call('list_integrations', {});
    expect(listed.structuredContent.items.map((i: Integration) => i.name)).toEqual(['mcp-hub']);
    const patched = await call('patch_integration', { ref: 'mcp-hub', body: { allowed_projects: ['shop'] } });
    expect(patched.structuredContent.allowed_projects).toEqual([shopId]);
    const tested = await call('test_integration', { ref: 'mcp-hub' });
    expect(tested.structuredContent).toMatchObject({ ok: true });
    const shown = await call('get_integration', { ref: 'mcp-hub' });
    expect(JSON.stringify(shown)).not.toContain(TOKEN);
    const deleted = await call('delete_integration', { ref: 'mcp-hub' });
    expect(deleted.structuredContent).toMatchObject({ ok: true, unused_secrets: ['INTEGRATION_MCP_HUB_TOKEN'] });
  });
});
