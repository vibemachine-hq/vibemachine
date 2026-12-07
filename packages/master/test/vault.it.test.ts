/**
 * HashiCorp Vault as a secret backend against a real Vault in dev mode (task VM-852):
 *   node scripts/it-services.mjs run vault -- pnpm vitest run packages/master/test/vault.it.test.ts
 * (a throwaway `vibem-test-vault`, 256 MB; works inside runs). The root token sets up a KV v2 secret under the dev
 * server's `secret/` mount, a read-only policy and an AppRole; external refs resolve with token and AppRole auth, a
 * rotated value is picked up after the cache TTL, a stopped (refused) or sealed Vault gives a clear 503 and a health
 * item. Sealing is last: a dev server cannot be unsealed again by the test.
 */
import { randomBytes } from 'node:crypto';
import { ExtensionRegistry, integrationHealthKey } from '@vibem/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { MasterDatabase } from '../src/db/index.js';
import { EventBus } from '../src/events/index.js';
import type { HttpError } from '../src/errors.js';
import { VaultIntegrationAdapter } from '../src/integrations/secrets-vault.js';
import { IntegrationService } from '../src/integrations/service.js';
import { Redactor } from '../src/redact.js';
import { InlineSecrets, SecretVault } from '../src/secrets/index.js';
import { memoryDb } from './db.js';

const url = process.env.VIBEM_IT_VAULT_URL;
const root = process.env.VIBEM_IT_VAULT_TOKEN;

describe.skipIf(!url || !root)('HashiCorp Vault secret backend against Vault dev mode (VM-852)', () => {
  const suffix = randomBytes(4).toString('hex');
  const path = `vibem-it/${suffix}/hub`;
  const value1 = `it-token-${randomBytes(8).toString('hex')}`;
  const value2 = `it-rotated-${randomBytes(8).toString('hex')}`;
  let mdb: MasterDatabase;
  let vault: SecretVault;
  let service: IntegrationService;
  let clock = Date.now();
  let roleId = '';
  let secretId = '';

  const api = async (method: string, p: string, body?: object) => {
    const res = await fetch(`${url}/v1/${p}`, {
      method,
      headers: { 'x-vault-token': root!, 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`${method} ${p}: ${res.status} ${text}`);
    return text ? (JSON.parse(text) as { data?: Record<string, unknown> }) : {};
  };
  const failure = async (p: Promise<unknown>): Promise<HttpError> => {
    try {
      await p;
    } catch (err) {
      return err as HttpError;
    }
    throw new Error('expected a failure');
  };

  beforeAll(async () => {
    await api('POST', `secret/data/${path}`, { data: { token: value1 } });
    await api('PUT', `sys/policies/acl/vibem-it-${suffix}`, {
      policy: `path "secret/data/vibem-it/${suffix}/*" { capabilities = ["read"] }`,
    });
    const auths = (await api('GET', 'sys/auth')) as Record<string, unknown>;
    if (!('approle/' in auths) && !('approle/' in ((auths.data as Record<string, unknown>) ?? {}))) {
      await api('POST', 'sys/auth/approle', { type: 'approle' });
    }
    await api('POST', `auth/approle/role/vibem-it-${suffix}`, {
      token_policies: `vibem-it-${suffix}`,
      token_ttl: '10m',
    });
    roleId = String((await api('GET', `auth/approle/role/vibem-it-${suffix}/role-id`)).data?.role_id);
    secretId = String((await api('POST', `auth/approle/role/vibem-it-${suffix}/secret-id`)).data?.secret_id);

    mdb = memoryDb();
    const registry = new ExtensionRegistry().register('adapter', new VaultIntegrationAdapter({ now: () => clock }));
    const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
    const redactor = new Redactor();
    vault = new SecretVault({ repos: mdb.repos, key: randomBytes(32), redactor });
    service = new IntegrationService({
      repos: mdb.repos,
      registry,
      vault,
      inline: new InlineSecrets(vault, events),
      events,
      secretCacheSeconds: () => 30,
      registerSecret: (v) => redactor.addSecret(v),
      now: () => clock,
    });
    vault.attachExternal(service.externalSecrets);
  });
  afterAll(() => mdb?.close());

  it('token auth: Test passes and a ref resolves', async () => {
    const v = service.create(
      { name: 'vault-token', provider: 'vault', url: url!, auth: { method: 'token', secret: { value: root! } } },
      'owner',
    );
    const test = await service.test(v.id, 'owner');
    expect(test).toMatchObject({ ok: true, reachable: true, identity: 'token' });
    expect(test.version).toMatch(/^1\./);
    expect(await vault.resolve(`vault-token:secret/${path}#token`)).toBe(value1);
  });

  it('AppRole auth with a read-only policy: resolves its path, is refused elsewhere, 404 for a missing key', async () => {
    const v = service.create(
      {
        name: 'vault-approle',
        provider: 'vault',
        url: url!,
        auth: { method: 'approle', username: roleId, secret: { value: secretId } },
      },
      'owner',
    );
    expect(await service.test(v.id, 'owner')).toMatchObject({ ok: true });
    expect(await vault.resolve(`vault-approle:secret/${path}#token`)).toBe(value1);
    const refused = await failure(vault.resolve('vault-approle:secret/elsewhere/x#token'));
    expect(refused.statusCode).toBe(503);
    expect(refused.message).toMatch(/Vault refused secret secret\/elsewhere\/x \(403\).*permission denied/);
    const noKey = await failure(vault.resolve(`vault-approle:secret/${path}#nope`));
    expect(noKey.statusCode).toBe(404);
    expect(noKey.message).toContain(`has no key nope`);
  });

  it('a rotated value is picked up after the cache TTL', async () => {
    const ref = `vault-approle:secret/${path}#token`;
    await api('POST', `secret/data/${path}`, { data: { token: value2 } });
    expect(await vault.resolve(ref)).toBe(value1); // cached
    clock += 31_000;
    expect(await vault.resolve(ref)).toBe(value2);
    expect(vault.reveal(ref)).toBe(value2);
  });

  it('a Vault that refuses connections: a clear 503 and, after two failures, a health item', async () => {
    const dead = new URL(url!);
    dead.port = '8299'; // nothing listens there (fetch refuses port 1 itself as unsafe)
    const v = service.create(
      {
        name: 'vault-dead',
        provider: 'vault',
        url: dead.toString(),
        auth: { method: 'token', secret: { value: root! } },
      },
      'owner',
    );
    const ref = `vault-dead:secret/${path}#token`;
    const err = await failure(vault.resolve(ref));
    expect(err.statusCode).toBe(503);
    expect(err.message).toMatch(/cannot be read from vault-dead: Vault at .* is unreachable \(connection refused\)/);
    await failure(vault.resolve(ref));
    expect(service.get(v.id).health.state).toBe('failing');
    const items = mdb.repos.inbox.list({ status: 'open', type: 'health' });
    expect(items.map((i) => i.dedup_key)).toContain(integrationHealthKey(v.id));
  });

  it('a sealed Vault: a clear 503 naming it (last: the dev server stays sealed)', async () => {
    await api('PUT', 'sys/seal');
    clock += 31_000;
    const err = await failure(vault.resolve(`vault-approle:secret/${path}#token`));
    expect(err.statusCode).toBe(503);
    expect(err.message).toMatch(/Vault at .* is sealed or in standby \(503\)/);
    expect((await service.test('vault-token', 'owner')).error).toMatch(/is sealed/);
  });
});
