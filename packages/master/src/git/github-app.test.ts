// GitHub App installation tokens as per-run MCP tokens (task VM-1208): App JWT, installation lookup, scoped token with
// read or write permissions, revoke as the token; a personal token alone cannot mint.
import { generateKeyPairSync, verify } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { IntegrationConfig } from '@vibem/shared';
import { GitHubIntegrationAdapter } from './github-adapter.js';
import { appJwt, githubAppProblem, GITHUB_APP_KEY } from './github-app.js';
import { mcpToggle } from '../integrations/service.js';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

interface Call {
  method: string;
  url: string;
  auth: string;
  body: unknown;
}

function scriptedGitHub(opts: { installedOn?: 'org' | 'user' | 'none'; refuse?: number } = {}) {
  const calls: Call[] = [];
  const fetch = async (url: string, init: RequestInit): Promise<Response> => {
    const method = init.method ?? 'GET';
    const h = init.headers as Record<string, string>;
    calls.push({
      method,
      url,
      auth: h.authorization ?? '',
      body: init.body ? JSON.parse(init.body as string) : undefined,
    });
    const json = (status: number, body?: unknown) =>
      new Response(body === undefined ? null : JSON.stringify(body), { status });
    const path = url.replace(/^https:\/\/[^/]+(\/api\/v3)?/, '');
    const on = opts.installedOn ?? 'org';
    if (path === '/orgs/acme/installation')
      return on === 'org' ? json(200, { id: 77 }) : json(404, { message: 'Not Found' });
    if (path === '/users/acme/installation')
      return on === 'user' ? json(200, { id: 78 }) : json(404, { message: 'Not Found' });
    if (method === 'POST' && /^\/app\/installations\/\d+\/access_tokens$/.test(path)) {
      if (opts.refuse) return json(opts.refuse, { message: 'Resource not accessible by integration' });
      return json(201, { token: 'ghs_minted', expires_at: '2026-12-08T00:00:00Z' });
    }
    if (method === 'DELETE' && path === '/installation/token') return json(204);
    return json(500, { message: `unscripted ${method} ${path}` });
  };
  return { calls, fetch };
}

function cfg(settings: Record<string, unknown> = { owner: 'acme', app_id: '1234' }, url: string | null = null) {
  return {
    id: 'i1',
    name: 'github',
    provider: 'github',
    kinds: ['git'],
    url,
    settings,
    auth: { method: 'token', username: null, secret: 'pat', extra: { [GITHUB_APP_KEY]: pem } },
  } as IntegrationConfig;
}

