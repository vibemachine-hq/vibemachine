// Accounts (task 71): pool order, usage windows with resets, nodes/projects, on-limit policy.
import { MutationObserver, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Account, UsageWindow } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { limitedUntil, nextLimitReset, shownState } from '../ui/limits.js';
import { PROJECTS_KEY } from '../ui/projects.js';
import { createBody, credentialOptions, keyCheckProblem, suggestName } from './AccountAdd.js';
import { ApiError } from '../lib/api.js';
import {
  accountMenu,
  AccountsPage,
  WINDOW_MS,
  dailyStacks,
  moveName,
  poolOrder,
  refreshOutcome,
  CHOICE_LABEL,
  priorityMoves,
  priorityRanks,
  rankTitle,
  windowUsage,
  accountKindLabel,
  invalidLogins,
  invalidLoginsLabel,
} from './AccountsPage.js';
import { loginCheckOutcome } from './AccountLogins.js';
import { renderBothModes } from '../ui/renderModes.js';
import { accountTestLine } from './integrations/AccountIntegration.js';
import { INTEGRATIONS_KEY } from './integrations/query.js';
import { capacityLabel, ACCOUNTS_KEYS } from './accountModel.js';
import { NODES_KEYS } from './nodeModel.js';

const NOW = Date.now();
const iso = (msAgo: number) => new Date(NOW - msAgo).toISOString();

const win = (start: string | null, over: Partial<UsageWindow> = {}): UsageWindow => ({
  window_start: start,
  input: 40_000,
  output: 10_000,
  cache_read: 0,
  cache_write: 0,
  cost_usd: 0.75,
  runs: 3,
  ...over,
});

const account = (over: Partial<Account>): Account =>
  ({
    id: '01A1',
    version: 1,
    provider: 'claude',
    name: 'claude-main',
    kind: 'subscription',
    nodes: ['01N1'],
    priority: 0,
    state: 'ok',
    enabled: true,
    limited_until: null,
    usage_windows: { five_hour: win(iso(3_600_000)), weekly: win(iso(2 * 86_400_000), { input: 900_000 }) },
    allowed_projects: [],
    secret: null,
    state_reason: null,
    node_states: {},
    provider_limits: null,
    ...over,
  }) as Account;

function render(fill: (c: QueryClient) => void) {
  const client = new QueryClient();
  fill(client);
  return renderToString(
    <QueryClientProvider client={client}>
      <StaticRouter location="/accounts">
        <AccountsPage />
      </StaticRouter>
    </QueryClientProvider>,
  );
}

describe('accounts helpers', () => {
  it('windows: tokens and reset time while live, empty once elapsed', () => {
    const start = iso(60 * 60_000);
    const live = windowUsage(win(start), WINDOW_MS.five_hour, NOW);
    expect(live.tokens).toBe(50_000);
    expect(live.runs).toBe(3);
    expect(live.resetAt).toBe(new Date(Date.parse(start) + 5 * 3_600_000).toISOString());
    expect(windowUsage(win(iso(6 * 3_600_000)), WINDOW_MS.five_hour, NOW)).toMatchObject({ tokens: 0, resetAt: null });
    expect(windowUsage(win(iso(6 * 3_600_000)), WINDOW_MS.weekly, NOW).tokens).toBe(50_000);
    expect(windowUsage(win(null), WINDOW_MS.weekly, NOW).runs).toBe(0);
  });

  it('pool order: priority, then name (VM-1728)', () => {
    const accts = [
      { name: 'b', priority: 1 },
      { name: 'a', priority: 1 },
      { name: 'c', priority: 0 },
      { name: 'z', priority: 5 },
    ];
    expect(poolOrder(accts).map((a) => a.name)).toEqual(['c', 'a', 'b', 'z']);
  });

  it('places count distinct priorities from 1: equal ones share a place, gaps do not show (VM-2084)', () => {
    const ranks = priorityRanks([
      { id: 'a', priority: 0 },
      { id: 'b', priority: 5 },
      { id: 'c', priority: 5 },
      { id: 'd', priority: 9 },
    ]);
    expect([...ranks]).toEqual([
      ['a', 1],
      ['b', 2],
      ['c', 2],
      ['d', 3],
    ]);
    expect(rankTitle(0, false)).toBe('priority 0');
    expect(rankTitle(5, true)).toMatch(/most headroom goes first/);
  });

  it('moving an account renumbers the priorities in the new order, only the changed ones (VM-1728)', () => {
    const pool = poolOrder([
      { name: 'a', priority: 0 },
      { name: 'b', priority: 0 },
      { name: 'c', priority: 7 },
    ]);
    const moves = (name: string, dir: -1 | 1) =>
      priorityMoves(pool, name, dir).map((m) => [m.account.name, m.priority]);
    // b up: b 0, a 1 (a changes), c 2 (changes from 7).
    expect(moves('b', -1)).toEqual([
      ['a', 1],
      ['c', 2],
    ]);
    // c up: a 0 (unchanged), c 1, b 2.
    expect(moves('c', -1)).toEqual([
      ['c', 1],
      ['b', 2],
    ]);
    expect(moves('a', -1)).toEqual([]);
    expect(moves('c', 1)).toEqual([]);
  });

  it('the pool card says how runs pick an account (VM-968, VM-1728)', () => {
    expect(CHOICE_LABEL).toBe('by priority, then headroom');
  });

  it('moving an account up or down', () => {
    expect(moveName(['a', 'b', 'c'], 'b', -1)).toEqual(['b', 'a', 'c']);
    expect(moveName(['a', 'b', 'c'], 'b', 1)).toEqual(['a', 'c', 'b']);
    const same = ['a', 'b'];
    expect(moveName(same, 'a', -1)).toBe(same);
    expect(moveName(same, 'x', 1)).toBe(same);
  });
});

