// Live smoke tests of cloud providers (SPEC §17.44.9 item 3, task VM-822): the master reads the SMOKE_* test-account
// secrets from the vault, skips providers without them under one owner-check item, refuses main-account tokens, keeps
// tokens out of every result and runs from a global `integration_smoke` schedule. No network: fake fetch and checks.
import { LIVE_SMOKE_PROVIDER_IDS, LIVE_SMOKE_PROVIDERS, type LiveSmokeProvider } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/index.js';
import type { FetchLike } from '../git/fetch.js';
import { Redactor } from '../redact.js';
import { ScheduleService } from '../schedules/service.js';
import { SecretVault } from '../secrets/index.js';
import {
  LIVE_SMOKE_CHECKS,
  LIVE_SMOKE_FAILING_KEY,
  LIVE_SMOKE_TOKENS_KEY,
  LiveSmokeService,
  type SmokeCheck,
} from './live-smoke.js';

const GH = 'ghp_smokeTestTokenNotReal0000000000001'; // secret-scan: allow (fake)

let db: MasterDatabase;
let vault: SecretVault;
let used: [string, { label: string }[]][];
let requests: { url: string; headers: Record<string, string> }[];
let answers: Record<string, () => Response>;

const fakeFetch: FetchLike = (url, init) => {
  requests.push({ url, headers: (init.headers ?? {}) as Record<string, string> });
  const hit = Object.entries(answers).find(([prefix]) => url.startsWith(prefix));
  if (!hit) return Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } }));
  return Promise.resolve(hit[1]());
};
const json =
  (status: number, body: unknown, headers: Record<string, string> = {}) =>
  () =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

function service(
  checks?: Partial<Record<LiveSmokeProvider, SmokeCheck>>,
  extra: Partial<ConstructorParameters<typeof LiveSmokeService>[0]> = {},
) {
  const redactor = new Redactor();
  return new LiveSmokeService({
    repos: db.repos,
    vault,
    events: new EventBus({ repos: db.repos }),
    fetch: fakeFetch,
    usedSecrets: () => used,
    redact: (t) => redactor.redactString(t),
    now: () => Date.parse('2026-12-06T03:00:00Z'),
    ...(checks ? { checks } : {}),
    ...extra,
  });
}
const openItem = (type: 'owner_task' | 'health', key: string) =>
  db.repos.inbox.list({ status: 'open', type }).filter((i) => i.dedup_key === key);
const allOk = Object.fromEntries(
  LIVE_SMOKE_PROVIDER_IDS.map((p): [LiveSmokeProvider, SmokeCheck] => [
    p,
    () => Promise.resolve({ ok: true, identity: `${p}-bot` }),
  ]),
) as Record<LiveSmokeProvider, SmokeCheck>;
const putAll = () => {
  let n = 0;
  for (const p of LIVE_SMOKE_PROVIDER_IDS)
    for (const s of LIVE_SMOKE_PROVIDERS[p].secrets)
      if (!vault.get(s)) vault.put({ name: s, value: `test-value-${++n}-xyz` });
};

beforeEach(() => {
  db = memoryDb();
  vault = new SecretVault({ repos: db.repos, key: Buffer.alloc(32, 7), redactor: new Redactor() });
  used = [];
  requests = [];
  answers = {};
});
afterEach(() => db.close());

