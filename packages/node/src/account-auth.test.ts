// Login check of a node login (VM-2208): the credential file and the provider's free usage endpoint, never a model
// call and never a token refresh. Fake fetch only — never a real provider.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkAccountLogin, tokenOfLogin, USAGE_ENDPOINTS, type AuthFetch } from './account-auth.js';
import { AccountLocks, NodeDataDir } from './data-dir.js';

const ACC = { id: '01ACCOUNT0000000000000000A', name: 'main' };
const NOW = Date.parse('2026-12-21T12:00:00Z');

let tmp: string;
let data: NodeDataDir;
let locks: AccountLocks;
beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'vibem-auth-'));
  data = new NodeDataDir(join(tmp, 'node'), { homes: [join(tmp, 'home')] });
  await data.init();
  locks = new AccountLocks(data.path('locks'));
});
afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

async function login(provider: 'claude' | 'codex', doc: unknown, key = ACC.id): Promise<void> {
  const dir = join(data.accountDir(key), provider);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, provider === 'claude' ? '.credentials.json' : 'auth.json'), JSON.stringify(doc));
}

const claudeDoc = (expiresAt: number) => ({
  claudeAiOauth: {
    accessToken: 'sk-ant-oat01-fake', // secret-scan: allow (fake)
    refreshToken: 'sk-ant-ort01-fake', // secret-scan: allow (fake)
    expiresAt,
    subscriptionType: 'max',
  },
});
const jwt = (exp: number) =>
  `h.${Buffer.from(JSON.stringify({ exp: Math.floor(exp / 1000) })).toString('base64url')}.sig`;
const codexDoc = (exp: number) => ({ tokens: { access_token: jwt(exp), refresh_token: 'r', account_id: 'acc-1' } });

function fakeFetch(status: number, body: unknown = {}) {
  const calls: { url: string; headers: Record<string, string> }[] = [];
  const fetch: AuthFetch = async (url, init) => {
    calls.push({ url, headers: init.headers });
    return { status, text: async () => JSON.stringify(body) };
  };
  return { fetch, calls };
}

const opts = (fetch: AuthFetch) => ({ dataDir: data, locks, fetch, now: () => NOW });

describe('checkAccountLogin (VM-2208)', () => {
  it('a Claude login with a valid access token: the OAuth usage endpoint answers 200 → ok', async () => {
    await login('claude', claudeDoc(NOW + 3_600_000));
    const f = fakeFetch(200, { five_hour: { utilization: 10 } });
    expect(await checkAccountLogin({ account: ACC, provider: 'claude' }, opts(f.fetch))).toEqual({ status: 'ok' });
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]!.url).toBe(USAGE_ENDPOINTS.claude);
    expect(f.calls[0]!.headers).toMatchObject({
      authorization: 'Bearer sk-ant-oat01-fake', // secret-scan: allow (fake)
      'anthropic-beta': 'oauth-2025-04-20',
    });
    // The lock was released.
    expect(await locks.holder(ACC.id)).toBeUndefined();
  });

  it('a 401 on a token that has not expired → refused with the provider text (the login was revoked)', async () => {
    await login('codex', codexDoc(NOW + 86_400_000));
    const f = fakeFetch(401, { detail: 'Your authentication token has been invalidated.' });
    const out = await checkAccountLogin({ account: ACC, provider: 'codex' }, opts(f.fetch));
    expect(out).toEqual({
      status: 'refused',
      reason: 'the provider refused the login (HTTP 401: Your authentication token has been invalidated.)',
    });
    expect(f.calls[0]!.url).toBe(USAGE_ENDPOINTS.codex);
    expect(f.calls[0]!.headers).toMatchObject({ 'chatgpt-account-id': 'acc-1' });
  });

  it('an expired access token is unchecked without any call: a check never refreshes a token', async () => {
    await login('claude', claudeDoc(NOW - 1000));
    const f = fakeFetch(200);
    const out = await checkAccountLogin({ account: ACC, provider: 'claude' }, opts(f.fetch));
    expect(out.status).toBe('unchecked');
    expect(out.reason).toContain('expired');
    expect(f.calls).toHaveLength(0);
  });

  it('other answers and network errors are unchecked, never refused', async () => {
    await login('claude', claudeDoc(NOW + 3_600_000));
    for (const status of [403, 429, 500]) {
      expect(
        (await checkAccountLogin({ account: ACC, provider: 'claude' }, opts(fakeFetch(status).fetch))).status,
      ).toBe('unchecked');
    }
    const down: AuthFetch = () => Promise.reject(new Error('ENOTFOUND'));
    expect(await checkAccountLogin({ account: ACC, provider: 'claude' }, opts(down))).toMatchObject({
      status: 'unchecked',
      reason: expect.stringContaining('ENOTFOUND'),
    });
  });

  it('a login a session holds is unchecked (busy), without a call', async () => {
    await login('claude', claudeDoc(NOW + 3_600_000));
    expect(await locks.tryAcquire(ACC.id, 'run-1')).toBe(true);
    const f = fakeFetch(200);
    expect(await checkAccountLogin({ account: ACC, provider: 'claude' }, opts(f.fetch))).toMatchObject({
      status: 'unchecked',
    });
    expect(f.calls).toHaveLength(0);
  });

  it('no login of the account on the node → error no_login; a credential file without a token → refused', async () => {
    const f = fakeFetch(200);
    await expect(checkAccountLogin({ account: ACC, provider: 'claude' }, opts(f.fetch))).rejects.toMatchObject({
      code: 'no_login',
    });
    // A login made by hand under the account's name (task 229) is found too.
    await login('claude', { claudeAiOauth: {} }, ACC.name);
    expect(await checkAccountLogin({ account: ACC, provider: 'claude' }, opts(f.fetch))).toMatchObject({
      status: 'refused',
      reason: expect.stringContaining('no OAuth token'),
    });
    expect(f.calls).toHaveLength(0);
  });

  it('tokenOfLogin: a Codex API-key login is not a ChatGPT login; a JWT without exp has no known expiry', () => {
    expect(tokenOfLogin('codex', JSON.stringify({ OPENAI_API_KEY: 'k', tokens: null }))).toMatchObject({
      missing: expect.stringContaining('API key'),
    });
    expect(tokenOfLogin('codex', JSON.stringify({ tokens: { access_token: 'opaque' } }))).toMatchObject({
      expiresAt: null,
    });
    expect(tokenOfLogin('claude', 'not json')).toMatchObject({ missing: expect.stringContaining('JSON') });
  });
});