describe('window capacity on the card (VM-969)', () => {
  it('labels', () => {
    expect(capacityLabel(4)).toBe('$4.00');
    expect(capacityLabel(12.4)).toBe('$12');
    expect(capacityLabel(1234)).toBe('$1.2k');
  });

  it('shows how much a window holds once the provider share and our cost in its window are known', () => {
    // The provider's 5 h window began 4 h ago (resets in 1 h), ours with it: $3 at 30 % → about $10. The weekly
    // window is below 10 %: no estimate yet.
    const html = render((c) => {
      c.setQueryData(PROJECTS_KEY, []);
      c.setQueryData(NODES_KEYS.list, []);
      c.setQueryData(ACCOUNTS_KEYS.config, {
        layer: 'global',
        project_id: null,
        data: {},
        version: 1,
        updated_at: null,
        effective: { limits: { on_limit: 'wait' } },
      });
      c.setQueryData(ACCOUNTS_KEYS.list, [
        account({
          provider_limits: {
            windows: [
              { name: 'five_hour', utilization: 0.3, resets_at: iso(-3_600_000), status: null, window_minutes: null },
              { name: 'seven_day', utilization: 0.05, resets_at: iso(-86_400_000), status: null, window_minutes: null },
            ],
            updated_at: iso(60_000),
          },
          usage_windows: {
            five_hour: win(iso(4 * 3_600_000), { cost_usd: 3 }),
            weekly: win(iso(6 * 86_400_000), { cost_usd: 3 }),
          },
        }),
      ]);
    });
    // 5 h window only: the bar's tooltip in the table and on the card, and the card's fold.
    expect(html.match(/holds about \$10/g)).toHaveLength(3);
    expect(html.match(/holds about/g)).toHaveLength(3);
  });
});

