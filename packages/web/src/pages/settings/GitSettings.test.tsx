import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { CheckPill, scopeLine, TestRemote } from './GitSettings.js';
import { SECRETS_KEY } from './VaultSettings.js';

describe('Test a remote credential picker', () => {
  it('offers user git credentials and hides platform-owned secrets', () => {
    const client = new QueryClient();
    const secret = (name: string) => ({
      name,
      version: 1,
      project_ids: [],
      created_for: null,
      created_at: '2026-12-13T00:00:00Z',
      updated_at: '2026-12-13T00:00:00Z',
    });
    client.setQueryData(SECRETS_KEY, [
      secret('GITHUB_TOKEN'),
      secret('VIBEM_VAPID_KEYS'),
      secret('VIBEM_DEPLOY_KEY_SHOP'),
      secret('VIBEM_ACCOUNT_CLAUDE'),
    ]);
    const html = renderToString(
      <QueryClientProvider client={client}>
        <TestRemote />
      </QueryClientProvider>,
    );
    expect(html).toContain('<option value="GITHUB_TOKEN">GITHUB_TOKEN</option>');
    expect(html).not.toContain('VIBEM_VAPID_KEYS');
    expect(html).not.toContain('VIBEM_DEPLOY_KEY_SHOP');
    expect(html).not.toContain('VIBEM_ACCOUNT_CLAUDE');
  });
});

describe('Git providers check pill (VM-2187)', () => {
  it('a scope refusal reads "missing scope <x>" in yellow, not "unreachable"', () => {
    const scope = renderToString(
      <CheckPill
        ok={false}
        error="Gitea refused GET /orgs/vibem-it (403): token does not have at least one of required scope(s): [read:organization]"
      />,
    );
    expect(scope).toContain('missing scope read:organization');
    expect(scope).toContain('var(--yellow)');
    expect(scope).not.toContain('unreachable');
    expect(renderToString(<CheckPill ok={false} error="connect ECONNREFUSED" />)).toContain('unreachable');
    expect(renderToString(<CheckPill ok error={null} />)).toContain('reachable');
    expect(scopeLine('token does not have at least one of required scope(s): [write:repository]')).toMatch(
      /^Missing scope write:repository: the server answers, the token may not do this/,
    );
    expect(scopeLine(null)).toBe('unreachable');
  });
});