describe('live smoke (VM-822)', () => {
  it('without tokens: every provider skipped, one owner-check item naming the secrets; no duplicate on rerun', async () => {
    const s = service();
    const r = await s.run(undefined, 'owner');
    expect(r).toMatchObject({ ok: 0, failed: 0, skipped: LIVE_SMOKE_PROVIDER_IDS.length, refused: 0, actor: 'owner' });
    expect(r.results.find((x) => x.provider === 'jira')?.missing_secrets).toEqual([
      'SMOKE_JIRA_SITE',
      'SMOKE_JIRA_EMAIL',
      'SMOKE_JIRA_TOKEN',
    ]);
    expect(requests).toEqual([]);
    const items = openItem('owner_task', LIVE_SMOKE_TOKENS_KEY);
    expect(items).toHaveLength(1);
    expect(items[0]!.title).toBe(`Live smoke: ${LIVE_SMOKE_PROVIDER_IDS.length} providers need test-account tokens`);
    expect(items[0]!.context).toContain('vibem secret set SMOKE_GITHUB_TOKEN');
    expect(items[0]!.context).toContain('never your main accounts');
    await s.run(['github'], 'owner');
    await s.run(undefined, 'schedule:x');
    expect(openItem('owner_task', LIVE_SMOKE_TOKENS_KEY)).toHaveLength(1);
    expect(s.last()?.actor).toBe('schedule:x');
    expect(db.repos.events.list({ types: ['integration.smoke'] })).toHaveLength(3);
  });

  it('GitHub and GHCR with a test token: identity and scopes, the token only in the auth headers', async () => {
    vault.put({ name: 'SMOKE_GITHUB_TOKEN', value: GH });
    answers = {
      'https://api.github.com/user': json(
        200,
        { login: 'Smoke-Bot', email: 'x' },
        { 'x-oauth-scopes': 'repo, read:packages' },
      ),
      'https://ghcr.io/token': json(200, { token: 'registry-bearer' }),
    };
    const r = await service().run(['github', 'ghcr'], 'owner');
    expect(r.results.map((x) => [x.provider, x.status, x.identity, x.detail])).toEqual([
      ['github', 'ok', 'Smoke-Bot', 'scopes: repo, read:packages'],
      ['ghcr', 'ok', 'Smoke-Bot', 'registry login accepted'],
    ]);
    expect(requests.find((q) => q.url.startsWith('https://ghcr.io'))?.url).toContain(
      'repository%3Asmoke-bot%2Fvibem-smoke%3Apull',
    );
    expect(JSON.stringify(r)).not.toContain(GH);
    for (const q of requests) expect(q.url).not.toContain(GH);
  });

  it('Codeberg (Forgejo, VM-829): the token user with a Forgejo token header', async () => {
    const token = 'codeberg-smoke-token-not-real';
    vault.put({ name: 'SMOKE_CODEBERG_TOKEN', value: token });
    answers = { 'https://codeberg.org/api/v1/user': json(200, { login: 'vibem-smoke', is_admin: false }) };
    const r = await service().run(['codeberg'], 'owner');
    expect(r.results.map((x) => [x.provider, x.status, x.identity])).toEqual([['codeberg', 'ok', 'vibem-smoke']]);
    expect(requests[0]?.headers.authorization).toBe(`token ${token}`);
    expect(JSON.stringify(r)).not.toContain(token);
  });

  it('a rejected token fails with a short error, raises one health item, the next full clean run resolves it', async () => {
    putAll();
    answers = { 'https://gitlab.com/api/v4/user': json(401, { message: '401 Unauthorized' }) };
    const s = service({ ...allOk, gitlab: LIVE_SMOKE_CHECKS.gitlab });
    const r = await s.run(undefined, 'owner');
    expect(r.results.find((x) => x.provider === 'gitlab')).toMatchObject({
      status: 'failed',
      error: 'token rejected (401)',
    });
    expect(r).toMatchObject({ ok: LIVE_SMOKE_PROVIDER_IDS.length - 1, failed: 1, skipped: 0 });
    expect(openItem('health', LIVE_SMOKE_FAILING_KEY)[0]?.title).toBe('Live smoke failing: GitLab.com');
    // A subset run never resolves it; a full clean run does.
    await service(allOk).run(['github'], 'owner');
    expect(openItem('health', LIVE_SMOKE_FAILING_KEY)).toHaveLength(1);
    await service(allOk).run(undefined, 'owner');
    expect(openItem('health', LIVE_SMOKE_FAILING_KEY)).toHaveLength(0);
  });

  it('a full run with every token resolves the owner-check item', async () => {
    await service(allOk).run(undefined, 'owner');
    expect(openItem('owner_task', LIVE_SMOKE_TOKENS_KEY)).toHaveLength(1);
    putAll();
    const r = await service(allOk).run(undefined, 'owner');
    expect(r.ok).toBe(LIVE_SMOKE_PROVIDER_IDS.length);
    expect(openItem('owner_task', LIVE_SMOKE_TOKENS_KEY)).toHaveLength(0);
  });

  it('refuses a smoke token that a main integration already uses, without calling the provider', async () => {
    vault.put({ name: 'GITHUB_MAIN_TOKEN', value: GH });
    vault.put({ name: 'SMOKE_GITHUB_TOKEN', value: GH });
    used = [['GITHUB_MAIN_TOKEN', [{ label: 'integration github' }]]];
    const r = await service().run(['github'], 'owner');
    expect(r.results[0]).toMatchObject({ status: 'refused' });
    expect(r.results[0]!.error).toContain(
      'SMOKE_GITHUB_TOKEN holds the same value as GITHUB_MAIN_TOKEN (integration github)',
    );
    expect(requests).toEqual([]);
    expect(openItem('health', LIVE_SMOKE_FAILING_KEY)).toHaveLength(1);
  });

  it('scrubs tokens from what a check answers, and never echoes a URL holding one', async () => {
    vault.put({ name: 'SMOKE_TELEGRAM_BOT_TOKEN', value: '123456:telegram-bot-token-fake' });
    vault.put({ name: 'SMOKE_SLACK_TOKEN', value: 'xoxb-slack-fake-0001' });
    answers = { 'https://slack.com/api/auth.test': json(200, { ok: false, error: 'invalid_auth' }) };
    const leaky: SmokeCheck = (ctx) =>
      Promise.resolve({ ok: false, error: `bad token ${ctx.secret('SMOKE_SLACK_TOKEN') ?? ''}` });
    let r = await service().run(['telegram', 'slack'], 'owner');
    // Telegram: no answer registered → DNS failure; the bot URL (with the token) never shows.
    expect(r.results.map((x) => [x.provider, x.status, x.error])).toEqual([
      ['telegram', 'failed', 'host not found (DNS)'],
      ['slack', 'failed', 'slack: invalid_auth'],
    ]);
    r = await service({ slack: leaky }).run(['slack'], 'owner');
    expect(r.results[0]!.error).toBe('bad token ***');
    expect(JSON.stringify(r)).not.toContain('xoxb-slack-fake-0001');
  });

  it('one run at a time', async () => {
    let release!: () => void;
    const slow: SmokeCheck = () => new Promise((res) => (release = () => res({ ok: true })));
    vault.put({ name: 'SMOKE_GITHUB_TOKEN', value: GH });
    const s = service({ github: slow });
    const first = s.run(['github'], 'owner');
    await expect(s.run(['github'], 'owner')).rejects.toThrow('already in progress');
    await new Promise((r) => setImmediate(r));
    release();
    await expect(first).resolves.toMatchObject({ ok: 1 });
  });

  it('runs from a global integration_smoke schedule; project schedules and unknown providers are refused', async () => {
    db.repos.config.put({ schedule: { timezone: 'UTC' } });
    let t = Date.parse('2026-12-06T10:00:00Z');
    const calls: (string[] | undefined)[] = [];
    const schedules = new ScheduleService({
      repos: db.repos,
      actions: {} as never,
      smoke: {
        run: (providers) => {
          calls.push(providers);
          return Promise.resolve({ ok: 1, failed: 0, skipped: 10, refused: 0 } as never);
        },
      },
      now: () => t,
    });
    const owner = { actor: 'owner', project: null };
    db.repos.projects.create({ slug: 'shop', name: 'Shop' });
    expect(() =>
      schedules.create(
        { project: 'shop', name: 'smoke', cron: '0 3 * * *', action: { kind: 'integration_smoke' } },
        owner,
      ),
    ).toThrow('an integration_smoke schedule is global');
    expect(() =>
      schedules.create(
        { name: 'smoke', cron: '0 3 * * *', action: { kind: 'integration_smoke', providers: ['myspace'] } },
        owner,
      ),
    ).toThrow('unknown live smoke provider(s): myspace');
    const s = schedules.create(
      { name: 'nightly smoke', cron: '0 3 * * *', action: { kind: 'integration_smoke', providers: ['github'] } },
      owner,
    );
    t = Date.parse('2026-12-07T03:00:05Z');
    expect(await schedules.tick()).toBe(1);
    expect(calls).toEqual([['github']]);
    expect(db.repos.schedules.get(s.id)).toMatchObject({ last_status: 'succeeded' });
  });
});

