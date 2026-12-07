// HashiCorp Vault as a secret backend (SPEC §17.44.4, task VM-852): external refs `<integration>:<mount>/<path>#<key>`
// resolve through a `vault` integration with token or AppRole auth, are cached for `integrations.secret_cache_seconds`
// (a rotated value is picked up within it), fail with a clear 503 and a health item when Vault is down, and local
// secrets keep working. Against an in-memory Vault; the real dev-mode server is `test/vault.it.test.ts`.
import { ExtensionRegistry, integrationHealthKey, type Integration } from '@vibem/shared';
import { FakeIntegrationAdapter } from '@vibem/shared/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { FakeVault } from '../../test/fake-vault.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/index.js';
import type { HttpError } from '../errors.js';
import { Redactor } from '../redact.js';
import { InlineSecrets, SecretVault } from '../secrets/index.js';
import { VaultIntegrationAdapter } from './secrets-vault.js';
import { IntegrationService } from './service.js';

const ROOT = 'hvs.fake-root-token-1234';
const ROLE_ID = 'role-1234-abcd';
const SECRET_ID = 'secret-id-5678-efgh';
const HUB_TOKEN = 'hub-token-from-vault-0001'; // secret-scan: allow (fake test value)
const REF = 'vault-main:secret/vibem/hub#token';

