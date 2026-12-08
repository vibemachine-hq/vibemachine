// Claude and Codex accounts as AI integrations (task VM-824): Test reports the account state, node logins and, for an
// API key, the provider's model list (a fake fetch here: tests never call providers); health mirrors the account state
// without the network; a failing account integration raises no second inbox item (the account has its re-login item).
import type { Account, IntegrationConfig } from '@vibem/shared';
import { ExtensionRegistry } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/index.js';
import {
  AccountIntegrationAdapter,
  creditsText,
  nextLimitReset,
  openrouterKey,
  type FetchLike,
} from './ai-accounts.js';
import { syncLegacyIntegrations } from './legacy.js';
import { IntegrationService } from './service.js';

const KEY = 'sk-ant-fake-key-0123456789';

function cfg(over: Partial<IntegrationConfig> & { secret?: string | null; kind?: string } = {}): IntegrationConfig {
  return {
    id: over.id ?? 'acc-1',
    name: 'acc',
    provider: 'claude',
    kinds: ['ai'],
    url: null,
    settings: over.kind ? { account_kind: over.kind } : {},
    auth: { method: over.secret ? 'token' : 'device_login', username: null, secret: over.secret ?? null, extra: {} },
  };
}

function account(over: Partial<Account> = {}): Account {
  return {
    id: 'acc-1',
    version: 1,
    provider: 'claude',
    name: 'max-a',
    kind: 'subscription',
    nodes: ['n1'],
    priority: 0,
    color: 0,
    state: 'ok',
    enabled: true,
    limited_until: null,
    usage_windows: {
      five_hour: { window_start: null, input: 0, output: 0, cache_read: 0 },
      weekly: { window_start: null, input: 0, output: 0, cache_read: 0 },
    } as Account['usage_windows'],
    provider_limits: null,
    allowed_projects: [],
    secret: null,
    state_reason: null,
    node_states: {},
    plan: 'max_5x',
    ...over,
  };
}

