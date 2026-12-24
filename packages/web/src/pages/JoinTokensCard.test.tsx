// Join tokens on the Nodes page (task VM-186): expiry wording and the rendered list, never a secret.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  expiryLabel,
  JOIN_TOKENS_KEY,
  JoinTokensCard,
  notJoinedYet,
  tokenEnd,
  tokenEndKey,
  useTokenEnd,
} from './JoinTokensCard.js';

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

  it('a token joined or was revoked only when the activity says so; a list without it alone says nothing (VM-2569)', () => {
    const joined = { type: 'node.status', data: { node_id: 'N1', status: 'ready', join_token_id: 'T1' } };
    const revoked = { type: 'token.revoked', data: { id: 'T2', scope: 'join' } };
    const other = { type: 'node.status', data: { node_id: 'N2', status: 'unreachable' } };
    expect(tokenEnd('T1', [other, revoked, joined])).toBe('joined');
    expect(tokenEnd('T2', [other, revoked, joined])).toBe('revoked');
    expect(tokenEnd('T3', [other, revoked, joined])).toBeNull();

    const end = (fill: (qc: QueryClient) => void) => {
      const qc = new QueryClient();
      fill(qc);
      const Probe = () => <i>{String(useTokenEnd({ id: 'T1', created_at: '2026-12-01T11:00:00Z' }))}</i>;
      return renderToString(
        <QueryClientProvider client={qc}>
          <Probe />
        </QueryClientProvider>,
      );
    };
    // The list was loaded before the token was made.
    expect(end((qc) => qc.setQueryData(JOIN_TOKENS_KEY, []))).toBe('<i>null</i>');
    expect(end((qc) => qc.setQueryData(tokenEndKey('T1'), 'joined'))).toBe('<i>joined</i>');
  });

  it('a live token unused for 5 min is "not joined yet" (VM-2196)', () => {
    const t = (minAgo: number, expires: string | null = '2099-01-01T00:00:00Z') => ({
      created_at: new Date(NOW - minAgo * 60_000).toISOString(),
      expires_at: expires,
    });
    expect(notJoinedYet(t(4), NOW)).toBe(false);
    expect(notJoinedYet(t(5), NOW)).toBe(true);
    expect(notJoinedYet(t(60, null), NOW)).toBe(true);
    expect(notJoinedYet(t(60, '2026-12-01T11:59:00Z'), NOW)).toBe(false); // expired: its own label says so
  });

  it('an old unused token shows the pill and the hints; a fresh one neither (VM-2196)', () => {
    const token = (name: string, createdAt: string) => ({
      id: `01M8JOIN0000000000000000${name.length}`,
      version: 1,
      name,
      scope: 'join',
      expires_at: '2099-01-01T00:00:00Z',
      created_at: createdAt,
      last_used_at: null,
    });
    const fresh = render([token('fresh', new Date().toISOString())]);
    expect(fresh).not.toContain('not joined yet');
    const old = render([token('garage nuc', new Date(Date.now() - 12 * 60_000).toISOString())]);
    expect(old).toContain('not joined yet');
    expect(old).toContain('“garage nuc” was created 12 min ago and is still unused');
    expect(old).toContain('docker compose -p vibem-node logs node');
    expect(old).toContain('VIBEM_PUBLIC_HOSTS');
    expect(old).toContain('VIBEM_JOIN_CA_SHA256');
  });
});
