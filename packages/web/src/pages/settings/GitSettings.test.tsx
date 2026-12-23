import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { INTEGRATIONS_KEY } from '../integrations/query.js';
import {
  CheckPill,
  GIT_PROVIDER_KEY,
  GIT_PROVIDERS_KEY,
  gapLine,
  GitSettings,
  providerGaps,
  scopeLine,
  TestRemote,
} from './GitSettings.js';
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

describe('A provider whose token cannot push or merge (VM-2516)', () => {
  const lacking = (name: string) => ({ name, ok: false, missing_scopes: ['write:repository'], detail: null });
  const mirror = (items: ReturnType<typeof lacking>[], enabled = true) => ({
    id: '01JINT00000000000000000001',
    name: 'gitea-hunt',
    kinds: ['git' as const],
    enabled,
    allowed_projects: [],
    migrated_from: { table: 'git_providers', key: 'gitea-hunt' },
    capabilities: { items, detected_at: '2026-12-22T00:00:00Z' },
  });
  const render = (integration: unknown, last_check: unknown) => {
    const client = new QueryClient();
    const capabilities = { repos: true, scoped_tokens: false, pull_requests: true, branch_protection: true };
    const info = { kind: 'gitea', url: 'http://gitea.example.com', owner: null, error: null };
    const caps = { ...capabilities, merge: true, push_events: true };
    client.setQueryData(GIT_PROVIDERS_KEY, [
      { ...info, name: 'gitea-hunt', version: 1, is_default: true, projects: 0, capabilities: caps, last_check },
    ]);
    client.setQueryData(GIT_PROVIDER_KEY, {
      ...info,
      ok: true,
      version: '1.23.4',
      capabilities: caps,
      poll_minutes: 5,
    });
    client.setQueryData(INTEGRATIONS_KEY, [integration]);
    return renderToString(
      <QueryClientProvider client={client}>
        <GitSettings />
      </QueryClientProvider>,
    );
  };
  const passed = { ok: true, error: null, version: '1.23.4', at: '2026-12-22T00:00:00Z' };

  it('its row and the default card say so, checked or not; never green "reachable"', () => {
    const items = [lacking('push'), lacking('merge')];
    for (const check of [null, passed]) {
      const html = render(mirror(items), check);
      expect(html).toContain('>missing scope write:repository<');
      expect(html).not.toContain('>reachable<');
      expect(html).toContain('the token cannot push or merge.');
      expect(html).toContain('Server merges<span class="sr-only">(missing scope)</span>');
    }
    expect(gapLine(providerGaps(mirror(items)))).toBe(
      'Missing scope write:repository: the server answers, but the token cannot push or merge',
    );
  });

  it('scopes the git role does not need, a disabled integration and an unreachable server stay as they were', () => {
    expect(render(mirror([lacking('webhooks')]), passed)).toContain('>reachable<');
    expect(providerGaps(mirror([lacking('push')], false))).toEqual([]);
    expect(providerGaps(null)).toEqual([]);
    const down = render(mirror([lacking('push')]), { ...passed, ok: false, error: 'connect ECONNREFUSED' });
    expect(down).toContain('>unreachable<');
  });
});
