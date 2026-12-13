// Limit pacing in words (task VM-1810): "lasts until ~HH:MM at this pace" / "lasts until the reset (HH:MM)" per
// subscription account and window — no estimate, near the limit, limited — and the project page's line.
import type { AccountUsage, AccountUsageWindow } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { resetLabel } from '../pages/AccountsPage.js';
import {
  accountPaces,
  bindingPace,
  limitsStatusItem,
  PaceSummary,
  projectSubscriptions,
  windowPace,
} from './limitPace.js';

const NOW = Date.parse('2026-12-13T12:00:00Z');
const H = 3_600_000;
const iso = (ms: number) => new Date(ms).toISOString();
const win = (over: Partial<AccountUsageWindow>): AccountUsageWindow => ({
  key: 'five_hour',
  utilization: 0.4,
  resets_at: iso(NOW + 3 * H),
  status: 'allowed',
  used_usd: 4,
  capacity_usd: 10,
  forecast: null,
  ...over,
});
const account = (over: Partial<AccountUsage>): AccountUsage =>
  ({
    id: '01M9QZVXZYKTH1W0RW0KRGNA01',
    name: 'Claude Max',
    provider: 'claude',
    kind: 'subscription',
    color: 'orange',
    state: 'ok',
    enabled: true,
    plan: null,
    plan_source: null,
    limited_until: null,
    limits_at: null,
    windows: [],
    history: [],
    limited_min: 0,
    ...over,
  }) as AccountUsage;

describe('limit pace text (VM-1810)', () => {
  it('no estimate, lasts until the reset, lasts until ~HH:MM, near the limit, used up, limited', () => {
    expect(windowPace(win({}), null, NOW)).toEqual({ text: 'no estimate yet', tone: null, endsAt: null });
    expect(windowPace(win({ forecast: { exhaust_at: iso(NOW + 9 * H), resets_first: true } }), null, NOW).text).toBe(
      `lasts until the reset (${resetLabel(iso(NOW + 3 * H), NOW)})`,
    );
    const later = windowPace(win({ forecast: { exhaust_at: iso(NOW + 2 * H), resets_first: false } }), null, NOW);
    expect(later).toEqual({
      text: `lasts until ~${resetLabel(iso(NOW + 2 * H), NOW)} at this pace`,
      tone: 'yellow',
      endsAt: NOW + 2 * H,
    });
    const near = windowPace(win({ forecast: { exhaust_at: iso(NOW + 20 * 60_000), resets_first: false } }), null, NOW);
    expect(near.tone).toBe('red');
    expect(windowPace(win({ forecast: { exhaust_at: iso(NOW), resets_first: false } }), null, NOW).text).toBe(
      'used up at this pace',
    );
    const limited = windowPace(win({}), iso(NOW + H), NOW);
    expect(limited).toMatchObject({ text: `limited until ${resetLabel(iso(NOW + H), NOW)}`, tone: 'red' });
    // A limit that is over counts as not limited.
    expect(windowPace(win({}), iso(NOW - H), NOW).text).toBe('no estimate yet');
  });

  it('lists the 5 h window first and picks the one that stops the account first', () => {
    const a = account({
      windows: [
        win({ key: 'weekly', forecast: { exhaust_at: iso(NOW + 30 * H), resets_first: false } }),
        win({ key: 'five_hour', forecast: { exhaust_at: iso(NOW + 9 * H), resets_first: true } }),
      ],
    });
    expect(accountPaces(a, NOW).map((p) => p.label)).toEqual(['5 h', 'weekly']);
    expect(bindingPace(a, NOW)?.label).toBe('weekly');
    expect(bindingPace(account({ windows: [win({})] }), NOW)?.text).toBe('no estimate yet');
    expect(bindingPace(account({}), NOW)).toBeNull();
    // Limited: one line, not one per window.
    const limited = account({ limited_until: iso(NOW + H), windows: [win({}), win({ key: 'weekly' })] });
    expect(accountPaces(limited, NOW).map((p) => [p.label, p.text])).toEqual([
      ['', `limited until ${resetLabel(iso(NOW + H), NOW)}`],
    ]);
  });

  it('the project line names each subscription account the project may use', () => {
    const max = account({ windows: [win({ forecast: { exhaust_at: iso(NOW + 2 * H), resets_first: false } })] });
    const other = account({ id: '01M9QZVXZYKTH1W0RW0KRGNA02', name: 'Codex Pro', windows: [win({})] });
    const api = account({ id: '01M9QZVXZYKTH1W0RW0KRGNA03', name: 'API key', kind: 'api_key', windows: [win({})] });
    const subs = projectSubscriptions(
      [max, other, api],
      [
        { id: max.id, allowed_projects: [] },
        { id: other.id, allowed_projects: ['01M9QZVXZYKTH1W0RW0KRGNAP2'] },
        { id: api.id, allowed_projects: [] },
      ],
      '01M9QZVXZYKTH1W0RW0KRGNAP1',
    );
    expect(subs.map((a) => a.name)).toEqual(['Claude Max']);
    const html = renderToString(<PaceSummary accounts={subs} now={NOW} />)
      .replace(/<!-- -->/g, '')
      .replace(/<[^>]+>/g, '');
    expect(html).toContain('Limits');
    expect(html).toContain('Claude Max');
    expect(html).toContain(`5 h lasts until ~${resetLabel(iso(NOW + 2 * H), NOW)} at this pace`);
    expect(renderToString(<PaceSummary accounts={[]} now={NOW} />)).toBe('');
  });
});

describe('limitsStatusItem (the phone strip, VM-1834)', () => {
  const lasting = account({
    id: 'A1',
    name: 'Calm',
    windows: [win({ forecast: { exhaust_at: iso(NOW + 9 * H), resets_first: true } })],
  });
  const soon = account({
    id: 'A2',
    name: 'Soon',
    windows: [win({ forecast: { exhaust_at: iso(NOW + 2 * H), resets_first: false } })],
  });
  const capped = account({ id: 'A3', name: 'Capped', limited_until: iso(NOW + H), windows: [win({})] });

  it('none while every account lasts until its reset or has no estimate', () => {
    expect(limitsStatusItem([], NOW)).toBeNull();
    expect(limitsStatusItem([lasting, account({ windows: [win({})] })], NOW)).toBeNull();
  });

  it('a limited account first and red; the sheet text names every warning; Usage link and the limits detail', () => {
    expect(limitsStatusItem([lasting, soon, capped], NOW)).toMatchObject({
      key: 'limits',
      tone: 'red',
      short: 'Capped limited',
      text: `Limits: Soon 5 h lasts until ~${resetLabel(iso(NOW + 2 * H), NOW)} at this pace · Capped limited until ${resetLabel(iso(NOW + H), NOW)}`,
      detail: 'limits',
      action: { kind: 'link', to: '/usage' },
    });
    expect(limitsStatusItem([lasting, soon], NOW)).toMatchObject({ tone: 'yellow', short: 'Soon limit near' });
  });
});