describe('AccountsPage (task 71)', () => {
  it('renders the pool in selection order with windows, nodes, projects and the on-limit policy', () => {
    const html = render((c) => {
      c.setQueryData(PROJECTS_KEY, [{ id: 'P1', slug: 'shop', name: 'Shop' }]);
      c.setQueryData(NODES_KEYS.list, [{ id: '01N1', name: 'pi5' }]);
      c.setQueryData(ACCOUNTS_KEYS.config, {
        layer: 'global',
        project_id: null,
        data: {},
        version: 3,
        updated_at: null,
        effective: {
          limits: {
            on_limit: 'fallback',
            wait: { max_hours: 6, then: 'ask' },
          },
        },
      });
      c.setQueryData(ACCOUNTS_KEYS.list, [
        account({}),
        account({
          id: '01A2',
          name: 'codex-main',
          provider: 'codex',
          priority: -1,
          state: 'limited',
          limited_until: new Date(NOW + 3_600_000).toISOString(),
          allowed_projects: ['P1'],
          node_states: {
            '01N1': { state: 'invalid', reason: 'refresh token used', invalid_at: iso(1000), last_ok_at: null },
          },
        }),
      ]);
    });
    // codex-main is first by its priority (-1 before 0); the choice rule is named.
    expect(html).toContain('by priority, then headroom');
    expect(html).toContain('title="priority -1"');
    expect(html.indexOf('codex-main')).toBeLessThan(html.indexOf('claude-main'));
    expect(html).toContain('>limited<');
    expect(html).toContain('until ');
    expect(html).toContain('50k');
    expect(html).toContain('910k');
    // Task 528: without a provider report the windows are unknown, not 0 %; tokens are VibeMachine's share only.
    expect(html).toContain('unknown');
    expect(html).toContain('updates after the first use');
    expect(html).toContain('50k tok via VibeMachine');
    expect(html).toContain('pi5');
    expect(html).toContain('refresh token used');
    expect(html).toContain('Shop');
    expect(html).toContain('>all<');
    expect(html).toContain('aria-label="Move codex-main up"');
    expect(html).toMatch(/role="radio" aria-checked="true"[^>]*>fallback</);
    // The fallback is the other provider's cell of the model table (VM-1675).
    expect(html).toContain('Runs switch to the other provider, with its model from the model table.');
    expect(html).toContain('up to 6 h, then ask');
  });

  it('a failing integration health shows beside the state, a good one does not repeat it (VM-824, VM-2781)', () => {
    const html = render((c) => {
      c.setQueryData(PROJECTS_KEY, []);
      c.setQueryData(NODES_KEYS.list, []);
      c.setQueryData(ACCOUNTS_KEYS.list, [account({}), account({ id: '01A2', name: 'codex-main', provider: 'codex' })]);
      c.setQueryData(INTEGRATIONS_KEY, [
        {
          id: account({}).id,
          name: 'claude-main',
          provider: 'claude',
          kinds: ['ai'],
          enabled: true,
          adapter: true,
          health: { state: 'failing', error: 'OAuth token expired', checked_at: null, since: null, failures: 1 },
        },
      ]);
    });
    expect(html).toContain('>health failing<');
    expect(html).toContain('title="OAuth token expired"');
    expect(html.match(/>health /g)).toHaveLength(2); // table row + card of the failing one
    expect(accountTestLine({ ok: true, identity: 'subscription · max_5x' } as never)).toBe(
      'ok · subscription · max_5x',
    );
    expect(accountTestLine({ ok: false, reachable: true, error: null } as never)).toBe('test failed');
  });

  it('a switched-off account: its switch is off, a disabled chip, the row dimmed; others on (VM-739)', () => {
    const html = render((c) =>
      c.setQueryData(ACCOUNTS_KEYS.list, [
        account({ enabled: false }),
        account({ id: '01A2', name: 'codex-main', provider: 'codex' }),
      ]),
    );
    expect(html).toMatch(/role="switch" aria-checked="false" aria-label="claude-main off"/);
    expect(html).toMatch(/role="switch" aria-checked="true" aria-label="codex-main on"/);
    expect(html.match(/>disabled</g)).toHaveLength(2); // desktop row + phone card
    expect(html).toContain('opacity-55');
  });

  it('a vault account whose secret is gone says so instead of a green ok (VM-1323)', () => {
    const html = render((c) =>
      c.setQueryData(ACCOUNTS_KEYS.list, [
        account({ secret: 'CLAUDE_SETUP_TOKEN', secret_missing: true, nodes: [] }),
        account({ id: '01A2', name: 'claude-pi', secret: 'PI_TOKEN', secret_missing: true }),
        account({ id: '01A3', name: 'claude-ok', secret: 'OK_TOKEN' }),
      ]),
    );
    expect(html.match(/>no credential</g)).toHaveLength(2); // desktop row + phone card
    expect(html).toContain('Vault secret CLAUDE_SETUP_TOKEN not found: runs on claude-main fail');
    expect(html.match(/>secret missing</g)).toHaveLength(2);
    expect(html).toContain('works only on the 1 node it is logged in on');
    expect(html).toContain('>Vault secret gone: runs fail. Replace token.<');
    expect(html).toContain('>Works only on its 1 node login.<');
    expect(html).toContain('vault · secret missing');
    // Only the healthy account still shows a green ok (desktop row + phone card).
    expect(html.match(/>ok</g)).toHaveLength(2);
  });

  it('a limited account whose reset passed shows ok without an until line (VM-452)', () => {
    const html = render((c) =>
      c.setQueryData(ACCOUNTS_KEYS.list, [
        account({ state: 'limited', limited_until: new Date(NOW - 60_000).toISOString() }),
      ]),
    );
    expect(html).not.toContain('>limited<');
    expect(html).toContain('>ok<');
    expect(html).not.toContain('until ');
  });

  it('shownState: limited only while limited_until is ahead; other states as stored (VM-452)', () => {
    const at = (ms: number) => new Date(NOW + ms).toISOString();
    expect(shownState({ state: 'limited', limited_until: at(60_000) }, NOW)).toBe('limited');
    expect(shownState({ state: 'limited', limited_until: at(0) }, NOW)).toBe('ok');
    expect(shownState({ state: 'limited', limited_until: at(-1) }, NOW)).toBe('ok');
    expect(shownState({ state: 'limited', limited_until: null }, NOW)).toBe('ok');
    expect(shownState({ state: 'exhausted', limited_until: null }, NOW)).toBe('exhausted');
    expect(shownState({ state: 'invalid', limited_until: at(-1) }, NOW)).toBe('invalid');
  });

  it('a provider window at 100 % with a future reset shows limited until that reset (VM-738)', () => {
    const at = (ms: number) => new Date(NOW + ms).toISOString();
    const weekly = at(2 * 86_400_000);
    const full = (name: string, resets: string | null, utilization = 1) => ({
      windows: [{ name, utilization, resets_at: resets, status: null, window_minutes: null }],
      updated_at: at(0),
    });
    // The owner's case: stored +1 h, the weekly window full until days later → the later reset.
    const owner = {
      state: 'limited' as const,
      limited_until: at(3_600_000),
      provider_limits: full('seven_day', weekly),
    };
    expect(shownState(owner, NOW)).toBe('limited');
    expect(limitedUntil(owner, NOW)).toBe(weekly);
    // Stored limit passed (or never set): the full window alone keeps it limited.
    expect(shownState({ ...owner, limited_until: at(-1) }, NOW)).toBe('limited');
    expect(shownState({ ...owner, state: 'ok', limited_until: null }, NOW)).toBe('limited');
    expect(nextLimitReset([{ ...owner, state: 'ok', limited_until: null }], NOW)).toBe(Date.parse(weekly));
    // Not full, reset passed, model-only window, or another state: as before.
    expect(shownState({ state: 'ok', limited_until: null, provider_limits: full('five_hour', weekly, 0.9) }, NOW)).toBe(
      'ok',
    );
    expect(shownState({ state: 'ok', limited_until: null, provider_limits: full('seven_day', at(-1)) }, NOW)).toBe(
      'ok',
    );
    expect(shownState({ state: 'ok', limited_until: null, provider_limits: full('seven_day_opus', weekly) }, NOW)).toBe(
      'ok',
    );
    expect(shownState({ state: 'invalid', limited_until: null, provider_limits: full('five_hour', weekly) }, NOW)).toBe(
      'invalid',
    );
  });

  it('nextLimitReset: the earliest reset still ahead, for the re-render at that moment (VM-482)', () => {
    const at = (ms: number) => new Date(NOW + ms).toISOString();
    expect(nextLimitReset(undefined, NOW)).toBeNull();
    expect(
      nextLimitReset(
        [
          { state: 'limited', limited_until: at(-1000) },
          { state: 'limited', limited_until: at(90_000) },
          { state: 'limited', limited_until: at(30_000) },
          { state: 'limited', limited_until: null },
          { state: 'exhausted', limited_until: at(5_000) },
          { state: 'ok', limited_until: at(1_000) },
        ],
        NOW,
      ),
    ).toBe(NOW + 30_000);
    expect(nextLimitReset([{ state: 'limited', limited_until: at(0) }], NOW)).toBeNull();
  });

  it('empty pool says how to add an account', () => {
    const html = render((c) => c.setQueryData(ACCOUNTS_KEYS.list, []));
    expect(html).toContain('No provider account yet');
  });
});

