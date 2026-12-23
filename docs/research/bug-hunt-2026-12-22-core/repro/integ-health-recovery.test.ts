/**
 * VM-2222: two recoveries of integration health that never happen.
 * 1. An integration whose credential lacks a scope its role needs (VM-2187: `degraded` while it answers) fails two
 *    checks in an outage and answers again: its "Integration X is failing" item stays open for ever, because the item is
 *    resolved only at state `ok`. Expected: SPEC §17.44.3 the next success resolves the item.
 * 2. A failed notification send that the owner's passing Test cleared (VM-2188) still counts: after one failed check
 *    the channel stays degraded although every later check passes, and a second blip, however late, makes it `failing`.
 *    Expected: "a full Test clears a failed send" (service.ts healthAfter, API.md), so a passing check recovers it.
 */
import { ExtensionRegistry, integrationHealthKey } from '../../../../packages/shared/src/index.js';
import { FakeIntegrationAdapter } from '../../../../packages/shared/src/testing/index.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/index.js';
import { IntegrationService } from '../../../../packages/master/src/integrations/service.js';
import { Redactor } from '../../../../packages/master/src/redact.js';
import { InlineSecrets, SecretVault } from '../../../../packages/master/src/secrets/index.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let mdb: MasterDatabase;
let git: FakeIntegrationAdapter;
let notifier: FakeIntegrationAdapter;
let service: IntegrationService;
let clock: number;
/** Keys of the health items announced (`inbox.created`: what notifies). */
let announced: string[];

beforeEach(() => {
  mdb = memoryDb();
  clock = Date.parse('2026-12-22T10:00:00Z');
  git = new FakeIntegrationAdapter('fakehub', ['git']);
  notifier = new FakeIntegrationAdapter('fakenotify', ['notify']);
  const registry = new ExtensionRegistry().register('adapter', git).register('adapter', notifier);
  const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  announced = [];
  events.subscribe((e) => {
    if (e.type === 'inbox.created') announced.push(String((e.data as { dedup_key?: string }).dedup_key));
  });
  const vault = new SecretVault({ repos: mdb.repos, key: Buffer.alloc(32, 3), redactor: new Redactor() });
  service = new IntegrationService({
    repos: mdb.repos,
    registry,
    vault,
    inline: new InlineSecrets(vault, events),
    events,
    now: () => clock,
  });
});
afterEach(() => mdb.close());

const openKeys = () => mdb.repos.inbox.list({ status: 'open', type: 'health' }).map((i) => i.dedup_key);
const check = (id: string) => {
  clock += 15 * 60_000;
  return service.checkHealth(id);
};

describe('integration health recovers', () => {
  it('control: without a scope gap the failing item is resolved by the next good check', async () => {
    const hub = service.create({ name: 'hub', provider: 'fakehub', url: 'https://hub.example.com' }, 'owner');
    git.healthQueue = [{ ok: false, error: 'timeout' }, { ok: false, error: 'timeout' }, { ok: true }];
    await check(hub.id);
    await check(hub.id);
    expect(openKeys()).toEqual([integrationHealthKey(hub.id)]);
    await check(hub.id);
    expect(openKeys()).toEqual([]);
  });

  it('with a scope gap, the "is failing" item is resolved once the integration answers again', async () => {
    const hub = service.create({ name: 'hub', provider: 'fakehub', url: 'https://hub.example.com' }, 'owner');
    git.missing = { push: ['write:repository'] };
    await service.test(hub.id, 'owner');
    expect(service.get(hub.id).health.state).toBe('degraded');
    git.healthQueue = [
      { ok: false, error: 'timeout' },
      { ok: false, error: 'timeout' },
      { ok: true },
      { ok: true },
      { ok: true },
    ];
    await check(hub.id);
    await check(hub.id);
    expect(service.get(hub.id).health.state).toBe('failing');
    expect(openKeys()).toContain(integrationHealthKey(hub.id));
    // The outage is over: three good checks (45 min).
    for (let i = 0; i < 3; i++) await check(hub.id);
    expect(service.get(hub.id).health).toMatchObject({ state: 'degraded', failures: 0 });
    expect(openKeys()).not.toContain(integrationHealthKey(hub.id));
  });

  it.each([false, true])('an outage a day after the first one is announced again (scope gap: %s)', async (gap) => {
    const hub = service.create({ name: 'hub', provider: 'fakehub', url: 'https://hub.example.com' }, 'owner');
    if (gap) git.missing = { push: ['write:repository'] };
    await service.test(hub.id, 'owner');
    const down = { ok: false, error: 'timeout' };
    git.healthQueue = [down, down, { ok: true }, down, down];
    for (let i = 0; i < 3; i++) await check(hub.id);
    clock += 24 * 3_600_000;
    for (let i = 0; i < 2; i++) await check(hub.id);
    expect(service.get(hub.id).health.state).toBe('failing');
    expect(announced.filter((k) => k === integrationHealthKey(hub.id))).toHaveLength(2);
  });

  it('a failed send cleared by a passing Test does not keep a later blip alive', async () => {
    const ch = service.create({ name: 'phone', provider: 'fakenotify', url: 'https://notify.example.com' }, 'owner');
    service.noteDelivery('phone', { ok: false, error: 'answered 403 forbidden' });
    // The owner fixes the token and tests: healthy again.
    expect((await service.test(ch.id, 'owner')).ok).toBe(true);
    expect(service.get(ch.id).health.state).toBe('ok');
    // Days later one check fails, then every check passes again.
    clock += 3 * 86_400_000;
    notifier.healthQueue = [{ ok: false, error: 'timeout' }, { ok: true }, { ok: true }, { ok: true }];
    await check(ch.id);
    expect(service.get(ch.id).health.state).toBe('degraded');
    for (let i = 0; i < 3; i++) await check(ch.id);
    expect(service.get(ch.id).health).toMatchObject({ state: 'ok', failures: 0 });
  });

  it('two single failed checks days apart, with passing ones between, raise no "is failing" item', async () => {
    const ch = service.create({ name: 'phone', provider: 'fakenotify', url: 'https://notify.example.com' }, 'owner');
    service.noteDelivery('phone', { ok: false, error: 'answered 403 forbidden' });
    await service.test(ch.id, 'owner');
    const down = { ok: false, error: 'timeout' };
    notifier.healthQueue = [down, { ok: true }, { ok: true }, down];
    for (let i = 0; i < 3; i++) await check(ch.id);
    clock += 3 * 86_400_000;
    await check(ch.id);
    expect({ state: service.get(ch.id).health.state, items: openKeys() }).toEqual({ state: 'degraded', items: [] });
  });
});
