// Settings › General › Account priority (VM-1728): loading, a failed request with Retry (VM-1990), empty, filled.
import type { Account } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { ApiError } from '../../lib/api.js';
import { AccountPriorityCard } from './GeneralSettings.js';

const view = (p: Partial<Parameters<typeof AccountPriorityCard>[0]>) =>
  renderToString(
    <MemoryRouter>
      <AccountPriorityCard accounts={undefined} error={null} onRetry={() => undefined} {...p} />
    </MemoryRouter>,
  );

const account = (name: string, priority: number) =>
  ({ id: name, name, priority, provider: 'claude', kind: 'subscription', state: 'ok', enabled: true }) as Account;

describe('AccountPriorityCard', () => {
  it('loads while the first request runs', () => {
    expect(view({})).toContain('Loading…');
  });

  it('shows a failed request with Retry, neither loading nor an empty pool (VM-1990)', () => {
    const html = view({ error: new ApiError(403, 'permission_denied', 'permission denied') });
    expect(html).toContain('data-testid="account-priority-error"');
    expect(html).toContain('Could not load the accounts: Permission denied.');
    expect(html).toContain('Retry');
    expect(html).not.toContain('Loading…');
    expect(html).not.toContain('No accounts yet');
    expect(view({ error: new Error('x'), retrying: true })).toContain('Retrying…');
  });

  it('tells an empty pool apart and lists accounts in pool order', () => {
    expect(view({ accounts: [] })).toContain('No accounts yet');
    const html = view({ accounts: [account('b', 2), account('a', 1)] });
    expect(html.indexOf('>a<')).toBeLessThan(html.indexOf('>b<'));
    expect(html).not.toContain('Could not load');
  });

  it('numbers accounts by their place in the pool like the Accounts page, equal priorities alike (VM-2084)', () => {
    const html = view({ accounts: [account('a', 0), account('b', 5), account('c', 5)] });
    const places = [...html.matchAll(/title="(priority [^"]*)"[^>]*>(\d+)</g)].map((m) => [m[2], m[1]]);
    expect(places).toEqual([
      ['1', 'priority 0'],
      ['2', expect.stringMatching(/^priority 5 · same place as another account/)],
      ['2', expect.stringMatching(/^priority 5 · same place/)],
    ]);
  });
});