describe('HashiCorp Vault secret backend (VM-852)', () => {
  let mdb: MasterDatabase;
  let fake: FakeVault;
  let hub: FakeIntegrationAdapter;
  let vault: SecretVault;
  let redactor: Redactor;
  let service: IntegrationService;
  let clock: number;
  let ttl: number;

  beforeEach(() => {
    mdb = memoryDb();
    clock = Date.parse('2026-12-07T10:00:00Z');
    ttl = 60;
    fake = new FakeVault();
    fake.tokens.set(ROOT, { name: 'root', policies: ['root'] });
    fake.roles.set(ROLE_ID, { secretIds: new Set([SECRET_ID]), ttl: 600 });
    fake.put('secret/vibem/hub', { token: HUB_TOKEN, other: 'x' });
    hub = new FakeIntegrationAdapter('fakehub', ['git']);
    const registry = new ExtensionRegistry()
      .register('adapter', hub)
      .register('adapter', new VaultIntegrationAdapter({ fetch: fake.fetch, now: () => clock }));
    const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
    redactor = new Redactor();
    vault = new SecretVault({ repos: mdb.repos, key: Buffer.alloc(32, 7), redactor });
    service = new IntegrationService({
      repos: mdb.repos,
      registry,
      vault,
      inline: new InlineSecrets(vault, events),
      events,
      secretCacheSeconds: () => ttl,
      registerSecret: (v) => redactor.addSecret(v),
      now: () => clock,
    });
    vault.attachExternal(service.externalSecrets);
  });
  afterEach(() => mdb.close());

  const addVault = (auth: 'token' | 'approle' = 'token', extra: { allowed_projects?: string[] } = {}): Integration =>
    service.create(
      {
        name: 'vault-main',
        provider: 'vault',
        url: 'https://vault.example.com:8200',
        auth:
          auth === 'token'
            ? { method: 'token', secret: { value: ROOT } }
            : { method: 'approle', username: ROLE_ID, secret: { value: SECRET_ID } },
        ...extra,
      },
      'owner',
    );
  const addHub = (secret: string = REF) =>
    service.create(
      { name: 'hub', provider: 'fakehub', url: 'https://hub.example.com', auth: { method: 'token', secret } },
      'owner',
    );
  const openItems = () => mdb.repos.inbox.list({ status: 'open', type: 'health' });
  const failure = async (p: Promise<unknown>): Promise<HttpError> => {
    try {
      await p;
    } catch (err) {
      return err as HttpError;
    }
    throw new Error('expected a failure');
  };

  it('token auth: an integration credential stored as a ref reaches the adapter from Vault; local secrets keep working', async () => {
    addVault('token');
    const h = addHub();
    expect(h.auth.secret).toBe(REF);
    const result = await service.test(h.id, 'owner');
    expect(result.ok).toBe(true);
    expect(hub.calls.at(-1)?.cfg.auth.secret).toBe(HUB_TOKEN);
    // The value is redacted wherever it would show; nothing stored carries it.
    expect(redactor.redactString(`token=${HUB_TOKEN}`)).not.toContain(HUB_TOKEN);
    expect(JSON.stringify(mdb.repos.events.list({ limit: 500 }))).not.toContain(HUB_TOKEN);
    expect(JSON.stringify(mdb.repos.integrations.list())).not.toContain(HUB_TOKEN);
    // Local secrets: unchanged.
    vault.put({ name: 'LOCAL_ONE', value: 'local-value-1' });
    expect(vault.reveal('LOCAL_ONE')).toBe('local-value-1');
    expect(await vault.resolve('LOCAL_ONE')).toBe('local-value-1');
    expect(await vault.resolve(REF)).toBe(HUB_TOKEN);
  });

  it('AppRole auth: logs in with role and secret id, reuses the token, logs in again after a revocation', async () => {
    addVault('approle');
    expect(await vault.resolve(REF)).toBe(HUB_TOKEN);
    expect(fake.calls.filter((c) => c.endsWith('/login'))).toHaveLength(1);
    // A second read after the TTL reuses the login token.
    clock += 61_000;
    expect(await vault.resolve(REF)).toBe(HUB_TOKEN);
    expect(fake.calls.filter((c) => c.endsWith('/login'))).toHaveLength(1);
    // The token is revoked: the read is refused once, the adapter logs in again and reads.
    fake.tokens.clear();
    clock += 61_000;
    expect(await vault.resolve(REF)).toBe(HUB_TOKEN);
    expect(fake.calls.filter((c) => c.endsWith('/login'))).toHaveLength(2);
    // A wrong secret id is a clear refusal, failing the integration at once.
    fake.roles.get(ROLE_ID)!.secretIds.clear();
    fake.tokens.clear();
    clock += 61_000;
    const err = await failure(vault.resolve(REF));
    expect(err.statusCode).toBe(503);
    expect(err.message).toMatch(/vault-main.*AppRole login \(400\).*invalid role or secret ID/);
    expect(err.message).not.toContain(SECRET_ID);
    expect(err.details).toMatchObject({ reason: 'secret_backend_denied', integration: 'vault-main' });
    expect(service.get('vault-main').health.state).toBe('failing');
  });

  it('the Test of a vault integration reports version, identity and policies; sealed and refused are clear', async () => {
    const v = addVault('approle');
    const ok = await service.test(v.id, 'owner');
    expect(ok).toMatchObject({ ok: true, reachable: true, version: '1.17.6', identity: 'approle' });
    expect(ok.capabilities.find((c) => c.name === 'secrets.read')).toMatchObject({ ok: true });
    fake.sealed = true;
    const sealed = await service.test(v.id, 'owner');
    expect(sealed).toMatchObject({ ok: false, reachable: true });
    expect(sealed.error).toContain('is sealed');
    fake.sealed = false;
    fake.down = true;
    const down = await service.test(v.id, 'owner');
    expect(down).toMatchObject({ ok: false, reachable: false });
    expect(down.error).toBe('Vault at https://vault.example.com:8200 is unreachable (connection refused)');
  });

  it('a rotated value is picked up within the cache TTL, and on every use with TTL 0', async () => {
    addVault('token');
    expect(await vault.resolve(REF)).toBe(HUB_TOKEN);
    fake.put('secret/vibem/hub', { token: 'rotated-token-0002' });
    clock += 30_000;
    expect(await vault.resolve(REF)).toBe(HUB_TOKEN); // cached, younger than the TTL
    clock += 30_000;
    expect(await vault.resolve(REF)).toBe('rotated-token-0002'); // the TTL is over: read again
    // The sync path (SecretVault.reveal) serves the cache; the refresh pass keeps it fresh within the TTL.
    expect(vault.reveal(REF)).toBe('rotated-token-0002');
    fake.put('secret/vibem/hub', { token: 'rotated-token-0003' });
    clock += 30_000;
    expect(await service.externalSecrets.refreshTick()).toBe(1);
    expect(vault.reveal(REF)).toBe('rotated-token-0003');
    ttl = 0;
    fake.put('secret/vibem/hub', { token: 'rotated-token-0004' });
    expect(await vault.resolve(REF)).toBe('rotated-token-0004');
  });

  it('Vault down: a clear 503, the integration degrades then fails with one health item; recovery resolves it', async () => {
    const v = addVault('token');
    const h = addHub();
    expect(await vault.resolve(REF)).toBe(HUB_TOKEN);
    fake.down = true;
    clock += 61_000;
    const err = await failure(vault.resolve(REF));
    expect(err.statusCode).toBe(503);
    expect(err.code).toBe('unavailable');
    expect(err.message).toBe(
      `secret ${REF} cannot be read from vault-main: Vault at https://vault.example.com:8200 is unreachable (connection refused)`,
    );
    expect(err.details).toMatchObject({ reason: 'secret_backend_unavailable', integration: 'vault-main' });
    expect(service.get(v.id).health.state).toBe('degraded');
    // The expired value is not served while Vault is down: the sync path answers the same error.
    expect(() => vault.reveal(REF)).toThrow(/unreachable \(connection refused\)/);
    // The integration using the ref: its Test names the cause.
    const test = await service.test(h.id, 'owner');
    expect(test.ok).toBe(false);
    expect(test.error).toContain('vault-main');
    expect(service.get(v.id).health.state).toBe('failing');
    const items = openItems();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      dedup_key: integrationHealthKey(v.id),
      title: 'Integration vault-main is failing',
    });
    expect(items[0]?.context).toContain('connection refused');
    // Back up: the next read succeeds and resolves the item.
    fake.down = false;
    expect(await vault.resolve(REF)).toBe(HUB_TOKEN);
    expect(service.get(v.id).health.state).toBe('ok');
    expect(openItems()).toHaveLength(0);
  });

  it('missing secrets and keys are 404s naming the ref; a refused path is a refusal', async () => {
    fake.roles.get(ROLE_ID)!.read = ['secret/vibem/hub', 'secret/vibem/none'];
    addVault('approle');
    const missing = await failure(vault.resolve('vault-main:secret/vibem/none#token'));
    expect(missing.statusCode).toBe(404);
    expect(missing.message).toBe(
      'secret vault-main:secret/vibem/none#token: Vault has no secret secret/vibem/none (404)',
    );
    const noKey = await failure(vault.resolve('vault-main:secret/vibem/hub#nokey'));
    expect(noKey.message).toContain('Vault secret secret/vibem/hub has no key nokey');
    fake.put('secret/vibem/other', { token: 'x' });
    const denied = await failure(vault.resolve('vault-main:secret/vibem/other#token'));
    expect(denied.statusCode).toBe(503);
    expect(denied.details).toMatchObject({ reason: 'secret_backend_denied' });
    expect(denied.message).toContain('permission denied');
  });

  it('the sync path: 503 "being read" first, the value once read; project scoping follows the integration', async () => {
    const project = mdb.repos.projects.create({ slug: 'alpha', name: 'Alpha' });
    const other = mdb.repos.projects.create({ slug: 'beta', name: 'Beta' });
    addVault('token', { allowed_projects: [project.id] });
    expect(() => vault.reveal(REF)).toThrow(/is being read from vault-main: retry in a moment/);
    await new Promise((r) => setTimeout(r, 0));
    await service.externalSecrets.refreshTick();
    expect(vault.reveal(REF, { projectId: project.id })).toBe(HUB_TOKEN);
    expect(() => vault.reveal(REF, { projectId: other.id })).toThrow(/not allowed for this project/);
    await expect(vault.resolve(REF, { projectId: other.id })).rejects.toMatchObject({ statusCode: 403 });
  });

  it('writes check external refs: a known secrets integration, never for a backend itself or legacy records', () => {
    expect(() => addHub()).toThrow(/no integration named vault-main/);
    addVault('token');
    expect(() => addHub('hub2:secret/x#y')).toThrow(/no integration named hub2/);
    addHub();
    expect(() => addHub2Ref('hub:secret/x#y')).toThrow(/hub is not a secrets integration/);
    expect(() =>
      service.create(
        { name: 'vault-2', provider: 'vault', url: 'https://v2.example.com', auth: { method: 'token', secret: REF } },
        'owner',
      ),
    ).toThrow(/takes its credential from the local vault/);
    // An external ref is not a vault secret: it is not listed as one in use.
    expect([...service.secretRefs()].map((r) => r.secret)).not.toContain(REF);
    expect([...service.externalRefs()]).toEqual([REF]);
    // A malformed ref is neither a secret name nor an external ref.
    expect(() =>
      service.create(
        {
          name: 'hub3',
          provider: 'fakehub',
          url: 'https://h3.example.com',
          auth: { method: 'token', secret: 'vault-main:secret#x' },
        },
        'owner',
      ),
    ).toThrow();
  });

  const addHub2Ref = (secret: string) =>
    service.create(
      { name: 'hub2', provider: 'fakehub', url: 'https://hub2.example.com', auth: { method: 'token', secret } },
      'owner',
    );
});
