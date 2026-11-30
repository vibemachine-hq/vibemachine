// Inline secrets (task VM-65, VM-43): a git provider's token pasted as a value becomes an auto-named vault secret;
// the value is never echoed by the API, events or logs; a new value rotates it; removing the provider offers (and on
// request performs) deleting the unused auto-created secret.
import { Writable } from 'node:stream';
import { ExtensionRegistry, type GitProvider, type Secret } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider } from '../src/git/fake.js';
import { createLogger } from '../src/logger.js';
import { Redactor } from '../src/redact.js';
import { McpService } from '../src/mcp/index.js';
import { InlineSecrets, SecretVault } from '../src/secrets/index.js';
import { memoryDb } from './db.js';

class NamedFake extends FakeGitProvider {
  constructor(override readonly name: string) {
    super();
  }
}

const TOKEN = 'paste-me-0123456789abcdef-first';
const ROTATED = 'paste-me-0123456789abcdef-second';

describe('inline secrets: git provider token (task VM-65)', () => {
  let db: MasterDatabase;
  let app: FastifyInstance;
  let vault: SecretVault;
  let owner: string;
  let logs: string;

  beforeEach(async () => {
    db = memoryDb();
    const tokens = new TokenService({ repos: db.repos });
    owner = tokens.create({ scope: 'owner' }).secret;
    const registry = new ExtensionRegistry();
    registry.registerBuiltin('git', new NamedFake('builtin') as GitProvider);
    const redactor = new Redactor();
    vault = new SecretVault({ repos: db.repos, key: Buffer.alloc(32, 7), redactor });
    logs = '';
    const destination = new Writable({
      write(chunk: Buffer, _enc, cb) {
        logs += chunk.toString();
        cb();
      },
    });
    app = await buildApp({
      env: loadEnv({ VIBEM_ROLE: 'master', VIBEM_GIT_PROVIDER: 'builtin' }),
      logger: createLogger({ level: 'trace', redactor, destination }),
      redactor,
      vault,
      db,
      tokens,
      extensions: registry,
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
  const secrets = async () => (await api('GET', '/secrets')).json().items as Secret[];
  const eventsText = () => JSON.stringify(db.repos.events.list({ limit: 500 }));

  it('a pasted token creates GITEA_TOKEN_<host>, is never echoed, rotates in place and is cleaned up', async () => {
    const add = await api('POST', '/git/providers', {
      name: 'gitea-home',
      kind: 'gitea',
      url: 'http://gitea.lan:3000/',
      token_secret: { value: TOKEN },
    });
    expect(add.statusCode, add.body).toBe(201);
    expect(add.json()).toMatchObject({ name: 'gitea-home', token_secret: 'GITEA_TOKEN_GITEA_LAN' });
    expect(add.body).not.toContain(TOKEN);
    expect(vault.reveal('GITEA_TOKEN_GITEA_LAN')).toBe(TOKEN);

    // The secrets list shows it as auto-created and used by the provider.
    let list = await secrets();
    expect(list.find((s) => s.name === 'GITEA_TOKEN_GITEA_LAN')).toMatchObject({
      created_for: 'git_provider:gitea-home',
      project_ids: [],
      used_by: [{ kind: 'git_provider', id: 'gitea-home', label: 'git provider gitea-home' }],
    });

    // A new value rotates the same secret (same name, new value, version bumped).
    const before = vault.get('GITEA_TOKEN_GITEA_LAN')!.version;
    const providerVersion = add.json().version as number;
    const rotated = await api('PATCH', '/git/providers/gitea-home', { token_secret: { value: ROTATED } });
    expect(rotated.statusCode, rotated.body).toBe(200);
    expect(rotated.json().token_secret).toBe('GITEA_TOKEN_GITEA_LAN');
    expect(rotated.json().version).toBeGreaterThan(providerVersion);
    expect(vault.reveal('GITEA_TOKEN_GITEA_LAN')).toBe(ROTATED);
    expect(vault.get('GITEA_TOKEN_GITEA_LAN')!.version).toBeGreaterThan(before);

    // A second provider on the same host gets its own name; a name input must exist.
    const second = await api('POST', '/git/providers', {
      name: 'gitea-two',
      kind: 'gitea',
      url: 'https://gitea.lan',
      token_secret: { value: TOKEN },
    });
    expect(second.json().token_secret).toBe('GITEA_TOKEN_GITEA_LAN_2');
    // The stored-text redaction (task 246) does not touch a pasted value even though TOKEN is a registered vault value.
    expect(vault.reveal('GITEA_TOKEN_GITEA_LAN_2')).toBe(TOKEN);
    const missing = await api('POST', '/git/providers', {
      name: 'gitea-three',
      kind: 'gitea',
      url: 'https://g3.lan',
      token_secret: { secret: 'NOPE' },
    });
    expect(missing.statusCode).toBe(404);
    expect(db.repos.gitProviders.get('gitea-three')).toBeUndefined();

    // Pasting a value over a hand-made secret creates a new auto-named one instead of overwriting the shared one.
    await api('POST', '/secrets', { name: 'SHARED_TOKEN', value: 'shared-value-1234' });
    await api('PATCH', '/git/providers/gitea-two', { token_secret: 'SHARED_TOKEN' });
    const auto2 = (await secrets()).find((s) => s.name === 'GITEA_TOKEN_GITEA_LAN_2');
    expect(auto2?.used_by).toEqual([]); // switched away: unused now
    const fresh = await api('PATCH', '/git/providers/gitea-two', { token_secret: { value: 'another-pasted-9876' } });
    expect(fresh.json().token_secret).toBe('GITEA_TOKEN_GITEA_LAN_3');
    expect(vault.reveal('SHARED_TOKEN')).toBe('shared-value-1234');

    // Cleanup lists (dry run) and deletes unused auto-created secrets only.
    const dry = await api('POST', '/secrets/cleanup', { dry_run: true });
    expect(dry.json()).toEqual({ unused_secrets: ['GITEA_TOKEN_GITEA_LAN_2'], deleted_secrets: [] });
    expect((await api('POST', '/secrets/cleanup', {})).json()).toEqual({
      unused_secrets: [],
      deleted_secrets: ['GITEA_TOKEN_GITEA_LAN_2'],
    });
    expect(vault.get('SHARED_TOKEN')).toBeDefined();

    // Removing a provider reports its unused auto-created secret; delete_secret=true deletes it.
    const rm1 = await api('DELETE', '/git/providers/gitea-home');
    expect(rm1.json()).toEqual({ ok: true, unused_secrets: ['GITEA_TOKEN_GITEA_LAN'], deleted_secrets: [] });
    expect(vault.get('GITEA_TOKEN_GITEA_LAN')).toBeDefined();
    const rm2 = await api('DELETE', '/git/providers/gitea-two?delete_secret=true');
    expect(rm2.json()).toEqual({ ok: true, unused_secrets: [], deleted_secrets: ['GITEA_TOKEN_GITEA_LAN_3'] });
    expect(vault.get('GITEA_TOKEN_GITEA_LAN_3')).toBeUndefined();
    list = await secrets();
    expect(list.map((s) => s.name).sort()).toEqual(['GITEA_TOKEN_GITEA_LAN', 'SHARED_TOKEN']);

    // Nothing ever echoed a pasted value: events (audit) and logs carry names only.
    for (const value of [TOKEN, ROTATED, 'another-pasted-9876']) {
      expect(eventsText()).not.toContain(value);
      expect(logs).not.toContain(value);
    }
    expect(eventsText()).toContain('GITEA_TOKEN_GITEA_LAN');
    expect(logs.length).toBeGreaterThan(0);
  });

  it('MCP env vars and headers: pasted values become MCP_<SERVER>_<KEY>, rotate, owner only (VM-67)', async () => {
    const KEY = 'mcp-pasted-api-key-0123456789';
    const BEARER = 'mcp-pasted-bearer-0123456789';
    const created = await api('POST', '/mcp', {
      name: 'search',
      transport: 'stdio',
      command: 'search-mcp',
      env: { API_KEY: { value: KEY }, REGION: 'eu' },
    });
    expect(created.statusCode, created.body).toBe(200);
    expect(created.json().env).toEqual({ API_KEY: '{{secret:MCP_SEARCH_API_KEY}}', REGION: 'eu' });
    expect(vault.reveal('MCP_SEARCH_API_KEY')).toBe(KEY);
    const web = await api('POST', '/mcp', {
      name: 'web',
      transport: 'http',
      url: 'https://mcp.example.test/mcp',
      headers: { Authorization: { value: `Bearer ${BEARER}` } },
    });
    expect(web.statusCode, web.body).toBe(200);
    expect(web.json().headers).toEqual({ Authorization: 'Bearer {{secret:MCP_WEB_AUTHORIZATION}}' });
    expect(vault.reveal('MCP_WEB_AUTHORIZATION')).toBe(BEARER);
    expect((await secrets()).find((s) => s.name === 'MCP_SEARCH_API_KEY')).toMatchObject({
      created_for: 'mcp_server:search',
      used_by: [{ kind: 'mcp_server', id: 'search', label: 'MCP server search' }],
    });

    // A new value rotates the same secret; a picked secret becomes a reference.
    const rotated = await api('PATCH', '/mcp/search', { env: { API_KEY: { value: 'rotated-key-0123456789' } } });
    expect(rotated.statusCode, rotated.body).toBe(200);
    expect(rotated.json().env).toEqual({ API_KEY: '{{secret:MCP_SEARCH_API_KEY}}' });
    expect(vault.reveal('MCP_SEARCH_API_KEY')).toBe('rotated-key-0123456789');
    await api('POST', '/secrets', { name: 'SHARED_KEY', value: 'shared-value-1234' });
    const picked = await api('PATCH', '/mcp/web', { headers: { Authorization: { secret: 'SHARED_KEY' } } });
    expect(picked.json().headers).toEqual({ Authorization: '{{secret:SHARED_KEY}}' });

    // A global controller may write MCP servers (after the owner confirms), but never paste secret values.
    const service = new McpService({ repos: db.repos, vault, inline: new InlineSecrets(vault) });
    expect(() =>
      service.create(
        { name: 'sneaky', transport: 'stdio', command: 'x', env: { TOKEN: { value: 'ctl-value-0123456789' } } },
        { actor: 'controller:global', owner: false },
      ),
    ).toThrow(/only the owner can store a secret value \(env.TOKEN\)/);
    expect(vault.list().some((s) => s.name.startsWith('MCP_SNEAKY'))).toBe(false);

    // Removing the server reports / deletes its unused auto-created secrets; web's own secret is unused already.
    expect((await api('DELETE', '/mcp/web')).json()).toEqual({
      ok: true,
      unused_secrets: [],
      deleted_secrets: [],
    });
    expect((await api('POST', '/secrets/cleanup', { dry_run: true })).json().unused_secrets).toEqual([
      'MCP_WEB_AUTHORIZATION',
    ]);
    expect((await api('DELETE', '/mcp/search?delete_secret=true')).json()).toEqual({
      ok: true,
      unused_secrets: [],
      deleted_secrets: ['MCP_SEARCH_API_KEY'],
    });
    for (const value of [KEY, BEARER, 'rotated-key-0123456789', 'ctl-value-0123456789']) {
      expect(eventsText()).not.toContain(value);
      expect(logs).not.toContain(value);
    }
  });

  it('an automation webhook secret: a pasted value becomes AUTOMATION_<NAME>_HMAC, rotates, cleanup (VM-82)', async () => {
    const HMAC = 'webhook-hmac-0123456789-first';
    const NEXT = 'webhook-hmac-0123456789-second';
    const hook = (secret: unknown) => ({ kind: 'webhook', url: 'https://hooks.example.test/in', secret });
    const created = await api('POST', '/automations', {
      name: 'notify ci',
      when: { events: ['run.ended'] },
      then: hook({ value: HMAC }),
    });
    expect(created.statusCode, created.body).toBe(201);
    const rule = created.json();
    expect(rule.then).toEqual({
      kind: 'webhook',
      url: 'https://hooks.example.test/in',
      secret: 'AUTOMATION_NOTIFY_CI_HMAC',
    });
    expect(vault.reveal('AUTOMATION_NOTIFY_CI_HMAC')).toBe(HMAC);
    expect((await secrets()).find((s) => s.name === 'AUTOMATION_NOTIFY_CI_HMAC')).toMatchObject({
      created_for: `automation:${rule.id}`,
      used_by: [{ kind: 'automation', id: rule.id, label: 'automation notify ci' }],
    });

    // A new value rotates the same secret; a name ({"secret"} or plain) is kept as a reference.
    const rotated = await api('PATCH', `/automations/${rule.id}`, { then: hook({ value: NEXT }) });
    expect(rotated.statusCode, rotated.body).toBe(200);
    expect(rotated.json().then.secret).toBe('AUTOMATION_NOTIFY_CI_HMAC');
    expect(vault.reveal('AUTOMATION_NOTIFY_CI_HMAC')).toBe(NEXT);
    const other = await api('POST', '/automations', {
      name: 'second',
      when: { events: ['run.ended'] },
      then: hook({ secret: 'AUTOMATION_NOTIFY_CI_HMAC' }),
    });
    expect(other.json().then.secret).toBe('AUTOMATION_NOTIFY_CI_HMAC');
    const named = await api('POST', '/automations', {
      name: 'third',
      when: { events: ['run.ended'] },
      then: hook('SOME_SHARED'),
    });
    expect(named.json().then.secret).toBe('SOME_SHARED');

    // Still used by "second": removing the first rule leaves it alone; removing the last one offers / deletes it.
    expect((await api('DELETE', `/automations/${rule.id}?delete_secret=true`)).json()).toEqual({
      ok: true,
      unused_secrets: [],
      deleted_secrets: [],
    });
    expect(vault.get('AUTOMATION_NOTIFY_CI_HMAC')).toBeDefined();
    // "second" did not create it: its removal does not offer someone else's secret.
    expect((await api('DELETE', `/automations/${other.json().id}`)).json()).toEqual({
      ok: true,
      unused_secrets: [],
      deleted_secrets: [],
    });
    const again = await api('POST', '/automations', {
      name: 'notify ci',
      when: { events: ['run.ended'] },
      then: hook({ value: HMAC }),
    });
    expect(again.json().then.secret).toBe('AUTOMATION_NOTIFY_CI_HMAC_2');
    expect((await api('DELETE', `/automations/${again.json().id}`)).json()).toEqual({
      ok: true,
      unused_secrets: ['AUTOMATION_NOTIFY_CI_HMAC_2'],
      deleted_secrets: [],
    });
    for (const value of [HMAC, NEXT]) {
      expect(eventsText()).not.toContain(value);
      expect(logs).not.toContain(value);
    }
  });

  it('Telegram bot token and ntfy token settings take a pasted value (VM-67)', async () => {
    const BOT = '123456:telegram-pasted-token-abcdef';
    const res = await api('PATCH', '/config', {
      notifications: {
        telegram: { bot_token_secret: { value: BOT }, chat_id: '42' },
        ntfy: { token_secret: { value: 'tk_ntfy-pasted-0123456789' } },
      },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().data.notifications).toMatchObject({
      telegram: { bot_token_secret: 'TELEGRAM_BOT_TOKEN', chat_id: '42' },
      ntfy: { token_secret: 'NTFY_TOKEN' },
    });
    expect(res.body).not.toContain(BOT);
    expect(vault.reveal('TELEGRAM_BOT_TOKEN')).toBe(BOT);
    expect((await secrets()).find((s) => s.name === 'TELEGRAM_BOT_TOKEN')).toMatchObject({
      created_for: 'setting:notifications.telegram.bot_token_secret',
      used_by: [
        {
          kind: 'setting',
          id: 'notifications.telegram.bot_token_secret',
          label: 'setting Telegram bot token',
        },
      ],
    });
    // A new value rotates the same secret.
    const again = await api('PATCH', '/config', {
      notifications: { telegram: { bot_token_secret: { value: '123456:rotated-telegram-token' } } },
    });
    expect(again.json().data.notifications.telegram.bot_token_secret).toBe('TELEGRAM_BOT_TOKEN');
    expect(vault.reveal('TELEGRAM_BOT_TOKEN')).toBe('123456:rotated-telegram-token');
    // Clearing the setting leaves the secret unused (cleanup offers it); {"secret"} picks one by name.
    await api('POST', '/secrets', { name: 'MY_NTFY', value: 'tk_my-ntfy-0123456789' });
    await api('PATCH', '/config', {
      notifications: { telegram: { bot_token_secret: null }, ntfy: { token_secret: { secret: 'MY_NTFY' } } },
    });
    expect((await api('POST', '/secrets/cleanup', { dry_run: true })).json().unused_secrets).toEqual([
      'NTFY_TOKEN',
      'TELEGRAM_BOT_TOKEN',
    ]);
    for (const value of [BOT, 'tk_ntfy-pasted-0123456789', '123456:rotated-telegram-token']) {
      expect(eventsText()).not.toContain(value);
      expect(logs).not.toContain(value);
    }
  });

  it('a gate hook HMAC secret takes a pasted value (VM-67)', async () => {
    const HMAC = 'gate-hmac-pasted-0123456789';
    const res = await api('PATCH', '/config', {
      gate_hooks: { deploy: { webhook: 'https://ci.example.test/hook', secret: { value: HMAC } } },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().data.gate_hooks).toEqual({
      deploy: { webhook: 'https://ci.example.test/hook', secret: 'GATE_DEPLOY_HMAC' },
    });
    expect(vault.reveal('GATE_DEPLOY_HMAC')).toBe(HMAC);
    expect((await secrets()).find((s) => s.name === 'GATE_DEPLOY_HMAC')?.used_by).toEqual([
      { kind: 'setting', id: 'gate_hooks.deploy.secret', label: 'gate hook deploy' },
    ]);
    expect(eventsText()).not.toContain(HMAC);
    expect(logs).not.toContain(HMAC);
  });

  it('repo credential and mirror credentials take pasted values; deleting the repo offers cleanup (VM-68)', async () => {
    const CRED = 'bob:repo-pasted-password-0123';
    const MIRROR = 'ghp_mirrorpastedtoken0123456789abcd';
    const project = await api('POST', '/projects', { name: 'Shop' });
    expect(project.statusCode, project.body).toBe(201);
    const repo = await api('POST', '/projects/shop/repos', {
      name: 'lib',
      remote: 'https://git.example.test/team/lib.git',
      credential: { value: CRED },
      mirrors: [{ name: 'github', url: 'https://github.example.test/team/lib.git', credential: { value: MIRROR } }],
    });
    expect(repo.statusCode, repo.body).toBe(201);
    expect(repo.json()).toMatchObject({
      credential: 'REPO_SHOP_LIB',
      mirrors: [{ name: 'github', credential: 'MIRROR_SHOP_LIB_GITHUB' }],
    });
    expect(vault.reveal('REPO_SHOP_LIB')).toBe(CRED);
    expect(vault.reveal('MIRROR_SHOP_LIB_GITHUB')).toBe(MIRROR);
    const list = await secrets();
    expect(list.find((s) => s.name === 'REPO_SHOP_LIB')?.used_by).toEqual([
      { kind: 'repo', id: 'shop/lib', label: 'repo shop/lib' },
    ]);
    expect(list.find((s) => s.name === 'MIRROR_SHOP_LIB_GITHUB')?.used_by).toEqual([
      { kind: 'repo_mirror', id: 'shop/lib/github', label: 'mirror github of shop/lib' },
    ]);
    // Rotation: a new value for the same repo replaces it; a pasted value on an ssh remote is refused up front.
    const version = repo.json().version as number;
    const rotated = await app.inject({
      method: 'PATCH',
      url: '/api/v1/projects/shop/repos/lib',
      headers: { authorization: `Bearer ${owner}`, 'if-match': `"${version}"` },
      payload: { credential: { value: 'bob:rotated-password-0123' } },
    });
    expect(rotated.statusCode, rotated.body).toBe(200);
    expect(rotated.json().credential).toBe('REPO_SHOP_LIB');
    expect(vault.reveal('REPO_SHOP_LIB')).toBe('bob:rotated-password-0123');
    const ssh = await api('POST', '/projects/shop/repos', {
      name: 'other',
      remote: 'ssh://git@git.example.test/team/other.git',
      credential: { value: 'never-stored-0123456789' },
    });
    expect(ssh.statusCode).toBe(400);
    expect(vault.list().some((s) => s.name.startsWith('REPO_SHOP_OTHER'))).toBe(false);
    // Deleting the repo reports both, and deletes them with delete_secret=true.
    const del = await app.inject({
      method: 'DELETE',
      url: '/api/v1/projects/shop/repos/lib?delete_secret=true',
      headers: { authorization: `Bearer ${owner}`, 'if-match': `"${rotated.json().version as number}"` },
    });
    expect(del.statusCode, del.body).toBe(200);
    expect(del.json()).toEqual({
      ok: true,
      unused_secrets: [],
      deleted_secrets: ['REPO_SHOP_LIB', 'MIRROR_SHOP_LIB_GITHUB'],
    });
    for (const value of [CRED, MIRROR, 'bob:rotated-password-0123']) {
      expect(eventsText()).not.toContain(value);
      expect(logs).not.toContain(value);
    }
  });

  it('rejects unknown fields next to a value and an empty value', async () => {
    const base = { name: 'g', kind: 'gitea', url: 'https://g.lan' };
    for (const token_secret of [{ value: '' }, { value: 'x1234', secret: 'A' }, { name: 'A' }, 42]) {
      const res = await api('POST', '/git/providers', { ...base, token_secret });
      expect(res.statusCode, JSON.stringify(token_secret)).toBe(400);
      expect(res.body).not.toContain('x1234');
    }
    expect((await secrets()).length).toBe(0);
  });
});
