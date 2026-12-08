// VM-1285 (found by the VM-1223 backend bug hunt): with integrations.secret_cache_seconds = 0 ("0 = read on every use",
// SPEC §17.44.4) an integration whose credential is an external ref could never be used: prepare()/test() read the ref
// (async), then config() reads it again through the sync peek(), which served a cached value only when
// `now - at < ttl` — never true for ttl 0. peek() now serves a value read within a short grace of the use, but only
// while the last read succeeded: a use whose own read failed never gets the value read before.
import { ExtensionRegistry } from '@vibem/shared';
import { FakeIntegrationAdapter } from '@vibem/shared/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from './db.js';
import { FakeVault } from './fake-vault.js';
import type { MasterDatabase } from '../src/db/index.js';
import { EventBus } from '../src/events/index.js';
import { Redactor } from '../src/redact.js';
import { InlineSecrets, SecretVault } from '../src/secrets/index.js';
import { VaultIntegrationAdapter } from '../src/integrations/secrets-vault.js';
import { IntegrationService } from '../src/integrations/service.js';

const ROOT = 'hvs.fake-root-token-1234';
const HUB_TOKEN = 'hub-token-from-vault-0001'; // secret-scan: allow (fake test value)
const REF = 'vault-main:secret/vibem/hub#token';

describe('external secrets with secret_cache_seconds = 0', () => {
  let mdb: MasterDatabase;
  let hub: FakeIntegrationAdapter;
  let service: IntegrationService;
  let vault: SecretVault;
  let fake: FakeVault;
  const clock = Date.parse('2026-12-07T10:00:00Z');

  beforeEach(() => {
    mdb = memoryDb();
    fake = new FakeVault();
    fake.tokens.set(ROOT, { name: 'root', policies: ['root'] });
    fake.put('secret/vibem/hub', { token: HUB_TOKEN });
    hub = new FakeIntegrationAdapter('fakehub', ['git']);
    const registry = new ExtensionRegistry()
      .register('adapter', hub)
      .register('adapter', new VaultIntegrationAdapter({ fetch: fake.fetch, now: () => clock }));
    const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
    const redactor = new Redactor();
    vault = new SecretVault({ repos: mdb.repos, key: Buffer.alloc(32, 7), redactor });
    service = new IntegrationService({
      repos: mdb.repos,
      registry,
      vault,
      inline: new InlineSecrets(vault, events),
      events,
      secretCacheSeconds: () => 0,
      registerSecret: (v) => redactor.addSecret(v),
      now: () => clock,
    });
    vault.attachExternal(service.externalSecrets);
    service.create(
      {
        name: 'vault-main',
        provider: 'vault',
        url: 'https://vault.example.com:8200',
        auth: { method: 'token', secret: { value: ROOT } },
      },
      'owner',
    );
  });
  afterEach(() => mdb.close());

  it('Test of an integration whose credential is an external ref succeeds (the value is read on use)', async () => {
    const h = service.create(
      { name: 'hub', provider: 'fakehub', url: 'https://hub.example.com', auth: { method: 'token', secret: REF } },
      'owner',
    );
    const result = await service.test(h.id, 'owner');
    expect(result.error ?? null).toBeNull();
    expect(result.ok).toBe(true);
    expect(hub.calls.at(-1)?.cfg.auth.secret).toBe(HUB_TOKEN);
  });

  it('prepare() then adapterConfig() (the ops / MCP proxy path) yields the credential', async () => {
    const h = service.create(
      { name: 'hub', provider: 'fakehub', url: 'https://hub.example.com', auth: { method: 'token', secret: REF } },
      'owner',
    );
    const row = service.rowOf(h.id);
    await service.prepare(row);
    expect(service.adapterConfig(row).auth.secret).toBe(HUB_TOKEN);
  });

  it('a failed read ends the grace: the next use never gets the value read before', async () => {
    const h = service.create(
      { name: 'hub', provider: 'fakehub', url: 'https://hub.example.com', auth: { method: 'token', secret: REF } },
      'owner',
    );
    const row = service.rowOf(h.id);
    await service.prepare(row);
    expect(service.adapterConfig(row).auth.secret).toBe(HUB_TOKEN);
    fake.down = true;
    await expect(service.prepare(row)).rejects.toMatchObject({ statusCode: 503 });
    expect(() => service.adapterConfig(row)).toThrow(/cannot be read from vault-main/);
    expect(() => vault.reveal(REF)).toThrow(/cannot be read from vault-main/);
    // Vault back (after the background reads those peeks started have failed): the next use reads it again.
    await new Promise((r) => setImmediate(r));
    fake.down = false;
    await service.prepare(row);
    expect(service.adapterConfig(row).auth.secret).toBe(HUB_TOKEN);
  });
});