describe('accounts usage and add dialog (task 393)', () => {
  const row = (bucket: string, provider: 'claude' | 'codex', input: number, account_id: string | null = null) => ({
    bucket,
    provider,
    account_id,
    model: 'm',
    input,
    output: 0,
    cache_read: 0,
    cache_write: 0,
    reasoning: 0,
    requests: 1,
    cost_usd: 0,
    unpriced: 0,
  });

  it('stacks daily tokens per provider and per account over the last 14 UTC days, empty days included', () => {
    const now = Date.parse('2026-11-27T10:00:00Z');
    const days = dailyStacks(
      [
        row('2026-11-27T00:00:00.000Z', 'claude', 100, 'acc_a'),
        row('2026-11-27T00:00:00.000Z', 'codex', 50),
        row('2026-11-20T00:00:00.000Z', 'claude', 7),
        row('2026-11-01T00:00:00.000Z', 'claude', 999),
      ],
      14,
      now,
    );
    expect(days).toHaveLength(14);
    expect(days[0]!.day).toBe('2026-11-14');
    expect(days.at(-1)).toEqual({
      day: '2026-11-27',
      byProvider: { claude: 100, codex: 50 },
      byAccount: { acc_a: 100, '': 50 },
      total: 150,
    });
    expect(days.find((d) => d.day === '2026-11-20')!.total).toBe(7);
    expect(days.reduce((s, d) => s + d.total, 0)).toBe(157);
  });

  it('offers only the credentials the API accepts', () => {
    expect(credentialOptions('claude', 'subscription')).toEqual(['secret', 'node']);
    expect(credentialOptions('codex', 'subscription')).toEqual(['node']);
    expect(credentialOptions('codex', 'api_key')).toEqual(['secret']);
    expect(credentialOptions('claude', 'api_key')).toEqual(['secret']);
  });
});

