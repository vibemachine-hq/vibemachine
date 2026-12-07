// The Gitea/Forgejo per-run MCP token minter (task VM-1207): one machine account per run, a collaborator on the run's
// repos with read or write, a token with the matching scopes; the revoke deletes the account.
import { describe, expect, it } from 'vitest';
import type { IntegrationConfig } from '@vibem/shared';
import { GiteaIntegrationAdapter, runTokenPrincipal } from './gitea-adapter.js';
import { ForgejoIntegrationAdapter } from './forgejo-adapter.js';
import { machineUsername } from './naming.js';

interface Call {
  method: string;
  path: string;
  body: unknown;
  auth: string;
}

function scriptedGitea(opts: { admin?: boolean; accountGone?: boolean } = {}) {
  const calls: Call[] = [];
  const fetch = async (url: string, init: RequestInit): Promise<Response> => {
    const path = url.replace('https://gitea.example.com/api/v1', '');
    const method = init.method ?? 'GET';
    const headers = init.headers as Record<string, string>;
    calls.push({
      method,
      path,
      body: init.body ? JSON.parse(init.body as string) : undefined,
      auth: headers.authorization ?? '',
    });
    const json = (status: number, body: unknown) =>
      new Response(body === undefined ? null : JSON.stringify(body), { status });
    if (path === '/user') return json(200, { login: 'vibem-admin', is_admin: opts.admin !== false });
    if (path === '/orgs/acme') return json(200, { username: 'acme' });
    if (method === 'POST' && path === '/admin/users') return json(201, {});
    if (method === 'PUT' && path.includes('/collaborators/')) return json(204, undefined);
    if (method === 'GET' && path.startsWith('/user/repos')) return json(200, []);
    if (method === 'GET' && /^\/users\/[^/]+\/tokens$/.test(path)) return json(200, []);
    if (method === 'POST' && /^\/users\/[^/]+\/tokens$/.test(path)) return json(201, { sha1: 'minted-secret' });
    if (method === 'DELETE' && path.startsWith('/admin/users/')) return json(opts.accountGone ? 404 : 204, undefined);
    if (method === 'GET' && path.startsWith('/users/')) return json(opts.accountGone ? 404 : 200, {});
    return json(500, { message: `unscripted ${method} ${path}` });
  };
  return { calls, fetch };
}

const cfg: IntegrationConfig = {
  name: 'gitea',
  url: 'https://gitea.example.com',
  settings: { owner: 'acme' },
  auth: { method: 'token', secret: 'admin-token' },
} as unknown as IntegrationConfig;

describe('Gitea per-run MCP tokens (VM-1207)', () => {
  it('mints a read token for a per-run machine account on the run repos', async () => {
    const g = scriptedGitea();
    const adapter = new GiteaIntegrationAdapter({ fetch: g.fetch });
    const t = await adapter.runTokens.mint(cfg, {
      run_id: '01RUNABC',
      repos: ['app', 'lib'],
      write: false,
      ttl_s: 3600,
    });
    expect(t).toEqual({ token: 'minted-secret', ref: 'mcp-01runabc', expires_at: null });
    const user = machineUsername(runTokenPrincipal('01RUNABC'));
    const collab = g.calls.filter((c) => c.method === 'PUT');
    expect(collab.map((c) => c.path)).toEqual([
      `/repos/acme/app/collaborators/${user}`,
      `/repos/acme/lib/collaborators/${user}`,
    ]);
    expect(collab.every((c) => (c.body as { permission: string }).permission === 'read')).toBe(true);
    const created = g.calls.find((c) => c.method === 'POST' && c.path === `/users/${user}/tokens`)!;
    expect(created.auth.startsWith('Basic ')).toBe(true);
    const scopes = (created.body as { scopes: string[] }).scopes;
    expect(scopes.some((s) => s.startsWith('write:'))).toBe(false);
  });

  it('mints write access and write scopes when the run may write', async () => {
    const g = scriptedGitea();
    const adapter = new GiteaIntegrationAdapter({ fetch: g.fetch });
    await adapter.runTokens.mint(cfg, { run_id: 'r1', repos: ['app'], write: true, ttl_s: 3600 });
    const collab = g.calls.find((c) => c.method === 'PUT')!;
    expect((collab.body as { permission: string }).permission).toBe('write');
    const created = g.calls.find((c) => c.method === 'POST' && c.path.endsWith('/tokens'))!;
    expect((created.body as { scopes: string[] }).scopes.some((s) => s.startsWith('write:'))).toBe(true);
  });

  it('refuses without repos and without a site-admin token', async () => {
    const adapter = new GiteaIntegrationAdapter({ fetch: scriptedGitea().fetch });
    await expect(adapter.runTokens.mint(cfg, { run_id: 'r1', repos: [], write: false, ttl_s: 60 })).rejects.toThrow(
      /no repo/,
    );
    const regular = new GiteaIntegrationAdapter({ fetch: scriptedGitea({ admin: false }).fetch });
    await expect(
      regular.runTokens.mint(cfg, { run_id: 'r1', repos: ['app'], write: false, ttl_s: 60 }),
    ).rejects.toThrow(/site-admin/);
  });

  it('revokes by deleting the account; gone already is fine, a regular token is an error', async () => {
    const g = scriptedGitea();
    await new GiteaIntegrationAdapter({ fetch: g.fetch }).runTokens.revoke(cfg, 'mcp-r1');
    expect(
      g.calls.some(
        (c) => c.method === 'DELETE' && c.path.startsWith(`/admin/users/${machineUsername('mcp-r1')}?purge=true`),
      ),
    ).toBe(true);
    await expect(
      new GiteaIntegrationAdapter({ fetch: scriptedGitea({ accountGone: true }).fetch }).runTokens.revoke(
        cfg,
        'mcp-r1',
      ),
    ).resolves.toBeUndefined();
    await expect(
      new GiteaIntegrationAdapter({ fetch: scriptedGitea({ admin: false }).fetch }).runTokens.revoke(cfg, 'mcp-r1'),
    ).rejects.toThrow(/site-admin/);
  });

  it('Forgejo inherits the minter', async () => {
    const g = scriptedGitea();
    const t = await new ForgejoIntegrationAdapter({ fetch: g.fetch }).runTokens.mint(cfg, {
      run_id: 'r2',
      repos: ['app'],
      write: false,
      ttl_s: 60,
    });
    expect(t.ref).toBe('mcp-r2');
  });
});
