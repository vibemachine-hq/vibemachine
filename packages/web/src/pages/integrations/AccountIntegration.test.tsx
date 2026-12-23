// An account's integration status on the AI tab (VM-824): the health reason shows as text, not only in a tooltip that
// phones cannot open (VM-1247).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Integration } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AccountHealth } from './AccountIntegration.js';
import { INTEGRATIONS_KEY } from './query.js';

const now = '2026-12-08T10:00:00.000Z';
const row: Integration = {
  id: '01JINT00000000000000000009',
  name: 'claude-max',
  version: 1,
  provider: 'claude',
  kinds: ['ai'],
  url: null,
  auth: { method: 'token', secret: 'CLAUDE_SETUP_TOKEN', username: null, extra: {} },
  settings: {},
  capabilities: { items: [], detected_at: null },
  last_test: null,
  allowed_projects: [],
  enabled: true,
  mcp: { enabled: false },
  run_modes: null,
  allowed_modes: null,
  health: {
    state: 'degraded',
    error: 'vault secret CLAUDE_SETUP_TOKEN not found',
    checked_at: now,
    since: now,
    failures: 1,
  },
  source: 'migrated',
  migrated_from: { table: 'accounts', key: 'claude-max' },
  adapter: true,
  created_at: now,
  updated_at: now,
};

const html = (r: Integration) => {
  const client = new QueryClient();
  client.setQueryData(INTEGRATIONS_KEY, [r]);
  return renderToString(
    <QueryClientProvider client={client}>
      <AccountHealth id={r.id} />
    </QueryClientProvider>,
  );
};

describe('AccountHealth (VM-1247)', () => {
  it('prints the health error as text under the pill', () => {
    const out = html(row);
    expect(out).toContain('health degraded');
    expect(out).toMatch(/text-red[^>]*>vault secret CLAUDE_SETUP_TOKEN not found</);
  });

  it('nothing for a healthy or switched-off account: the state says it (VM-2781)', () => {
    expect(html({ ...row, health: { ...row.health, state: 'ok', error: null } })).toBe('');
    expect(html({ ...row, enabled: false })).toBe('');
  });

  it('the pill wraps inside the State column and the error is never cut short (VM-1324)', () => {
    const out = html(row);
    expect(out).toMatch(/whitespace-normal[^>]*>health degraded</);
    expect(out).toMatch(/title="vault secret CLAUDE_SETUP_TOKEN not found"[^>]*line-clamp-4/);
  });
});