describe('provider-reported windows (task 528)', () => {
  it('bars show the provider share with its reset and age; a past reset means 0 % since the report', async () => {
    const { providerWindow, ageLabel } = await import('../ui/limits.js');
    const at = (msFromNow: number) => new Date(NOW + msFromNow).toISOString();
    const a = account({
      provider_limits: {
        updated_at: at(-3 * 60_000),
        windows: [
          {
            name: 'five_hour',
            utilization: 0.35,
            resets_at: at(2 * 3_600_000),
            status: 'allowed',
            window_minutes: null,
          },
          { name: 'seven_day', utilization: 0.24, resets_at: at(-60_000), status: 'allowed', window_minutes: null },
        ],
      },
    });
    expect(providerWindow(a, 'five', NOW)).toMatchObject({ pct: 35, resetAt: at(2 * 3_600_000), stale: false });
    expect(providerWindow(a, 'week', NOW)).toMatchObject({ pct: 0, resetAt: null, stale: true });
    expect(providerWindow(account({}), 'five', NOW)).toBeNull();
    // Codex names its windows primary/secondary.
    const codex = account({
      provider_limits: {
        updated_at: at(0),
        windows: [{ name: 'secondary', utilization: 0.19, resets_at: null, status: null, window_minutes: 10080 }],
      },
    });
    expect(providerWindow(codex, 'week', NOW)?.pct).toBe(19);
    expect(ageLabel(at(-3 * 60_000), NOW)).toBe('3 min ago');
    const html = render((c) => {
      c.setQueryData(ACCOUNTS_KEYS.config, {
        layer: 'global',
        project_id: null,
        data: {},
        version: 1,
        updated_at: null,
        effective: { limits: {} },
      });
      c.setQueryData(ACCOUNTS_KEYS.list, [a]);
    });
    expect(html).toContain('35%');
    expect(html).toContain('from provider · 3 min ago');
    expect(html).toContain('reset since report');
    // VM-1984: past its reset the weekly window is unknown until the next report — no old 24 %, no 0 % bar.
    expect(html).not.toContain('24%');
    expect(html).toContain('weekly window: unknown (reset since the report)');
    expect(html).not.toMatch(/aria-label="[^"]*weekly window[^"]*"[^>]*aria-valuenow/);
  });
});

describe('refresh limits (task 541)', () => {
  it('says where it ran, failures with the reason, and when no windows came back', () => {
    expect(refreshOutcome({ status: 'ok', reason: null, node_name: 'pi', windows: [{} as never] })).toBe(
      'Refreshed on pi',
    );
    expect(refreshOutcome({ status: 'ok', reason: null, node_name: 'pi', windows: [] })).toMatch(/no limit windows/);
    expect(refreshOutcome({ status: 'failed', reason: 'Invalid API key', node_name: 'pi', windows: [] })).toBe(
      'Refresh failed on pi: Invalid API key',
    );
  });
});

describe('Add account wizard (task 527)', () => {
  it('suggests the first free name per method', () => {
    expect(suggestName('claude-token', [])).toBe('claude-main');
    expect(suggestName('claude-token', ['claude-main', 'claude-main-2'])).toBe('claude-main-3');
    expect(suggestName('openai-key', ['claude-main'])).toBe('codex-key');
    expect(suggestName('codex-device', ['codex-main'])).toBe('codex-main-2');
  });
  it('sends the pasted credential (or an existing secret), never both; device logins send none', () => {
    const base = {
      name: ' claude-main ',
      credential: ' sk-ant-oat01-x ',
      existingSecret: '',
      priority: '',
      projects: [],
    };
    expect(createBody({ ...base, method: 'claude-token' })).toEqual({
      provider: 'claude',
      name: 'claude-main',
      kind: 'subscription',
      credential: 'sk-ant-oat01-x',
    });
    expect(
      createBody({ ...base, method: 'anthropic-key', existingSecret: 'MY_KEY', priority: '2', projects: ['P1'] }),
    ).toEqual({
      provider: 'claude',
      name: 'claude-main',
      kind: 'api_key',
      secret: 'MY_KEY',
      priority: 2,
      allowed_projects: ['P1'],
    });
    expect(createBody({ ...base, method: 'codex-device' })).toEqual({
      provider: 'codex',
      name: 'claude-main',
      kind: 'subscription',
    });
  });
});

