import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { TestRemote } from './GitSettings.js';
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
