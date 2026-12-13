import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Secret } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { SECRETS_KEY } from './GlobalSettings.js';
import { gitCredentialSecrets, TestRemote } from './GitSettings.js';

describe('git remote credentials (VM-1861)', () => {
  it('only offers user-managed secrets in the remote credential picker', () => {
    const secrets = [
      { name: 'GITHUB_TOKEN' },
      { name: 'VIBEM_VAPID_KEYS' },
      { name: 'VIBEM_DEPLOY_KEY_SHOP' },
      { name: 'VIBEM_ACCOUNT_CLAUDE' },
    ] as Secret[];
    expect(gitCredentialSecrets(secrets).map((secret) => secret.name)).toEqual(['GITHUB_TOKEN']);

    const client = new QueryClient();
    client.setQueryData(SECRETS_KEY, secrets);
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