describe('accountKindLabel (VM-970)', () => {
  it('names the plan once known', () => {
    expect(accountKindLabel({ provider: 'claude', kind: 'subscription', plan: 'max_20x' })).toBe('claude · Max 20x');
    expect(accountKindLabel({ provider: 'codex', kind: 'subscription', plan: null })).toBe('codex · subscription');
    expect(accountKindLabel({ provider: 'claude', kind: 'api_key', plan: 'pro' })).toBe('claude · API key');
  });
});

describe('API keys checked on save (VM-2189)', () => {
  it('an account nothing proved yet shows not checked instead of a green ok', () => {
    const html = render((c) => {
      c.setQueryData(ACCOUNTS_KEYS.list, [
        account({ id: '01A3', name: 'claude-key', kind: 'api_key', secret: 'K', nodes: [], checked_at: null }),
        account({ id: '01A4', name: 'proven-key', kind: 'api_key', secret: 'K2', nodes: [], checked_at: iso(60_000) }),
      ]);
    });
    const unchecked = html.slice(html.indexOf('claude-key'), html.indexOf('proven-key'));
    expect(unchecked).toContain('>not checked<');
    expect(unchecked).not.toContain('>ok<');
    expect(html.slice(html.indexOf('proven-key'))).toContain('>ok<');
  });

  it('a refused or unchecked key reads as a sentence; other errors are not key problems', () => {
    const refused = new ApiError(
      422,
      'key_refused',
      'the provider refused the API key (HTTP 401); nothing was added (send again without check to add it anyway)',
    );
    expect(keyCheckProblem(refused)).toBe(
      'The provider refused this key: the provider refused the API key (HTTP 401).',
    );
    expect(
      keyCheckProblem(new ApiError(422, 'key_unchecked', 'provider not reachable: timeout; nothing was added')),
    ).toBe('The key could not be checked: provider not reachable: timeout.');
    expect(keyCheckProblem(new ApiError(409, 'conflict', 'exists'))).toBeNull();
    expect(keyCheckProblem(new Error('x'))).toBeNull();
  });
});

