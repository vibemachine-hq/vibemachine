// Usage per account (VM-740): series order, names, colours and the legend.
import type { Account } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { accountColor } from './accountColors.js';
import { AccountLegend, accountKey, accountSeries, NO_ACCOUNT } from './usageAccounts.js';

const acc = (id: string, name: string, priority: number, color: number, provider: 'claude' | 'codex' = 'claude') =>
  ({ id, name, priority, color, provider }) as unknown as Account;

describe('accountSeries (VM-740)', () => {
  const accounts = [
    acc('A', 'zeta', 0, 3),
    acc('B', 'alpha', 0, 7, 'codex'),
    acc('C', 'first', -1, 1),
    acc('D', 'unused', 0, 2),
  ];

  it('orders used accounts like the pool, then deleted accounts, then usage without an account', () => {
    const s = accountSeries(['', 'GONE', 'A', 'B', 'C'], accounts);
    expect(s.map((x) => [x.key, x.label, x.provider])).toEqual([
      ['C', 'first', 'claude'],
      ['B', 'alpha', 'codex'],
      ['A', 'zeta', 'claude'],
      ['GONE', 'deleted account', null],
      ['', 'no account', null],
    ]);
    expect(s[0]!.color).toBe(accountColor(1));
    expect(s[3]!.color).toBe('var(--gray)');
    expect(s[3]!.colorIndex).toBeNull();
    expect(s[4]!.color).toBe(NO_ACCOUNT);
  });

  it('keys a point by its account id, "" without one', () => {
    expect(accountKey({ account_id: 'A' })).toBe('A');
    expect(accountKey({ account_id: null })).toBe('');
    expect(accountKey({})).toBe('');
  });

  it('the legend names each account with its provider', () => {
    const html = renderToString(<AccountLegend series={accountSeries(['B', 'GONE'], accounts)} />);
    expect(html).toContain('data-testid="account-legend"');
    expect(html).toContain('alpha');
    expect(html).toContain('codex');
    expect(html).toContain('deleted account');
  });
});
