// Join tokens on the Nodes page (task VM-186): expiry wording and the rendered list, never a secret.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { expiryLabel, JOIN_TOKENS_KEY, JoinTokensCard } from './JoinTokensCard.js';

const NOW = Date.parse('2026-12-01T12:00:00Z');

describe('join tokens card', () => {
  it('expiry wording', () => {
    expect(expiryLabel(null, NOW)).toEqual({ text: 'never expires', expired: false });
    expect(expiryLabel('2026-12-01T12:20:00Z', NOW)).toEqual({ text: 'expires in 20 min', expired: false });
    expect(expiryLabel('2026-12-01T12:00:20Z', NOW).text).toBe('expires in 1 min');
    expect(expiryLabel('2026-12-02T00:00:00Z', NOW).text).toBe('expires in 12 h');
    expect(expiryLabel('2026-12-05T12:00:00Z', NOW).text).toBe('expires in 4 d');
    expect(expiryLabel('2026-11-30T12:00:00Z', NOW)).toEqual({ text: 'expired 24 h ago', expired: true });
  });

  const render = (items: unknown[]) => {
    const qc = new QueryClient();
    qc.setQueryData(JOIN_TOKENS_KEY, items);
    return renderToString(
      <QueryClientProvider client={qc}>
        <JoinTokensCard />
      </QueryClientProvider>,
    );
  };

  it('empty state, and a row per token with Revoke', () => {
    expect(render([])).toContain('No unused join tokens');
    const html = render([
      {
        id: '01M8JOIN000000000000000001',
        version: 1,
        name: 'garage nuc — узел',
        scope: 'join',
        expires_at: '2099-01-01T00:00:00Z',
        created_at: '2026-12-01T11:00:00Z',
        last_used_at: null,
      },
    ]);
    expect(html).toContain('garage nuc — узел');
    expect(html).toContain('aria-label="Revoke garage nuc — узел"');
    expect(html).not.toContain('No unused join tokens');
  });
});
