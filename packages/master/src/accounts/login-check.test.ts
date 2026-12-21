// Login checks (VM-2208): an expired or revoked subscription login shows before a run — the vault setup token through
// the OAuth usage endpoint, node logins through `account.auth_check`, API keys through the model list. Fakes only.
import { randomBytes } from 'node:crypto';
import type { AccountAuthCheckResult } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/bus.js';
import type { FetchLike } from '../integrations/ai-accounts.js';
import { SecretVault } from '../secrets/vault.js';
import { AccountLoginChecks, checkSetupToken, LOGIN_CHECK_INTERVAL_MS, SETUP_TOKEN_CHECK_URL } from './login-check.js';
import { AccountService } from './service.js';

const NOW = Date.parse('2026-12-21T12:00:00Z');
const NODE = '01NODE000000000000000000N1';

let mdb: MasterDatabase;
let svc: AccountService;
let vault: SecretVault;
let now: number;

beforeEach(() => {
  now = NOW;
  mdb = memoryDb();
  vault = new SecretVault({ repos: mdb.repos, key: randomBytes(32) });
  const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  svc = new AccountService({ db: mdb, repos: mdb.repos, vault, events, now: () => now });
});
afterEach(() => mdb.close());

function fakeFetch(status: number, body: unknown = {}) {
  const calls: { url: string; headers: Record<string, string> }[] = [];
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url, headers: init.headers });
    return { status, ok: status >= 200 && status < 300, json: async () => body };
  };
  return { fetch, calls };
}

function fakeNodes(answer: AccountAuthCheckResult | Error, connected = true) {
  const calls: { nodeId: string; account: string }[] = [];
  return {
    calls,
    nodes: {
      canCheckAccountAuth: () => connected,
      accountAuthCheck: async (nodeId: string, account: { name: string }) => {
        calls.push({ nodeId, account: account.name });
        if (answer instanceof Error) throw answer;
        return answer;
      },
      name: () => 'pi',
    },
  };
}

const openItems = (accountId: string) =>
  mdb.repos.inbox.list({ status: 'open' }).filter((i) => i.account_id === accountId);

function setupToken(name = 'claude-max') {
  vault.put({ name: 'TOKEN_SUB', value: 'sk-ant-oat01-fake' }); // secret-scan: allow (fake)
  return svc.create({ provider: 'claude', name, kind: 'subscription', secret: 'TOKEN_SUB' }, 'owner');
}

function nodeLogin(provider: 'claude' | 'codex' = 'codex') {
  const acc = svc.create({ provider, name: `${provider}-node`, kind: 'subscription' }, 'owner');
  return mdb.repos.accounts.update(acc.id, { nodes: [NODE] })!;
}

describe('checkSetupToken', () => {
  it('sends the token as an OAuth bearer to the usage endpoint; 200 and a scope 403 prove it, a 401 refuses it', async () => {
    const f = fakeFetch(200);
    expect(await checkSetupToken('tok', { fetch: f.fetch })).toEqual({ status: 'ok' });
    expect(f.calls[0]).toMatchObject({
      url: SETUP_TOKEN_CHECK_URL,
      headers: { authorization: 'Bearer tok', 'anthropic-beta': 'oauth-2025-04-20' },
    });
    const scope = { error: { type: 'permission_error', message: 'OAuth token does not meet scope requirement' } };
    expect(await checkSetupToken('tok', { fetch: fakeFetch(403, scope).fetch })).toEqual({ status: 'ok' });
    const expired = { error: { type: 'authentication_error', message: 'OAuth token has expired.' } };
    expect(await checkSetupToken('tok', { fetch: fakeFetch(401, expired).fetch })).toEqual({
      status: 'refused',
      reason: 'the provider refused the setup token (HTTP 401: OAuth token has expired.)',
    });
  });

  it('anything ambiguous is unchecked: a 401 of another kind, 5xx, network errors', async () => {
    expect((await checkSetupToken('t', { fetch: fakeFetch(401, { error: { type: 'x' } }).fetch })).status).toBe(
      'unchecked',
    );
    expect((await checkSetupToken('t', { fetch: fakeFetch(503).fetch })).status).toBe('unchecked');
    const down: FetchLike = () => Promise.reject(new Error('ECONNRESET'));
    expect(await checkSetupToken('t', { fetch: down })).toMatchObject({
      status: 'unchecked',
      reason: expect.stringContaining('ECONNRESET'),
    });
  });
});