describe('claude/codex integration adapters (VM-824)', () => {
  const calls: { url: string; headers: Record<string, string> }[] = [];
  let status = 200;
  let body: unknown = {};
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url, headers: init.headers });
    if (status === 0) throw new Error('getaddrinfo ENOTFOUND');
    return { status, ok: status >= 200 && status < 300, json: async () => body };
  };
  beforeEach(() => {
    calls.length = 0;
    status = 200;
    body = {};
  });

  it('a subscription: account state and node logins, no provider call', async () => {
    const a = new AccountIntegrationAdapter('claude', { account: () => account(), fetch });
    const r = await a.test(cfg());
    expect(r).toMatchObject({ ok: true, reachable: true, identity: 'subscription · max_5x', error: null });
    expect(r.capabilities.map((c) => [c.name, c.ok])).toEqual([
      ['runs', true],
      ['device_login', true],
    ]);
    expect(calls).toEqual([]);
    const none = new AccountIntegrationAdapter('codex', { account: () => account({ provider: 'codex', nodes: [] }) });
    const out = await none.test(cfg());
    expect(out.ok).toBe(false);
    expect(out.error).toContain('not logged in on any node');
    const invalid = new AccountIntegrationAdapter('claude', {
      account: () => account({ state: 'invalid', state_reason: 'OAuth token expired' }),
    });
    expect((await invalid.test(cfg())).error).toContain('account invalid: OAuth token expired');
  });

  it('an API key: the model list with the key; 401 = refused, network errors = not reachable', async () => {
    const acc = () => account({ kind: 'api_key', secret: 'CLAUDE_KEY', nodes: [], plan: null });
    const refusals: [string, string][] = [];
    const claude = new AccountIntegrationAdapter('claude', {
      account: acc,
      fetch,
      refused: (id, reason) => refusals.push([id, reason]),
    });
    expect(await claude.test(cfg({ secret: KEY, kind: 'api_key' }))).toMatchObject({
      ok: true,
      identity: 'api key',
      capabilities: [
        { name: 'runs', ok: true },
        { name: 'models', ok: true },
      ],
    });
    expect(calls[0]).toEqual({
      url: 'https://api.anthropic.com/v1/models?limit=1',
      headers: { 'x-api-key': KEY, 'anthropic-version': '2023-06-01' },
    });
    status = 401;
    const refused = await claude.test(cfg({ secret: KEY, kind: 'api_key' }));
    expect(refused).toMatchObject({ ok: false, reachable: true });
    expect(refused.error).toContain('refused the API key (HTTP 401)');
    // VM-1351: the account hears of the refusal (it turns invalid); an outage is no refusal.
    expect(refusals).toEqual([['acc-1', 'the provider refused the API key (HTTP 401)']]);
    status = 0;
    expect(await claude.test(cfg({ secret: KEY, kind: 'api_key' }))).toMatchObject({ ok: false, reachable: false });
    expect(refusals).toHaveLength(1);
    status = 200;
    const codex = new AccountIntegrationAdapter('codex', { account: () => undefined, fetch });
    // A draft (no account yet) is checked by the key alone.
    expect(await codex.test(cfg({ id: '0', secret: KEY }))).toMatchObject({ ok: true, identity: 'api key' });
    expect(calls.at(-1)).toEqual({
      url: 'https://api.openai.com/v1/models',
      headers: { authorization: `Bearer ${KEY}` },
    });
    // A subscription draft has nothing the master can check.
    expect((await codex.test(cfg({ id: '0' }))).error).toContain('checked on a node');
  });

  it('gemini (VM-1155): the Gemini API model list with x-goog-api-key', async () => {
    const gemini = new AccountIntegrationAdapter('gemini', { account: () => undefined, fetch });
    expect(await gemini.test(cfg({ id: '0', secret: KEY }))).toMatchObject({ ok: true, identity: 'api key' });
    expect(calls.at(-1)).toEqual({
      url: 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1',
      headers: { 'x-goog-api-key': KEY },
    });
    status = 400; // the Gemini API answers a bad key with 400 API_KEY_INVALID
    expect((await gemini.test(cfg({ id: '0', secret: KEY }))).error).toContain('refused the API key (HTTP 400)');
  });

  it('openrouter (VM-1313): Test = GET /api/v1/key with the key; label and credits; used-up credits fail', async () => {
    const reported: unknown[] = [];
    const or = new AccountIntegrationAdapter('openrouter', {
      account: () => account({ provider: 'openrouter', kind: 'api_key', secret: 'OR_KEY', nodes: [], plan: null }),
      fetch,
      credits: (id, c) => reported.push([id, c]),
    });
    body = { data: { label: 'vibem-dev', limit: 10, limit_remaining: 4.2, usage: 5.8, limit_reset: null } };
    const ok = await or.test(cfg({ secret: KEY, kind: 'api_key' }));
    expect(ok).toMatchObject({ ok: true, identity: 'api key · vibem-dev' });
    expect(ok.capabilities.find((c) => c.name === 'limits')).toMatchObject({
      ok: true,
      detail: '$4.20 left of $10.00',
    });
    expect(calls.at(-1)).toEqual({
      url: 'https://openrouter.ai/api/v1/key',
      headers: { authorization: `Bearer ${KEY}` },
    });
    expect(reported).toEqual([['acc-1', { limit: 10, remaining: 4.2, usage: 5.8, resetsAt: null }]]);
    body = { data: { label: 'vibem-dev', limit: 10, limit_remaining: 0, usage: 10 } };
    const out = await or.test(cfg({ secret: KEY, kind: 'api_key' }));
    expect(out.ok).toBe(false);
    expect(out.error).toContain('credits used up: $0.00 left of $10.00');
    // No credit limit: fine, usage only.
    body = { data: { label: null, limit: null, limit_remaining: null, usage: 1.234 } };
    const free = await or.test(cfg({ secret: KEY, kind: 'api_key' }));
    expect(free).toMatchObject({ ok: true, identity: 'api key' });
    expect(free.capabilities.find((c) => c.name === 'limits')?.detail).toBe('no credit limit · $1.23 used');
    status = 401;
    expect((await or.test(cfg({ secret: KEY, kind: 'api_key' }))).error).toContain('refused the API key (HTTP 401)');
    // A draft (no account yet) reports no credits.
    status = 200;
    reported.length = 0;
    const draft = new AccountIntegrationAdapter('openrouter', {
      account: () => undefined,
      fetch,
      credits: (...a) => reported.push(a),
    });
    expect((await draft.test(cfg({ id: '0', secret: KEY }))).ok).toBe(true);
    expect(reported).toEqual([]);
  });

  it('openrouter key parsing: periodic limit resets, unparsable bodies', () => {
    const now = new Date('2026-12-08T10:30:00Z'); // a Tuesday
    expect(nextLimitReset('daily', now)).toBe('2026-12-09T00:00:00.000Z');
    expect(nextLimitReset('weekly', now)).toBe('2026-12-14T00:00:00.000Z');
    expect(nextLimitReset('weekly', new Date('2026-12-14T01:00:00Z'))).toBe('2026-12-21T00:00:00.000Z');
    expect(nextLimitReset('monthly', now)).toBe('2027-01-01T00:00:00.000Z');
    expect(nextLimitReset(null, now)).toBeNull();
    expect(openrouterKey({ data: { limit: 5, limit_remaining: 1, usage: 4, limit_reset: 'monthly' } }, now)).toEqual({
      label: null,
      credits: { limit: 5, remaining: 1, usage: 4, resetsAt: '2027-01-01T00:00:00.000Z' },
    });
    expect(openrouterKey({ error: 'x' }, now)).toBeNull();
    expect(creditsText({ limit: 5, remaining: null, usage: 4, resetsAt: '2027-01-01T00:00:00.000Z' })).toBe(
      '$1.00 left of $5.00 (next reset 2027-01-01)',
    );
  });

  it('health: the account state only, never the network', async () => {
    let state: Account['state'] = 'limited';
    const a = new AccountIntegrationAdapter('claude', {
      account: () => account({ kind: 'api_key', secret: 'K', state, state_reason: 'key revoked' }),
      fetch,
    });
    expect(await a.health(cfg({ secret: KEY, kind: 'api_key' }))).toEqual({ ok: true });
    state = 'invalid';
    expect(await a.health(cfg({ secret: KEY }))).toEqual({ ok: false, revoked: true, error: 'key revoked' });
    expect(calls).toEqual([]);
    const gone = new AccountIntegrationAdapter('claude', { account: () => undefined });
    expect(await gone.health(cfg())).toMatchObject({ ok: false });
  });
});

