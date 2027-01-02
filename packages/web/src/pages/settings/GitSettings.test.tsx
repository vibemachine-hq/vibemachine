import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToString } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { ME_KEY } from '../../auth/AuthGate.js';
import { INTEGRATIONS_KEY } from '../integrations/query.js';
import {
  CheckPill,
  GIT_PROVIDER_KEY,
  GIT_PROVIDERS_KEY,
  gapLine,
  GitSettings,
  ProviderDetails,
  providerGaps,
  scopeLine,
  TestRemote,
} from './GitSettings.js';
import { SECRETS_KEY } from './queryKeys.js';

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
        <TestRemote onClose={() => undefined} />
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
    mcp: { enabled: false },
    capabilities: { items, detected_at: '2026-12-22T00:00:00Z' },
  });
  const render = (integration: unknown, last_check: unknown) => {
    const client = new QueryClient();
    const capabilities = { repos: true, scoped_tokens: false, pull_requests: true, branch_protection: true };
    const info = { kind: 'gitea', url: 'http://gitea.example.com', owner: null, error: null };
    const caps = { ...capabilities, merge: true, push_events: true };
    client.setQueryData(GIT_PROVIDERS_KEY, [
      {
        ...info,
        name: 'gitea-hunt',
        integration: '01JINT00000000000000000001',
        version: 1,
        is_default: true,
        projects: 0,
        capabilities: caps,
        last_check,
      },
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
        <MemoryRouter>
          <GitSettings onEdit={() => undefined} onRemove={() => undefined} />
        </MemoryRouter>
      </QueryClientProvider>,
    );
  };
  const passed = { ok: true, error: null, version: '1.23.4', at: '2026-12-22T00:00:00Z' };

  it('its row and its details say so, checked or not; never green "reachable"', () => {
    const items = [lacking('push'), lacking('merge')];
    for (const check of [null, passed]) {
      const html = render(mirror(items), check);
      expect(html).toContain('>missing scope write:repository<');
      expect(html).not.toContain('>reachable<');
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

describe('every git host is one row (VM-3178)', () => {
  const caps = { repos: true, scoped_tokens: true, pull_requests: true, branch_protection: true, merge: true };
  const host = (name: string, kind: string, over: object = {}) => ({
    name,
    kind,
    version: 1,
    url: `https://${name}.example.com`,
    owner: null,
    token_secret: null,
    is_default: false,
    env: false,
    projects: 0,
    capabilities: { ...caps, push_events: true },
    error: null,
    last_check: null,
    ...over,
  });
  const integration = (id: string, name: string, over: object = {}) => ({
    id,
    name,
    kinds: ['git', 'registry'],
    enabled: true,
    allowed_projects: [],
    migrated_from: null,
    source: 'owner',
    capabilities: { items: [], detected_at: null },
    mcp: { enabled: false },
    events: null,
    last_test: null,
    ...over,
  });
  const render = (hosts: unknown[], integrations: unknown[]) => {
    const client = new QueryClient();
    client.setQueryData(ME_KEY, { scope: 'owner' });
    client.setQueryData(GIT_PROVIDERS_KEY, hosts);
    client.setQueryData(INTEGRATIONS_KEY, integrations);
    return renderToString(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <GitSettings onEdit={() => undefined} onRemove={() => undefined} />
        </MemoryRouter>
      </QueryClientProvider>,
    ).replace(/<!-- -->/g, '');
  };

  it('every host has the same row and actions, whatever its kind', () => {
    const html = render(
      [
        host('home', 'gitea', { integration: 'G1' }),
        host('codeberg', 'forgejo', { integration: 'F1', projects: 2, is_default: true }),
      ],
      [
        integration('G1', 'home'),
        integration('F1', 'codeberg', { last_test: { ok: true, warnings: ['the clone address is out of reach'] } }),
      ],
    );
    expect(html.match(/<li/g)).toHaveLength(2);
    for (const n of ['home', 'codeberg']) expect(html).toContain(`aria-label="Edit ${n}"`);
    expect(html).toContain('>Forgejo<');
    expect(html).toContain('id="integration-F1"');
    expect(html).toContain('title="the clone address is out of reach"');
    // In use: it cannot be removed.
    expect(html).toMatch(
      /<button[^>]*disabled=""[^>]*aria-label="Remove codeberg"|aria-label="Remove codeberg"[^>]*disabled=""/,
    );
  });

  it('one that is off is "disabled", no error', () => {
    const html = render(
      [host('team', 'bitbucket', { integration: 'B1', error: 'the integration is disabled' })],
      [integration('B1', 'team', { enabled: false, last_test: { ok: true, warnings: ['x'] } })],
    );
    expect(html).toContain('>disabled<');
    expect(html).not.toContain('>error<');
    expect(html).not.toContain('the integration is disabled');
    expect(html).not.toContain('>warning<');
  });
});

describe('the details of a provider row (VM-2789)', () => {
  type Info = Parameters<typeof ProviderDetails>[0]['info'];
  const info: Info = {
    kind: 'gitea',
    ok: true,
    owner: 'dev',
    version: null,
    error: null,
    capabilities: {
      repos: true,
      scoped_tokens: false,
      pull_requests: false,
      branch_protection: true,
      merge: true,
      push_events: true,
    },
  };
  const details = (over: Partial<Info> = {}, props: Partial<Parameters<typeof ProviderDetails>[0]> = {}) =>
    renderToString(
      <ProviderDetails
        info={{ ...info, ...over }}
        checked
        gaps={[]}
        events={null}
        failed={null}
        test={<button type="button">Test</button>}
        {...props}
      />,
    );

  it('a Gitea regular (non-admin) token shows its mode and what is degraded (VM-64)', () => {
    const lost = 'No per-run Gitea tokens: runs cannot clone or push repos of this provider.';
    const html = details({ mode: 'regular', degraded: [lost] });
    expect(html).toContain('regular token');
    expect(html).toContain('Regular mode: the token&#x27;s user is not a Gitea site admin');
    expect(html).toContain(lost);
    expect(html).toContain('Scoped tokens<span class="sr-only">(no)</span>');
    expect(html).toContain('Branch protection<span class="sr-only">(yes)</span>');
    expect(details({ kind: 'forgejo', mode: 'regular', degraded: [lost] })).toContain('is not a Forgejo site admin');
    const admin = details({ mode: 'admin', degraded: [] });
    expect(admin).toContain('admin token');
    expect(admin).not.toContain('Regular mode');
  });

  it('names what the token cannot do (VM-2516)', () => {
    const html = details({}, { gaps: [{ capability: 'merge', missing_scopes: ['write:repository'] } as never] });
    expect(html).toContain('the token cannot merge.');
    expect(html).toContain('Server merges<span class="sr-only">(missing scope)</span>');
  });

  it('says how changes arrive, and never calls an unchecked provider unreachable', () => {
    const html = details(
      { ok: false },
      {
        checked: false,
        events: {
          mode: 'auto',
          active: 'webhook',
          poll_seconds: 300,
          last_poll_at: null,
          next_poll_at: null,
          last_webhook_at: null,
          last_error: null,
          failures: 0,
          rate_limit: null,
        } as never,
      },
    );
    expect(html).toContain('webhooks (they arrive, no polling)');
    expect(html).toContain('not checked yet');
    expect(html).not.toContain('unreachable');
  });
});