describe('AccountLoginChecks (VM-2208)', () => {
  it('a revoked setup token turns the account invalid with a re-login item before any run', async () => {
    const acc = setupToken();
    const expired = { error: { type: 'authentication_error', message: 'OAuth token has been revoked.' } };
    const checks = new AccountLoginChecks({
      accounts: svc,
      nodes: fakeNodes({ status: 'ok' }).nodes,
      fetch: fakeFetch(401, expired).fetch,
    });
    expect(await checks.pass()).toBe(1);
    const after = svc.load(acc.id);
    expect(after.state).toBe('invalid');
    expect(after.state_reason).toContain('revoked');
    const items = openItems(acc.id);
    expect(items.map((i) => i.title)).toEqual(['Re-login account claude-max']);
    expect(items[0]!.context).toContain('A login check (before any run)');
    // An invalid account is not checked again: only a re-login brings it back.
    const f = fakeFetch(200);
    await new AccountLoginChecks({ accounts: svc, nodes: fakeNodes({ status: 'ok' }).nodes, fetch: f.fetch }).pass();
    expect(f.calls).toHaveLength(0);
  });

  it('an accepted setup token is proven (checked_at) and skipped by the next pass within half an interval', async () => {
    const acc = setupToken();
    const f = fakeFetch(200);
    const checks = new AccountLoginChecks({
      accounts: svc,
      nodes: fakeNodes({ status: 'ok' }).nodes,
      fetch: f.fetch,
      now: () => now,
    });
    await checks.pass();
    expect(svc.load(acc.id).checked_at).toBe(new Date(NOW).toISOString());
    now += LOGIN_CHECK_INTERVAL_MS / 4;
    await checks.pass();
    expect(f.calls).toHaveLength(1);
    now += LOGIN_CHECK_INTERVAL_MS;
    await checks.pass();
    expect(f.calls).toHaveLength(2);
  });

  it('a node login the node reports refused turns invalid on that node with its re-login item', async () => {
    const acc = nodeLogin();
    const n = fakeNodes({ status: 'refused', reason: 'the provider refused the login (HTTP 401)' });
    await new AccountLoginChecks({ accounts: svc, nodes: n.nodes, fetch: fakeFetch(200).fetch }).pass();
    expect(n.calls).toEqual([{ nodeId: NODE, account: 'codex-node' }]);
    const after = svc.load(acc.id);
    expect(after.node_states[NODE]).toMatchObject({ state: 'invalid', reason: expect.stringContaining('HTTP 401') });
    expect(after.state).toBe('ok'); // the account stays usable where it has other logins
    const items = openItems(acc.id);
    expect(items).toHaveLength(1);
    expect(items[0]!.node_id).toBe(NODE);
    expect(items[0]!.context).toContain('A login check (before any run)');
  });

  it('a node login proven sets last_ok_at; unchecked, errors and unsupported nodes change nothing', async () => {
    const acc = nodeLogin('claude');
    await new AccountLoginChecks({ accounts: svc, nodes: fakeNodes({ status: 'ok' }).nodes, now: () => now }).pass();
    expect(svc.load(acc.id).node_states[NODE]).toMatchObject({ state: 'ok', last_ok_at: new Date(NOW).toISOString() });

    const other = nodeLogin('codex');
    for (const answer of [{ status: 'unchecked' as const, reason: 'busy' }, new Error('node_timeout')]) {
      await new AccountLoginChecks({ accounts: svc, nodes: fakeNodes(answer).nodes }).pass();
      expect(svc.load(other.id).node_states[NODE]).toBeUndefined();
    }
    const off = fakeNodes({ status: 'refused' }, false);
    await new AccountLoginChecks({ accounts: svc, nodes: off.nodes }).pass();
    expect(off.calls.filter((c) => c.account === 'codex-node')).toHaveLength(0);
    expect(openItems(other.id)).toHaveLength(0);
  });

  it('a switched-off account and API keys: off is skipped, a refused key turns invalid', async () => {
    vault.put({ name: 'KEY', value: 'sk-ant-api03-fake' }); // secret-scan: allow (fake)
    const key = svc.create({ provider: 'claude', name: 'api', kind: 'api_key', secret: 'KEY' }, 'owner');
    const off = setupToken('off');
    mdb.repos.accounts.update(off.id, { enabled: false });
    const f = fakeFetch(401, { error: { type: 'authentication_error', message: 'invalid x-api-key' } });
    await new AccountLoginChecks({ accounts: svc, nodes: fakeNodes({ status: 'ok' }).nodes, fetch: f.fetch }).pass();
    expect(f.calls.map((c) => c.url)).toEqual(['https://api.anthropic.com/v1/models?limit=1']);
    expect(svc.load(key.id).state).toBe('invalid');
    expect(svc.load(off.id).state).toBe('ok');
  });
});
