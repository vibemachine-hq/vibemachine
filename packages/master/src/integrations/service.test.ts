// Integration health (SPEC §17.44.3, task VM-817): one failure = degraded, two in a row = failing with one health
// inbox item `integration:<id>`; a revoked credential fails at once; the next success resolves it. Checks run every
// `integrations.health_minutes` (0 = off) and only for enabled integrations with an adapter.
import { ExtensionRegistry, integrationHealthKey, integrationScopeKey, roleScopeGaps } from '@vibem/shared';
import { FakeIntegrationAdapter } from '@vibem/shared/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/index.js';
import { Redactor } from '../redact.js';
import { InlineSecrets, SecretVault } from '../secrets/index.js';
import { IntegrationService, nextHealth, scopeGapText } from './service.js';

const TOKEN = 'fake-health-token-value-2024';

describe('integration health (VM-817)', () => {
  let mdb: MasterDatabase;
  let adapter: FakeIntegrationAdapter;
  let notifier: FakeIntegrationAdapter;
  let service: IntegrationService;
  let vault: SecretVault;
  let clock: number;
  let minutes: number;

  beforeEach(() => {
    mdb = memoryDb();
    clock = Date.parse('2026-12-06T10:00:00Z');
    minutes = 15;
    adapter = new FakeIntegrationAdapter('fakehub', ['git']);
    notifier = new FakeIntegrationAdapter('fakenotify', ['notify']);
    const registry = new ExtensionRegistry().register('adapter', adapter).register('adapter', notifier);
    const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
    const redactor = new Redactor();
    vault = new SecretVault({ repos: mdb.repos, key: Buffer.alloc(32, 3), redactor });
    service = new IntegrationService({
      repos: mdb.repos,
      registry,
      vault,
      inline: new InlineSecrets(vault, events),
      events,
      healthMinutes: () => minutes,
      redact: (text, own, mask) => redactor.redactString(text, own, mask),
      now: () => clock,
    });
  });
  afterEach(() => mdb.close());

  const add = (name = 'hub') =>
    service.create(
      {
        name,
        provider: 'fakehub',
        url: 'https://hub.example.com',
        auth: { method: 'token', secret: { value: TOKEN } },
      },
      'owner',
    );
  const openItems = () => mdb.repos.inbox.list({ status: 'open', type: 'health' });
  const healthEvents = () => mdb.repos.events.list({ type: 'integration.health', limit: 50 }).map((e) => e.data.state);

  it('masks a vault value whole when it contains the credential of the integration (VM-2452)', async () => {
    const hub = add();
    const long = `Server=db;User=${TOKEN};Pw=fake-91`; // secret-scan: allow (fake)
    vault.put({ name: 'ORDERS_DB', value: long });
    adapter.healthQueue = [{ ok: false, error: `no login: ${long} with ${TOKEN}` }];
    await service.checkHealth(hub.id);
    expect(service.get(hub.id).health.error).toBe('no login: [REDACTED] with ***');
  });

  it('degraded after one failure, failing with one item after two, resolved by the next success', async () => {
    const hub = add();
    adapter.healthQueue = [
      { ok: false, error: `timeout talking to hub with ${TOKEN}` },
      { ok: false, error: 'timeout' },
      { ok: false, error: 'timeout' },
      { ok: true },
    ];
    expect(await service.checkHealth(hub.id)).toMatchObject({ state: 'degraded', failures: 1 });
    expect(service.get(hub.id).health.error).toBe('timeout talking to hub with ***');
    expect(openItems()).toHaveLength(0);

    expect(await service.checkHealth(hub.id)).toMatchObject({ state: 'failing', failures: 2 });
    const items = openItems();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ dedup_key: integrationHealthKey(hub.id), title: 'Integration hub is failing' });
    expect(items[0]?.context).toContain('vibem integration test hub');

    // Still failing: no second item.
    await service.checkHealth(hub.id);
    expect(openItems()).toHaveLength(1);

    expect(await service.checkHealth(hub.id)).toMatchObject({ state: 'ok', failures: 0 });
    expect(openItems()).toHaveLength(0);
    expect(mdb.repos.inbox.list({ type: 'health' })[0]).toMatchObject({ status: 'resolved' });
    expect(healthEvents()).toEqual(expect.arrayContaining(['degraded', 'failing', 'ok']));
    // The adapter got the credential; nothing stored shows it.
    expect(adapter.calls[0]?.cfg.auth.secret).toBe(TOKEN);
    expect(JSON.stringify(mdb.repos.events.list({ limit: 500 }))).not.toContain(TOKEN);
    expect(JSON.stringify(mdb.repos.inbox.list({}))).not.toContain(TOKEN);
  });

  it('a revoked credential fails at once; a passing Test after rotation resolves it', async () => {
    const hub = add();
    adapter.healthQueue = [{ ok: false, error: '401 token revoked', revoked: true }];
    expect(await service.checkHealth(hub.id)).toMatchObject({ state: 'failing', failures: 1 });
    expect(openItems()).toHaveLength(1);
    const result = await service.test(hub.id, 'owner');
    expect(result.ok).toBe(true);
    expect(service.get(hub.id).health.state).toBe('ok');
    expect(openItems()).toHaveLength(0);
  });

  it('the periodic pass checks due, enabled integrations with an adapter; 0 minutes = off', async () => {
    const a = add('a');
    const b = add('b');
    service.patch(b.id, { enabled: false }, undefined, 'owner');
    service.create({ name: 'no-adapter', provider: 'ntfy', url: 'https://ntfy.sh' }, 'owner');
    expect(await service.healthTick()).toBe(1); // only `a`
    expect(service.get(a.id).health.state).toBe('ok');
    expect(service.get(b.id).health.state).toBe('unknown');
    clock += 5 * 60_000;
    expect(await service.healthTick()).toBe(0); // not due yet
    clock += 10 * 60_000;
    expect(await service.healthTick()).toBe(1);
    minutes = 0;
    clock += 60 * 60_000;
    expect(await service.healthTick()).toBe(0);
  });

  it('a provider without a test is not tested: no failure, however often it is tested (VM-2703)', async () => {
    const host = service.create({ name: 'box', provider: 'ssh', url: 'https://box.example.com' }, 'owner');
    for (let i = 0; i < 3; i++) {
      expect(await service.test(host.id, 'owner')).toMatchObject({
        ok: false,
        not_tested: true,
        error: 'not tested: VibeMachine has no connection test for provider ssh yet',
      });
    }
    expect(service.get(host.id).health).toMatchObject({ state: 'unknown', failures: 0, error: null });
    expect(openItems()).toHaveLength(0);
    expect(healthEvents()).toEqual([]);
  });

  it('the periodic pass clears a failure recorded for a provider without a test (VM-2703)', async () => {
    const hub = add();
    adapter.healthQueue = [{ ok: false, revoked: true, error: 'no adapter for provider ssh on this master yet' }];
    await service.checkHealth(hub.id);
    expect(openItems()).toHaveLength(1);
    mdb.repos.integrations.update(hub.id, { provider: 'ssh' });
    expect(await service.healthTick()).toBe(0);
    expect(service.get(hub.id).health).toMatchObject({ state: 'unknown', failures: 0, error: null });
    expect(openItems()).toHaveLength(0);
  });

  it('a failing target that becomes unreachable from the master is unknown, its item resolved (VM-2703)', async () => {
    const hub = add();
    adapter.healthQueue = [
      { ok: false, revoked: true, error: 'token refused' },
      { ok: false, unchecked: true, error: 'only a node can reach it' },
    ];
    expect(await service.checkHealth(hub.id)).toMatchObject({ state: 'failing' });
    expect(await service.checkHealth(hub.id)).toMatchObject({ state: 'unknown', failures: 0 });
    expect(openItems()).toHaveLength(0);
  });

  it('disabling or removing a failing integration resolves its item', async () => {
    const hub = add();
    adapter.healthQueue = [{ ok: false, revoked: true, error: 'revoked' }];
    await service.checkHealth(hub.id);
    expect(openItems()).toHaveLength(1);
    service.patch(hub.id, { enabled: false }, undefined, 'owner');
    expect(openItems()).toHaveLength(0);
    service.patch(hub.id, { enabled: true }, undefined, 'owner');
    adapter.healthQueue = [{ ok: false, revoked: true, error: 'revoked' }];
    await service.checkHealth(hub.id);
    expect(openItems()).toHaveLength(1);
    service.delete(hub.id, 'owner');
    expect(openItems()).toHaveLength(0);
  });

  // VM-2188: a notification that fails to send counts as a failed check of its channel; a later send resolves it.
  it('failed sends degrade, then fail the channel with an item; a passing check keeps it, a later send resolves it', async () => {
    const ch = service.create(
      {
        name: 'phone',
        provider: 'fakenotify',
        url: 'https://notify.example.com',
        auth: { method: 'token', secret: { value: TOKEN } },
      },
      'owner',
    );
    expect(service.noteDelivery('phone', { ok: false, error: `answered 403 forbidden for ${TOKEN}` })).toMatchObject({
      state: 'degraded',
      failures: 1,
      delivery: { at: '2026-12-06T10:00:00.000Z', ok: false, error: 'answered 403 forbidden for ***' },
    });
    expect(openItems()).toHaveLength(0);
    // The service answers its check, but the send still failed: no recovery from a check.
    clock += 60_000;
    expect(await service.checkHealth(ch.id)).toMatchObject({
      state: 'degraded',
      checked_at: '2026-12-06T10:01:00.000Z',
    });
    expect(service.noteDelivery('phone', { ok: false, error: 'answered 403 forbidden' })).toMatchObject({
      state: 'failing',
      failures: 2,
    });
    const items = openItems();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ dedup_key: integrationHealthKey(ch.id), title: 'Integration phone is failing' });
    expect(items[0]?.context).toContain('do not arrive');
    // More failed sends: still one item.
    service.noteDelivery('phone', { ok: false, error: 'answered 403 forbidden' });
    expect(openItems()).toHaveLength(1);
    expect(await service.checkHealth(ch.id)).toMatchObject({ state: 'failing' });

    clock += 60_000;
    expect(service.noteDelivery('phone', { ok: true })).toMatchObject({
      state: 'ok',
      failures: 0,
      delivery: { at: '2026-12-06T10:02:00.000Z', ok: true, error: null },
    });
    expect(openItems()).toHaveLength(0);
    // A check keeps the last delivery; the API shows it.
    clock += 60_000;
    await service.checkHealth(ch.id);
    expect(service.get('phone').health.delivery).toMatchObject({ ok: true, at: '2026-12-06T10:02:00.000Z' });
    expect(JSON.stringify(mdb.repos.inbox.list({}))).not.toContain(TOKEN);
  });

  it('a built-in channel name finds its row; an unknown, disabled or non-notify target is ignored (VM-2188)', async () => {
    const hub = add('hub');
    expect(service.noteDelivery('hub', { ok: false, error: 'x' })).toBeNull();
    expect(service.get(hub.id).health.delivery).toBeUndefined();
    expect(service.noteDelivery('ntfy', { ok: false, error: 'x' })).toBeNull(); // no ntfy row
    expect(service.noteDelivery('nobody', { ok: true })).toBeNull();
    const ntfy = service.create(
      { name: 'ntfy', provider: 'ntfy', url: 'https://ntfy.example.com', settings: { topic: 't' } },
      'owner',
    );
    expect(service.noteDelivery('ntfy', { ok: false, error: 'ntfy answered 403 forbidden' })).toMatchObject({
      state: 'degraded',
    });
    expect(service.get(ntfy.id).health.delivery).toMatchObject({ ok: false, error: 'ntfy answered 403 forbidden' });
    service.patch(ntfy.id, { enabled: false }, undefined, 'owner');
    expect(service.noteDelivery('ntfy', { ok: true })).toBeNull();
  });

  it('a full Test clears a failed send; a check or a Test with missing scopes does not (VM-2188)', async () => {
    const ch = service.create({ name: 'phone', provider: 'fakenotify', url: 'https://notify.example.com' }, 'owner');
    service.noteDelivery('phone', { ok: false, error: '403' });
    service.noteDelivery('phone', { ok: false, error: '403' });
    expect(openItems()).toHaveLength(1);
    notifier.missing = { send: ['publish'] };
    await service.test(ch.id, 'owner');
    expect(service.get(ch.id).health.state).toBe('failing');
    notifier.missing = {};
    expect((await service.test(ch.id, 'owner')).ok).toBe(true);
    expect(service.get(ch.id).health).toMatchObject({ state: 'ok', delivery: { ok: false } });
    expect(openItems()).toHaveLength(0);
  });

  it('a scope a role needs makes health degraded with one inbox item; other scopes stay informational (VM-2187)', async () => {
    const hub = add('hub');
    // pull_requests is not what the git role needs: ok, no item.
    adapter.missing = { pull_requests: ['pull_requests: write'] };
    await service.test(hub.id, 'owner');
    expect(service.get(hub.id).health.state).toBe('ok');
    expect(openItems()).toHaveLength(0);
    // A token that cannot push: degraded, one item naming the scope and where to grant it; a periodic check keeps it.
    adapter.missing = { push: ['write:repository'], pull_requests: ['pull_requests: write'] };
    expect((await service.test(hub.id, 'owner')).ok).toBe(true);
    expect(service.get(hub.id).health).toMatchObject({
      state: 'degraded',
      error: 'missing scope write:repository (push, git)',
      failures: 0,
    });
    await service.checkHealth(hub.id);
    await service.test(hub.id, 'owner');
    const items = openItems();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ dedup_key: integrationScopeKey(hub.id) });
    expect(items[0]!.title).toBe('Integration hub lacks a scope: write:repository');
    expect(items[0]!.context).toContain('- push (git): missing write:repository');
    expect(items[0]!.context).toContain('vibem integration set hub --token -');
    expect(items[0]!.context).not.toContain('pull_requests');
    expect(service.get(hub.id).health.state).toBe('degraded');
    // The scope granted: ok again, the item resolved.
    adapter.missing = {};
    await service.test(hub.id, 'owner');
    expect(service.get(hub.id).health.state).toBe('ok');
    expect(openItems()).toHaveLength(0);
  });

  it('a notify channel whose token may not publish is degraded (VM-2187); a failing send without a scope is not a gap', () => {
    expect(
      roleScopeGaps(['notify'], [{ name: 'send', ok: false, missing_scopes: ['write:alerts'], detail: null }]),
    ).toEqual([{ capability: 'send', kind: 'notify', missing_scopes: ['write:alerts'], detail: null }]);
    // Web push without a device yet, a registry without a login: no scope named, no gap.
    expect(roleScopeGaps(['notify'], [{ name: 'send', ok: false, missing_scopes: [], detail: 'no devices' }])).toEqual(
      [],
    );
    expect(
      roleScopeGaps(['tracker'], [{ name: 'issues.write', ok: false, missing_scopes: ['write:issue'], detail: null }]),
    ).toEqual([]);
    // A tracker needs to read issues; a git host's issues are optional (VM-2700).
    const read = { name: 'issues.read', ok: false, missing_scopes: ['BROWSE_PROJECTS'], detail: null };
    expect(roleScopeGaps(['tracker'], [read])).toMatchObject([{ capability: 'issues.read', kind: 'tracker' }]);
    expect(roleScopeGaps(['git', 'tracker'], [read])).toEqual([]);
    expect(
      scopeGapText([
        { capability: 'push', kind: 'git', missing_scopes: ['write:repository'], detail: null },
        { capability: 'merge', kind: 'git', missing_scopes: ['write:repository'], detail: null },
      ]),
    ).toBe('missing scope write:repository (push, git; merge, git)');
    // A registry nodes cannot pull from (VM-2191): the words of the test, not "missing scope pull token".
    const pull = {
      capability: 'registry.pull',
      kind: 'registry' as const,
      missing_scopes: ['pull token'],
      detail: 'nodes will not be able to pull: add a pull token',
    };
    expect(scopeGapText([pull])).toBe('nodes will not be able to pull: add a pull token');
    expect(
      scopeGapText([pull, { capability: 'registry.push', kind: 'registry', missing_scopes: ['push'], detail: null }]),
    ).toBe('nodes will not be able to pull: add a pull token; missing scope push (registry.push, registry)');
  });

  it('forStep gives pipeline targets provider, url, token name, settings and enabled, honouring allowed_projects (VM-850)', () => {
    const shop = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
    const other = mdb.repos.projects.create({ slug: 'other', name: 'Other' });
    const open = add('hub');
    const secret = service.rowOf(open.id).auth.secret;
    expect(secret).toMatch(/^INTEGRATION_/);
    expect(service.forStep('hub', shop.id)).toEqual({
      provider: 'fakehub',
      url: 'https://hub.example.com',
      secret,
      extra: {},
      settings: expect.any(Object),
      enabled: true,
    });
    expect(service.forStep(open.id, null)).toMatchObject({ provider: 'fakehub' });
    service.patch('hub', { allowed_projects: ['shop'] }, undefined, 'owner');
    expect(service.forStep('hub', shop.id)).toMatchObject({ provider: 'fakehub' });
    expect(service.forStep('hub', other.id)).toBeUndefined();
    expect(service.forStep('hub', null)).toBeUndefined();
    expect(service.forStep('nope', shop.id)).toBeUndefined();
  });

  it('a git integration without a git_providers row hosts repos: renamed with it, kept while used (VM-3117)', async () => {
    const hub = add();
    const project = mdb.repos.projects.create({ slug: 'shop', name: 'Shop', key_prefix: 'SH' });
    const other = mdb.repos.projects.create({ slug: 'blog', name: 'Blog', key_prefix: 'BL' });
    expect(await service.gitHost('hub', project.id)).toBe('hub');
    const repo = mdb.repos.repos.create({ project_id: project.id, name: 'port', host: 'hub' });
    service.patch('hub', { name: 'forge' }, undefined, 'owner');
    expect(mdb.repos.repos.get(repo.id)?.host).toBe('forge');
    const inUse = { statusCode: 409, details: { reason: 'in_use', repos: ['shop/port'] } };
    const refusal = (fn: () => unknown) => {
      try {
        fn();
      } catch (err) {
        return err;
      }
      return null;
    };
    expect(refusal(() => service.patch('forge', { allowed_projects: ['blog'] }, undefined, 'owner'))).toMatchObject(
      inUse,
    );
    expect(refusal(() => service.delete('forge', 'owner'))).toMatchObject(inUse);
    service.patch('forge', { allowed_projects: ['shop'] }, undefined, 'owner');
    await expect(service.gitHost(hub.id, other.id)).rejects.toMatchObject({ statusCode: 404 });
    service.patch('forge', { enabled: false }, undefined, 'owner');
    await expect(service.gitHost('forge', project.id)).rejects.toMatchObject({ statusCode: 400 });
    expect(service.integrationGit('forge')).toBeUndefined();
  });

  it('nextHealth keeps `since` while the state holds', () => {
    const start = { state: 'unknown' as const, error: null, checked_at: null, since: null, failures: 0 };
    const ok = nextHealth(start, { ok: true }, 't1');
    expect(nextHealth(ok, { ok: true }, 't2')).toMatchObject({ state: 'ok', since: 't1' });
    const degraded = nextHealth(ok, { ok: false }, 't3');
    expect(degraded).toMatchObject({ state: 'degraded', since: 't3', error: 'check failed' });
    expect(nextHealth(degraded, { ok: false }, 't4')).toMatchObject({ state: 'failing', since: 't4', failures: 2 });
  });

  it('secret renames follow into integrations; used_by lists them', () => {
    const hub = add();
    const name = service.get(hub.id).auth.secret!;
    expect([...service.secretRefs()]).toEqual([
      { secret: name, kind: 'integration', id: hub.id, label: 'integration hub' },
    ]);
    service.renameSecret(name, 'HUB_TOKEN');
    expect(service.get(hub.id).auth.secret).toBe('HUB_TOKEN');
  });
});