describe('spend caps of paid APIs (VM-861)', () => {
  const caps =
    (gemini: number, openrouter = 1) =>
    () => ({ gemini, openrouter });
  let calls: string[];
  const counted =
    (p: LiveSmokeProvider, cost?: number): SmokeCheck =>
    () => {
      calls.push(p);
      return Promise.resolve({ ok: true, identity: `${p}-key`, ...(cost !== undefined ? { cost_usd: cost } : {}) });
    };
  beforeEach(() => {
    calls = [];
    vault.put({ name: 'SMOKE_GEMINI_API_KEY', value: 'gemini-test-key-0001' });
    vault.put({ name: 'SMOKE_OPENROUTER_API_KEY', value: 'sk-or-test-key-0001' });
  });

  it('a fake meter at the cap stops the check: capped, not called, no failure item', async () => {
    const r = await service(
      { gemini: counted('gemini') },
      { spendCaps: caps(1), meters: { gemini: () => Promise.resolve(1.5) } },
    ).run(['gemini'], 'owner');
    expect(r.results[0]).toMatchObject({
      status: 'capped',
      spend: { spent_usd: 1.5, cap_usd: 1 },
      error:
        'spend cap reached: the test account has spent $1.50 of $1.00 (integrations.smoke_spend_cap_usd.gemini); not called',
    });
    expect(r.capped).toBe(1);
    expect(calls).toEqual([]);
    expect(openItem('health', LIVE_SMOKE_FAILING_KEY)).toHaveLength(0);
  });

  it('below the cap it runs and reports the spend; cap 0 never calls it', async () => {
    const meters = { gemini: () => Promise.resolve(0.4) };
    const ok = await service({ gemini: counted('gemini') }, { spendCaps: caps(1), meters }).run(['gemini'], 'owner');
    expect(ok.results[0]).toMatchObject({ status: 'ok', spend: { spent_usd: 0.4, cap_usd: 1 } });
    const off = await service({ gemini: counted('gemini') }, { spendCaps: caps(0), meters }).run(['gemini'], 'owner');
    expect(off.results[0]!.status).toBe('capped');
    expect(calls).toEqual(['gemini']);
  });

  it("without a provider meter the master's ledger of reported costs counts this month", async () => {
    // The test database's clock runs in November 2026; earlier months would not count.
    const opts = {
      spendCaps: caps(1),
      meters: { gemini: () => Promise.resolve(null) },
      now: () => Date.parse('2026-11-30T12:00:00Z'),
    };
    const statuses: string[] = [];
    for (let i = 0; i < 3; i++) {
      const r = await service({ gemini: counted('gemini', 0.6) }, opts).run(['gemini'], 'owner');
      statuses.push(r.results[0]!.status);
      if (i === 1) expect(r.results[0]!.spend).toEqual({ spent_usd: 0.6, cap_usd: 1 });
    }
    expect(statuses).toEqual(['ok', 'ok', 'capped']);
    expect(calls).toEqual(['gemini', 'gemini']);
  });

  it("OpenRouter's own meter is the key's usage; an unknown spend does not block the free check", async () => {
    answers['https://openrouter.ai/api/v1/key'] = json(200, { data: { label: 'smoke', usage: 2.5, limit: 5 } });
    const r = await service({ openrouter: counted('openrouter') }, { spendCaps: caps(1, 2) }).run(
      ['openrouter'],
      'owner',
    );
    expect(r.results[0]).toMatchObject({ status: 'capped', spend: { spent_usd: 2.5, cap_usd: 2 } });
    answers['https://openrouter.ai/api/v1/key'] = json(500, {});
    const unknown = await service({ openrouter: counted('openrouter') }, { spendCaps: caps(1, 2) }).run(
      ['openrouter'],
      'owner',
    );
    expect(unknown.results[0]).toMatchObject({ status: 'ok', spend: { spent_usd: 0, cap_usd: 2 } });
  });
});
