// VM-1810: how long an account's limit lasts at this pace — the text of a window and of an account (binding window,
// limited, no estimate) and the project page's limits line (the project's accounts only).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Account, AccountUsage, AccountUsageReport, AccountUsageWindow } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { accountUsageKey } from '../pages/usage/AccountsSection.js';
import { accountPace, limitsStatusItem, ProjectLimitsLine, projectAccounts, windowPace } from './limitPace.js';

// Midday local time, so "today" labels stay on the same day.
const NOW = new Date(2026, 11, 14, 12, 0, 0).getTime();
const at = (h: number) => new Date(NOW + h * 3_600_000).toISOString();
const hhmm = (h: number) =>
  new Date(NOW + h * 3_600_000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

const win = (key: AccountUsageWindow['key'], over: Partial<AccountUsageWindow> = {}): AccountUsageWindow => ({
  key,
  utilization: 0.4,
  resets_at: at(key === 'five_hour' ? 3 : 72),
  status: 'allowed',
  used_usd: 4,
  capacity_usd: 10,
  forecast: null,
  ...over,
});
const usage = (over: Partial<AccountUsage> = {}): AccountUsage =>
  ({
    id: 'A1',
    name: 'claude-max',
    provider: 'claude',
    kind: 'subscription',
    color: 'blue',
    state: 'ok',
    enabled: true,
    limited_until: null,
    windows: [win('five_hour'), win('weekly')],
    history: [],
    limited_min: 0,
    ...over,
  }) as AccountUsage;

describe('windowPace / accountPace', () => {
  it('no estimate: no line', () => {
    expect(windowPace(win('five_hour'), NOW)).toBeNull();
    expect(accountPace(usage(), NOW)).toBeNull();
  });

  it('resets first: lasts until the reset, untoned', () => {
    const w = win('five_hour', { forecast: { exhaust_at: at(6), resets_first: true } });
    expect(windowPace(w, NOW)).toEqual({
      window: 'five_hour',
      text: `5 h lasts until the reset (${hhmm(3)})`,
      tone: null,
    });
  });

  it('runs out first: ~time at this pace; red within an hour, yellow later; now when it is past', () => {
    expect(windowPace(win('five_hour', { forecast: { exhaust_at: at(2), resets_first: false } }), NOW)).toEqual({
      window: 'five_hour',
      text: `5 h lasts until ~${hhmm(2)} at this pace`,
      tone: 'yellow',
    });
    expect(windowPace(win('five_hour', { forecast: { exhaust_at: at(0.5), resets_first: false } }), NOW)!.tone).toBe(
      'red',
    );
    expect(windowPace(win('weekly', { forecast: { exhaust_at: at(0), resets_first: false } }), NOW)!.text).toBe(
      'weekly runs out now at this pace',
    );
  });

  it('the binding window: the one running out first, else the one resetting first', () => {
    const weeklyOut = usage({
      windows: [
        win('five_hour', { forecast: { exhaust_at: at(5), resets_first: true } }),
        win('weekly', { forecast: { exhaust_at: at(2), resets_first: false } }),
      ],
    });
    expect(accountPace(weeklyOut, NOW)!.text).toBe(`weekly lasts until ~${hhmm(2)} at this pace`);
    const bothReset = usage({
      windows: [
        win('weekly', { forecast: { exhaust_at: at(100), resets_first: true } }),
        win('five_hour', { forecast: { exhaust_at: at(5), resets_first: true } }),
      ],
    });
    expect(accountPace(bothReset, NOW)!.window).toBe('five_hour');
  });

  it('limited: until its reset, red, whatever the windows say', () => {
    const limited = usage({
      state: 'limited',
      limited_until: at(1.5),
      windows: [win('five_hour', { forecast: { exhaust_at: at(5), resets_first: true } })],
    });
    expect(accountPace(limited, NOW)).toEqual({ window: null, text: `limited until ${hhmm(1.5)}`, tone: 'red' });
  });
});

describe('ProjectLimitsLine', () => {
  const account = (id: string, allowed: string[], priority: number) =>
    ({ id, allowed_projects: allowed, priority }) as unknown as Account;
  const render = (report: AccountUsage[], accounts: Account[]) => {
    const c = new QueryClient();
    c.setQueryData(accountUsageKey({ range: '24h' }), { accounts: report } as unknown as AccountUsageReport);
    c.setQueryData(['accounts', 'pace'], accounts);
    return renderToString(
      <QueryClientProvider client={c}>
        <ProjectLimitsLine projectId="P1" />
      </QueryClientProvider>,
    );
  };

  it("names the project's accounts in priority order with their line; others and disabled ones are left out", () => {
    const soon = new Date(Date.now() + 2 * 3_600_000).toISOString();
    const paced = (id: string, name: string, over: Partial<AccountUsage> = {}) =>
      usage({
        id,
        name,
        windows: [win('five_hour', { forecast: { exhaust_at: soon, resets_first: false } })],
        ...over,
      });
    const html = render(
      [
        paced('A1', 'second'),
        paced('A2', 'first'),
        paced('A3', 'other-project'),
        paced('A4', 'off', { enabled: false }),
      ],
      [account('A1', [], 2), account('A2', ['P1'], 1), account('A3', ['P9'], 0), account('A4', [], 0)],
    );
    expect(html).toContain('data-testid="project-limits-line"');
    expect(html.indexOf('first')).toBeLessThan(html.indexOf('second'));
    expect(html).toMatch(/5 h lasts until ~\d\d:\d\d at this pace/);
    expect(html).not.toContain('other-project');
    expect(html).not.toContain('>off<');
    expect(projectAccounts([paced('A3', 'x')], [account('A3', ['P9'], 0)], 'P1')).toEqual([]);
  });

  it('nothing without an estimate', () => {
    expect(render([usage()], [account('A1', [], 0)])).toBe('');
  });
});

describe('limitsStatusItem (the phone strip)', () => {
  const row = (name: string, tone: 'red' | 'yellow' | null, window: 'five_hour' | null = 'five_hour') => ({
    a: usage({ name }),
    pace: { window, text: tone === null ? '5 h lasts until the reset (15:00)' : `${name} text`, tone },
  });

  it('none while every account lasts until its reset', () => {
    expect(limitsStatusItem([])).toBeNull();
    expect(limitsStatusItem([row('calm', null)])).toBeNull();
  });

  it('red first, the full text of every warning in the sheet, the limits detail', () => {
    expect(limitsStatusItem([row('calm', null), row('soon', 'yellow'), row('capped', 'red', null)])).toMatchObject({
      key: 'limits',
      tone: 'red',
      short: 'capped limited',
      text: 'soon: soon text · capped: capped text',
      detail: 'limits',
      action: { kind: 'link', to: '/usage' },
    });
    expect(limitsStatusItem([row('soon', 'yellow')])).toMatchObject({ tone: 'yellow', short: 'soon limit near' });
  });
});
