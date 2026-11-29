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
import { SecretVault } from '../src/secrets/index.js';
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