describe('AccountsPage in simple mode (VM-2205)', () => {
  const both = (accounts: Account[], integrations: unknown[] = []) =>
    renderBothModes(<AccountsPage />, {
      location: '/integrations/ai',
      seed: (c) => {
        c.setQueryData(PROJECTS_KEY, [{ id: 'P1', slug: 'shop', name: 'Shop' }]);
        c.setQueryData(NODES_KEYS.list, [
          { id: '01N1', name: 'pi5', status: 'ready' },
          { id: '01N2', name: 'mini', status: 'unreachable' },
        ]);
        c.setQueryData(ACCOUNTS_KEYS.config, {
          layer: 'global',
          project_id: null,
          data: {},
          version: 3,
          updated_at: null,
          effective: { limits: { on_limit: 'wait', wait: { max_hours: 6, then: 'ask' } } },
        });
        c.setQueryData(ACCOUNTS_KEYS.list, accounts);
        c.setQueryData(INTEGRATIONS_KEY, integrations);
      },
    });
  const health = (id: string, state: string, error: string | null = null) => ({
    id,
    name: id,
    provider: 'claude',
    kinds: ['ai'],
    enabled: true,
    adapter: true,
    health: { state, error, checked_at: null, since: null, failures: 0 },
  });
  const invalid = { state: 'invalid', reason: 'refresh token used', invalid_at: iso(1000), last_ok_at: null };

  it('invalidLogins counts the account’s node logins gone invalid; the label is null without one', () => {
    expect(invalidLogins(account({ nodes: ['01N1', '01N2'], node_states: {} }))).toBe(0);
    expect(
      invalidLogins(account({ nodes: ['01N1', '01N2'], node_states: { '01N1': invalid, '01N2': invalid } as never })),
    ).toBe(2);
    // A state left for a node the account no longer logs in on does not count.
    expect(invalidLogins(account({ nodes: ['01N2'], node_states: { '01N1': invalid } as never }))).toBe(0);
    expect(invalidLoginsLabel(0)).toBeNull();
    expect(invalidLoginsLabel(1)).toBe('login invalid on 1 machine');
    expect(invalidLoginsLabel(2)).toBe('login invalid on 2 machines');
  });

  it('no pool line, view switch, choice note, token figures, node/project/today columns or raw keys; menus instead', () => {
    const { simple, expert } = both(
      [
        account({ provider_limits: null }),
        account({ id: '01A2', name: 'codex-main', provider: 'codex', allowed_projects: ['P1'] }),
      ],
      [health('01A1', 'ok'), health('01A2', 'failing', 'OAuth token expired')],
    );
    for (const t of [
      'pool: 2 accounts',
      'Logins per node',
      'by priority, then headroom',
      'tok via VibeMachine',
      '>Nodes<',
      '>Projects<',
      '>Today<',
      'limits.on_limit',
      'models.&lt;mode&gt;',
      'Global setting; projects may override it',
      '>health ok<',
    ])
      expect(simple, t).not.toContain(t);
    // The limits, plain on-limit choices, a failing health check and the per-account menus stay.
    for (const t of [
      '>5-hour limit<',
      '>Weekly limit<',
      '>Wait for the reset<',
      '>Use the other provider<',
      '>Ask me<',
      '>health failing<',
      'OAuth token expired',
      'aria-label="Actions of claude-main"',
      'aria-label="Actions of codex-main"',
    ])
      expect(simple, t).toContain(t);
    // The wait/fallback details and the tokens chart are closed folds.
    expect(simple).toMatch(/<span[^>]*>›<\/span>Details<\/summary>/);
    expect(simple).toMatch(/<span[^>]*>›<\/span>Tokens per day<\/summary>/);
    // Expert: as before.
    for (const t of [
      'pool: 2 accounts',
      'Logins per node',
      'by priority, then headroom',
      'tok via VibeMachine',
      '>Nodes<',
      '>Today<',
      'limits.on_limit',
      'aria-label="Actions of claude-main"',
      '>About these limits<',
    ])
      expect(expert, t).toContain(t);
    expect(expert).not.toContain('data-on-demand');
    expect(expert).not.toContain('>health ok<');
  });

  it('a node login gone invalid shows in State; the not checked state of an unproven key stays (VM-2189)', () => {
    const { simple, expert } = both([
      account({ nodes: ['01N1', '01N2'], node_states: { '01N1': invalid } as never }),
      account({ id: '01A3', name: 'claude-key', kind: 'api_key', secret: 'K', nodes: [], checked_at: null }),
    ]);
    expect(simple).toContain('login invalid on 1 machine');
    expect(simple.slice(simple.indexOf('claude-key'))).toContain('>not checked<');
    // Expert names the node in its Nodes column instead.
    expect(expert).not.toContain('login invalid on');
    expect(expert).toMatch(/pi5(<!-- -->)? ✕/);
  });

  it('names each machine whose login is invalid, with Re-login where it can log in (VM-2506)', () => {
    const { simple, expert } = both([
      account({ name: 'codex', nodes: ['01N1', '01N2'], node_states: { '01N1': invalid, '01N2': invalid } as never }),
      account({ id: '01A2', name: 'fine', nodes: ['01N1'], node_states: {} }),
    ]);
    expect(simple).toContain('aria-label="Re-login codex on pi5"');
    expect(simple).toContain('>mini<');
    expect(simple).toContain('is unreachable: log in again once it is ready');
    expect(simple).not.toContain('aria-label="Re-login codex on mini"');
    expect(simple).not.toContain('Re-login fine');
    expect(expert).not.toContain('aria-label="Re-login codex on pi5"');
  });
});