describe('account integrations in the service (VM-824)', () => {
  let mdb: MasterDatabase;
  let service: IntegrationService;
  beforeEach(() => {
    mdb = memoryDb();
    const registry = new ExtensionRegistry().register(
      'adapter',
      new AccountIntegrationAdapter('claude', { account: (id) => mdb.repos.accounts.get(id) }),
    );
    const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
    service = new IntegrationService({ repos: mdb.repos, registry, events });
  });
  afterEach(() => mdb.close());

  it('an invalid account fails its integration at once but raises no second inbox item', async () => {
    const acc = mdb.repos.accounts.create({ provider: 'claude', name: 'max-a', kind: 'subscription', nodes: ['n1'] });
    syncLegacyIntegrations(mdb);
    const row = service.get(acc.id);
    expect(row).toMatchObject({ provider: 'claude', adapter: true, source: 'migrated' });
    expect((await service.test(acc.id, 'owner')).ok).toBe(true);
    mdb.repos.accounts.update(acc.id, { state: 'invalid', state_reason: 'OAuth token expired' });
    expect(await service.checkHealth(acc.id)).toMatchObject({ state: 'failing', error: 'OAuth token expired' });
    expect(mdb.repos.inbox.list({ status: 'open', type: 'health' })).toEqual([]);
    mdb.repos.accounts.update(acc.id, { state: 'ok', state_reason: null });
    expect(await service.checkHealth(acc.id)).toMatchObject({ state: 'ok' });
  });

  it('a failed Test is a failed health check, a passing one recovers it (VM-1341)', async () => {
    // No node login: the Test fails the way a refused API key does, with the account state still ok.
    const acc = mdb.repos.accounts.create({ provider: 'claude', name: 'max-b', kind: 'subscription', nodes: [] });
    syncLegacyIntegrations(mdb);
    expect(service.get(acc.id).health.state).toBe('unknown');
    const failed = await service.test(acc.id, 'owner');
    expect(failed.ok).toBe(false);
    expect(service.get(acc.id).health).toMatchObject({ state: 'degraded', error: failed.error, failures: 1 });
    await service.test(acc.id, 'owner');
    expect(service.get(acc.id).health).toMatchObject({ state: 'failing', failures: 2 });
    // The account raises its own items: none for the integration that mirrors it.
    expect(mdb.repos.inbox.list({ status: 'open', type: 'health' })).toEqual([]);
    mdb.repos.accounts.update(acc.id, { nodes: ['n1'] });
    expect((await service.test(acc.id, 'owner')).ok).toBe(true);
    expect(service.get(acc.id).health).toMatchObject({ state: 'ok', error: null, failures: 0 });
  });
});
