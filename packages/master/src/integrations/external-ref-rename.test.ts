// External secret refs (`<integration>:<mount>/<path>#<key>`) after their secrets integration was renamed (VM-2322): the
// former name keeps resolving (SPEC §17.44.1). That stored refs are rewritten too: test/integration-rename-refs.test.ts.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/index.js';
import { VaultIntegrationAdapter } from './secrets-vault.js';
import { IntegrationService } from './service.js';
import { Redactor } from '../redact.js';
import { InlineSecrets, SecretVault } from '../secrets/index.js';
import { memoryDb } from '../../test/db.js';
import { FakeVault } from '../../test/fake-vault.js';
import { ExtensionRegistry } from '@vibem/shared';
import { FakeIntegrationAdapter } from '@vibem/shared/testing';

const ROOT = 'hvs.fake-root-token-1234'; // secret-scan: allow (fake)
const HUB_TOKEN = 'hub-token-from-vault-0001'; // secret-scan: allow (fake)
const REF = 'vault-main:secret/app/hub#token';

let db: MasterDatabase;
let fake: FakeVault;
let hub: FakeIntegrationAdapter;
let vault: SecretVault;
let service: IntegrationService;

beforeEach(() => {
  db = memoryDb();
  fake = new FakeVault();
  fake.tokens.set(ROOT, { name: 'root', policies: ['root'] });
  fake.put('secret/app/hub', { token: HUB_TOKEN });
  hub = new FakeIntegrationAdapter('fakehub', ['git']);
  const registry = new ExtensionRegistry()
    .register('adapter', hub)
    .register('adapter', new VaultIntegrationAdapter({ fetch: fake.fetch }));
  const events = new EventBus({ repos: db.repos, transaction: db.transaction });
  vault = new SecretVault({ repos: db.repos, key: Buffer.alloc(32, 7), redactor: new Redactor() });
  service = new IntegrationService({
    repos: db.repos,
    registry,
    vault,
    inline: new InlineSecrets(vault, events),
    events,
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
  service.create(
    { name: 'hub', provider: 'fakehub', url: 'https://hub.example.com', auth: { method: 'token', secret: REF } },
    'owner',
  );
});
afterEach(() => db.close());

const rename = () => service.patch('vault-main', { name: 'vault-corp' }, undefined, 'owner');

describe('renaming a secrets integration', () => {
  it('control: refs resolve before the rename, and the old name still finds the integration after it', async () => {
    expect(await vault.resolve(REF)).toBe(HUB_TOKEN);
    expect((await service.test('hub', 'owner')).ok).toBe(true);
    rename();
    expect(service.get('vault-main').name).toBe('vault-corp');
    expect(await vault.resolve(REF.replace('vault-main', 'vault-corp'))).toBe(HUB_TOKEN);
  });

  it('an integration whose credential is a ref through it keeps working', async () => {
    rename();
    const r = await service.test('hub', 'owner');
    expect({ ok: r.ok, error: r.error }).toEqual({ ok: true, error: null });
    expect(hub.calls.at(-1)?.cfg.auth.secret).toBe(HUB_TOKEN);
  });

  it('a write that keeps a stored ref (a pipeline saved again, an MCP server edited) is still accepted', () => {
    rename();
    expect(vault.refProblem(REF)).toBeNull();
  });

  it('a ref stored under the old name (pipeline, MCP server, node env) still resolves', async () => {
    rename();
    const value = await vault.resolve(REF).catch((err: Error) => err.message);
    expect(value).toBe(HUB_TOKEN);
  });

  it('a changed credential drops the values read under the former name too', async () => {
    rename();
    expect(await vault.resolve(REF)).toBe(HUB_TOKEN);
    const rotated = 'hub-token-from-vault-0002'; // secret-scan: allow (fake)
    fake.put('secret/app/hub', { token: rotated });
    expect(await vault.resolve(REF)).toBe(HUB_TOKEN); // cached
    service.patch('vault-corp', { url: 'https://vault2.example.com:8200' }, undefined, 'owner');
    expect(await vault.resolve(REF)).toBe(rotated);
  });

  it('an integration that takes the old name answers for it, without the values read before', async () => {
    rename();
    expect(await vault.resolve(REF)).toBe(HUB_TOKEN);
    const other = 'hub-token-of-the-new-vault'; // secret-scan: allow (fake)
    fake.put('secret/app/hub', { token: other });
    service.create(
      {
        name: 'vault-main',
        provider: 'vault',
        url: 'https://vault3.example.com:8200',
        auth: { method: 'token', secret: { value: ROOT } },
      },
      'owner',
    );
    expect(await vault.resolve(REF)).toBe(other);
  });
});