describe('GitHub App per-run tokens (VM-1208)', () => {
  it('signs an RS256 App JWT valid for 9 minutes', () => {
    const jwt = appJwt('1234', pem, 1_700_000_000_000);
    const [head, body, sig] = jwt.split('.') as [string, string, string];
    expect(JSON.parse(Buffer.from(head, 'base64url').toString())).toEqual({ alg: 'RS256', typ: 'JWT' });
    expect(JSON.parse(Buffer.from(body, 'base64url').toString())).toEqual({
      iat: 1_700_000_000 - 60,
      exp: 1_700_000_000 + 540,
      iss: '1234',
    });
    expect(verify('RSA-SHA256', Buffer.from(`${head}.${body}`), publicKey, Buffer.from(sig, 'base64url'))).toBe(true);
    expect(() => appJwt('1', 'not a key', 0)).toThrow(/not a PEM private key/);
  });

  it('mints a read token on the org installation for the run repos and revokes it as the token', async () => {
    const g = scriptedGitHub();
    const adapter = new GitHubIntegrationAdapter({ fetch: g.fetch });
    const t = await adapter.runTokens.mint(cfg(), { run_id: 'r1', repos: ['app', 'lib'], write: false, ttl_s: 7200 });
    expect(t.token).toBe('ghs_minted');
    expect(t.expires_at).toBe('2026-12-08T00:00:00Z');
    expect(t.ref).not.toContain('ghs_');
    const post = g.calls.find((c) => c.method === 'POST')!;
    expect(post.url).toBe('https://api.github.com/app/installations/77/access_tokens');
    expect(post.auth).toMatch(/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
    expect(post.body).toEqual({
      repositories: ['app', 'lib'],
      permissions: { contents: 'read', issues: 'read', pull_requests: 'read', metadata: 'read' },
    });
    await adapter.runTokens.revoke(cfg(), t.ref);
    const del = g.calls.find((c) => c.method === 'DELETE')!;
    expect(del.url).toBe('https://api.github.com/installation/token');
    expect(del.auth).toBe('Bearer ghs_minted');
    // Unknown ref (a master restart): nothing to call, it expires within the hour.
    await adapter.runTokens.revoke(cfg(), 'gh-app-77-gone');
    expect(g.calls.filter((c) => c.method === 'DELETE')).toHaveLength(1);
  });

  it('write permissions with writes, a user installation, a set installation id and Enterprise Server', async () => {
    const g = scriptedGitHub({ installedOn: 'user' });
    const adapter = new GitHubIntegrationAdapter({ fetch: g.fetch });
    await adapter.runTokens.mint(cfg(), { run_id: 'r1', repos: ['app'], write: true, ttl_s: 60 });
    const post = g.calls.find((c) => c.method === 'POST')!;
    expect(post.url).toContain('/app/installations/78/');
    expect((post.body as { permissions: Record<string, string> }).permissions.contents).toBe('write');

    const g2 = scriptedGitHub({ installedOn: 'none' });
    const set = new GitHubIntegrationAdapter({ fetch: g2.fetch });
    await set.runTokens.mint(cfg({ app_id: 5, app_installation_id: 99 }, 'https://ghe.example.com'), {
      run_id: 'r1',
      repos: ['app'],
      write: false,
      ttl_s: 60,
    });
    expect(g2.calls.map((c) => c.url)).toEqual(['https://ghe.example.com/api/v3/app/installations/99/access_tokens']);
  });

  it('clear errors: not installed, refused, no repos', async () => {
    const none = new GitHubIntegrationAdapter({ fetch: scriptedGitHub({ installedOn: 'none' }).fetch });
    await expect(none.runTokens.mint(cfg(), { run_id: 'r', repos: ['a'], write: false, ttl_s: 60 })).rejects.toThrow(
      /not installed on acme/,
    );
    const refused = new GitHubIntegrationAdapter({ fetch: scriptedGitHub({ refuse: 422 }).fetch });
    await expect(refused.runTokens.mint(cfg(), { run_id: 'r', repos: ['a'], write: false, ttl_s: 60 })).rejects.toThrow(
      /refused an installation token \(422/,
    );
    await expect(none.runTokens.mint(cfg(), { run_id: 'r', repos: [], write: false, ttl_s: 60 })).rejects.toThrow(
      /no repo/,
    );
  });

  it('a personal token alone cannot mint: the container form is refused with what is missing', () => {
    expect(githubAppProblem({ settings: { owner: 'acme' }, extra: [] })).toMatch(
      /personal token cannot mint.*app_id.*app_private_key/,
    );
    expect(githubAppProblem({ settings: { owner: 'acme', app_id: '1' }, extra: [GITHUB_APP_KEY] })).toBeNull();
    const server = { transport: 'container', command: 'github-mcp-server', args: ['stdio'] };
    const problem = githubAppProblem({ settings: { owner: 'acme' }, extra: [] });
    try {
      mcpToggle(
        { enabled: true, server, confirm_token_in_runs: true } as never,
        { enabled: false },
        { canMint: true, mintProblem: problem, actor: 'owner', at: '2026-12-07T00:00:00Z' },
      );
      expect.unreachable();
    } catch (err) {
      expect((err as { details?: { reason?: string } }).details?.reason).toBe('run_tokens_unsupported');
    }
    expect(
      mcpToggle(
        { enabled: true, server, confirm_token_in_runs: true } as never,
        { enabled: false },
        { canMint: true, mintProblem: null, actor: 'owner', at: '2026-12-07T00:00:00Z' },
      ).enabled,
    ).toBe(true);
  });
});