describe('the account menu (VM-2781)', () => {
  const run = () => undefined;
  const idle = { pending: false, run };
  const does = { edit: run, refresh: idle, check: idle, test: idle, replace: run, markWorking: run };

  it('names every action with its account; an action that runs says so and cannot be started twice', () => {
    const items = accountMenu({ name: 'claude-main', state: 'ok', secret: 'TOKEN', node_states: {} }, does);
    expect(items.map((i) => [i.label, i.aria])).toEqual([
      ['Edit', 'Edit claude-main'],
      ['Refresh limits', 'Refresh limits of claude-main'],
      ['Check login', 'Check login of claude-main'],
      ['Test', 'Test claude-main'],
      ['Replace token', 'Replace the credential of claude-main'],
    ]);
    const busy = accountMenu(
      { name: 'claude-main', state: 'invalid', secret: 'TOKEN', node_states: {} },
      { ...does, refresh: { pending: true, run } },
    );
    expect(busy[1]).toMatchObject({ label: 'Asking the provider…', disabled: true });
    expect(busy.at(-2)).toMatchObject({ label: 'Re-login', aria: 'Re-login claude-main' });
    expect(busy.at(-1)).toMatchObject({ label: 'Mark as working again', aria: 'Mark claude-main as working again' });
  });

  it('leaves out what the account cannot do', () => {
    const items = accountMenu(
      { name: 'codex', state: 'ok', secret: null, node_states: {} },
      { ...does, check: null, test: null },
    );
    expect(items.map((i) => i.label)).toEqual(['Edit', 'Refresh limits']);
  });

  it('Re-login / Replace token stays in sight only while the account is broken without it', () => {
    const html = render((c) =>
      c.setQueryData(ACCOUNTS_KEYS.list, [
        account({ secret: 'A' }),
        account({ id: '01A2', name: 'gone', secret: 'B', secret_missing: true }),
        account({ id: '01A3', name: 'dead', secret: 'C', state: 'invalid' }),
      ]),
    );
    expect(html).not.toContain('aria-label="Replace the credential of claude-main"');
    expect(html).toContain('aria-label="Replace the credential of gone"');
    expect(html).toContain('aria-label="Re-login dead"');
  });
});

describe('Check login (VM-2209)', () => {
  const vault = { node_id: null, node_name: null };
  const pi = { node_id: '01N1', node_name: 'pi5' };
  it('says nothing was checked, all accepted, or the refusal first with the fix', () => {
    expect(loginCheckOutcome({ checks: [] })).toEqual({
      text: 'Nothing to check: no working vault credential and no connected node that holds its login',
      failed: false,
    });
    expect(loginCheckOutcome({ checks: [], account: { state: 'invalid' } }).text).toBe(
      'Nothing to check: its login is invalid — log in again first',
    );
    expect(loginCheckOutcome({ checks: [{ ...vault, status: 'ok', reason: null }] })).toEqual({
      text: 'Login accepted in the vault',
      failed: false,
    });
    expect(
      loginCheckOutcome({
        checks: [
          { ...vault, status: 'ok', reason: null },
          { ...pi, status: 'refused', reason: 'HTTP 401' },
          { node_id: '01N2', node_name: 'mini', status: 'unchecked', reason: 'access token expired' },
        ],
      }),
    ).toEqual({
      text: 'Login refused on pi5: HTTP 401 — log in again; accepted in the vault; not checked on mini: access token expired',
      failed: true,
    });
    expect(loginCheckOutcome({ checks: [{ ...pi, status: 'unchecked', reason: 'busy' }] }).text).toBe(
      'Could not check on pi5: busy',
    );
  });
});

/** The query's last refetch failed: TanStack keeps `data` and sets the error. */
function failRefresh(c: QueryClient, key: readonly unknown[], error: Error = new Error('master away')) {
  c.getQueryCache().find({ queryKey: key })!.setState({ status: 'error', error });
}

describe('a failed background refresh (VM-2568)', () => {
  it('the page stays, with a line that says it could not refresh', () => {
    for (const list of [[account({})], []]) {
      const html = render((c) => {
        c.setQueryData(ACCOUNTS_KEYS.list, list);
        failRefresh(c, ACCOUNTS_KEYS.list);
      });
      expect(html).toContain('Could not refresh the accounts: ');
      expect(html).toContain(list.length ? 'pool: 1 account' : 'No provider account yet');
    }
  });
});

describe('an action pressed in one layout (VM-3032)', () => {
  afterEach(() => void vi.useRealTimers());

  it('shows its busy line and its failure in the table row and in the phone card', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: NOW });
    const client = new QueryClient();
    client.setQueryData(ACCOUNTS_KEYS.list, [account({})]);
    const html = () =>
      renderToString(
        <QueryClientProvider client={client}>
          <StaticRouter location="/accounts">
            <AccountsPage />
          </StaticRouter>
        </QueryClientProvider>,
      );
    const count = (text: string) => html().split(text).length - 1;
    const send = (action: string, mutationFn: () => Promise<unknown>) =>
      new MutationObserver(client, { mutationKey: ['accounts', '01A1', action], mutationFn }).mutate();
    void send('refresh-limits', () => new Promise(() => {}));
    await send('check-login', () => Promise.reject(new ApiError(409, 'conflict', 'The node is gone.'))).catch(
      () => undefined,
    );
    expect(count('Asking the provider…')).toBe(2);
    expect(count('The node is gone.')).toBe(2);
    // The next visit starts without them.
    vi.setSystemTime(NOW + 1000);
    expect(count('Asking the provider…')).toBe(0);
    expect(count('The node is gone.')).toBe(0);
  });
});
