// GitHub App installation tokens as per-run MCP tokens (task VM-1208): App JWT, installation lookup, scoped token with
// read or write permissions, revoke as the token; a personal token alone cannot mint.
import { generateKeyPairSync, verify } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { IntegrationConfig } from '@vibem/shared';
import { GitHubIntegrationAdapter } from './github-adapter.js';
import { ExtensionRegistry } from '@vibem/shared';
import { memoryDb } from '../../test/db.js';
import { appJwt, githubAppProblem, GITHUB_APP_KEY } from './github-app.js';
import type { GitHubProvider } from './github.js';
import { IntegrationService, mcpToggle } from '../integrations/service.js';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

interface Call {
  method: string;
  url: string;
  auth: string;
  body: unknown;
}

function scriptedGitHub(
  opts: {
    installedOn?: 'org' | 'user' | 'none';
    refuse?: number;
    badKey?: boolean;
    expires?: string;
    /** The installation's permissions and events (VM-1420); default: the VM-1159 set, no events. */
    installation?: { permissions: Record<string, string>; events?: string[] };
    /** `X-OAuth-Scopes` of a personal token's `/user` (absent = a fine-grained token). */
    scopes?: string;
  } = {},
) {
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
      return json(201, { token: 'ghs_minted', expires_at: opts.expires ?? '2026-12-08T00:00:00Z' });
    }
    if (method === 'DELETE' && path === '/installation/token') return json(204);
    // App auth (VM-1159): the App, its installation, and calls with the installation token.
    if (path === '/meta') return json(200, {});
    if (path === '/app')
      return opts.badKey
        ? json(401, { message: 'A JSON web token could not be decoded' })
        : json(200, { slug: 'vibem-app' });
    if (path === '/app/installations/77') {
      return json(200, {
        id: 77,
        account: { login: 'acme' },
        permissions: opts.installation?.permissions ?? {
          contents: 'write',
          metadata: 'read',
          pull_requests: 'write',
          issues: 'read',
          administration: 'write',
        },
        ...(opts.installation?.events ? { events: opts.installation.events } : {}),
      });
    }
    if (h.authorization === 'Bearer pat-from-record' && path === '/user') return json(200, { login: 'vibem-bot' });
    if (h.authorization === 'Bearer pat' && path === '/user') {
      return new Response(JSON.stringify({ login: 'vibem-bot' }), {
        status: 200,
        headers: opts.scopes !== undefined ? { 'x-oauth-scopes': opts.scopes } : {},
      });
    }
    if (h.authorization === 'Bearer ghs_minted') {
      if (path === '/users/acme') return json(200, { login: 'acme', type: 'Organization' });
      if (path === '/installation/repositories?per_page=1') return json(200, { total_count: 1, repositories: [] });
      if (method === 'POST' && path === '/orgs/acme/repos') {
        return json(201, {
          name: 'shop',
          full_name: 'acme/shop',
          owner: { login: 'acme' },
          clone_url: 'https://github.com/acme/shop.git',
          ssh_url: 'git@github.com:acme/shop.git',
          html_url: 'https://github.com/acme/shop',
          default_branch: 'main',
          private: true,
        });
      }
    }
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

/** An `app` integration (VM-1159): the App's key is the secret. */
function appCfg(settings: Record<string, unknown> = { owner: 'acme', app_id: '1234' }): IntegrationConfig {
  return {
    id: 'i2',
    name: 'gh-app',
    provider: 'github',
    kinds: ['git', 'tracker', 'registry'],
    url: null,
    settings,
    auth: { method: 'app', username: null, secret: pem, extra: {} },
  } as IntegrationConfig;
}

describe('GitHub App as the auth method (VM-1159)', () => {
  it('needs only app_id and owner beside the key; per-run tokens work from the same App', async () => {
    expect(githubAppProblem({ settings: { owner: 'acme', app_id: '1' }, extra: [], method: 'app' })).toBeNull();
    expect(githubAppProblem({ settings: { owner: 'acme' }, extra: [], method: 'app' })).toMatch(/setting app_id/);
    const g = scriptedGitHub();
    const adapter = new GitHubIntegrationAdapter({ fetch: g.fetch });
    expect(adapter.authMethods).toContain('app');
    expect(
      adapter.runTokens.unavailable({ settings: { owner: 'acme', app_id: '1' }, extra: [], method: 'app' }),
    ).toBeNull();
    const t = await adapter.runTokens.mint(appCfg(), { run_id: 'r', repos: ['app'], write: false, ttl_s: 60 });
    expect(t.token).toBe('ghs_minted');
  });

  it('Test names the App and installation; capabilities follow its permissions; GHCR is not offered', async () => {
    const g = scriptedGitHub();
    const r = await new GitHubIntegrationAdapter({ fetch: g.fetch }).test(appCfg());
    expect(r).toMatchObject({ ok: true, identity: 'vibem-app (App installation 77 on acme)' });
    const by = new Map(r.capabilities.map((c) => [c.name, c]));
    for (const c of [
      'repos.read',
      'repos.create',
      'push',
      'merge',
      'pull_requests',
      'issues.read',
      'branch_protection',
    ])
      expect(by.get(c)?.ok, c).toBe(true);
    expect(by.get('webhooks')?.missing_scopes).toEqual(['repository_hooks: write']);
    expect(by.get('issues.write')?.missing_scopes).toEqual(['issues: write']);
    expect(by.get('registry.push')).toMatchObject({ ok: false, detail: expect.stringMatching(/GHCR/) });
    // No call ever carried the key itself.
    expect(g.calls.every((c) => !c.auth.includes('PRIVATE KEY'))).toBe(true);
  });

  it('a wrong key: Test fails with the reason, health says revoked', async () => {
    const g = scriptedGitHub({ badKey: true, refuse: 401 });
    const adapter = new GitHubIntegrationAdapter({ fetch: g.fetch });
    expect(await adapter.test(appCfg())).toMatchObject({
      ok: false,
      error: expect.stringMatching(/wrong app_id or private key/),
    });
    expect(await adapter.health(appCfg())).toMatchObject({ ok: false, revoked: true });
  });

  it('the git facet uses a cached installation token: clone as x-access-token, repos in the organisation', async () => {
    const g = scriptedGitHub({ expires: '2099-01-01T00:00:00Z' });
    const adapter = new GitHubIntegrationAdapter({ fetch: g.fetch });
    const git = adapter.facets.git(appCfg()) as GitHubProvider;
    expect(await git.gitCredential()).toEqual({ username: 'x-access-token', password: 'ghs_minted' });
    // An installation token lives an hour: nodes push through the master's proxy (VM-1355); a PAT does not expire.
    expect(git.gitCredentialExpires()).toBe(true);
    expect(
      (
        adapter.facets.git({
          ...appCfg(),
          auth: { method: 'token', username: null, secret: 'pat', extra: {} },
        } as IntegrationConfig) as GitHubProvider
      ).gitCredentialExpires(),
    ).toBe(false);
    expect((await git.check()).ok).toBe(true);
    expect((await git.createRepo({ name: 'shop' })).fullName).toBe('acme/shop');
    expect(g.calls.find((c) => c.url.endsWith('/orgs/acme/repos'))?.auth).toBe('Bearer ghs_minted');
    expect(g.calls.some((c) => c.url.endsWith('/user'))).toBe(false);
    // One installation token for all of it.
    expect(g.calls.filter((c) => c.url.endsWith('/access_tokens'))).toHaveLength(1);
  });

  it('a git host built from its integration follows a token and a later App login', async () => {
    const g = scriptedGitHub();
    const fetch: typeof g.fetch = (url, init) =>
      url.endsWith('/user') ? Promise.resolve(new Response('{"login":"octo"}', { status: 200 })) : g.fetch(url, init);
    const registry = new ExtensionRegistry().register('adapter', new GitHubIntegrationAdapter({ fetch }));
    const db = memoryDb();
    try {
      const secrets: Record<string, string> = { GH: 'pat-first' };
      const service = new IntegrationService({
        repos: db.repos,
        registry,
        vault: { get: () => ({}), reveal: (name: string) => secrets[name] } as never,
      });
      const app = appCfg();
      const made = service.create(
        {
          name: 'gh',
          provider: 'github',
          url: 'https://github.com',
          settings: { owner: 'acme' },
          auth: { method: 'token', secret: 'GH' },
        },
        'owner',
      );
      const held = service.integrationGit('gh')!;
      expect(await held.gitCredential?.()).toMatchObject({ password: 'pat-first' });
      // A provider someone holds reads a rotated token.
      secrets.GH = 'pat-rotated';
      expect(await held.gitCredential?.()).toMatchObject({ password: 'pat-rotated' });
      // The row becomes a GitHub App: the next one built mints installation tokens.
      secrets.GH = app.auth.secret!;
      const extra = Object.fromEntries(
        Object.entries(app.auth.extra).map(([k, v]) => {
          secrets[`GH_${k}`] = v;
          return [k, `GH_${k}`];
        }),
      );
      db.repos.integrations.update(made.id, {
        settings: app.settings,
        auth: { method: 'app', secret: 'GH', username: app.auth.username, extra },
      });
      expect(await service.integrationGit('gh')!.gitCredential?.()).toEqual({
        username: 'x-access-token',
        password: 'ghs_minted',
      });
    } finally {
      db.close();
    }
  });
});

describe('GitHub App permissions against what VibeMachine uses (VM-1420)', () => {
  const ALL = {
    metadata: 'read',
    contents: 'write',
    pull_requests: 'write',
    administration: 'write',
    repository_hooks: 'write',
    issues: 'write',
    checks: 'read',
    statuses: 'read',
    actions: 'write',
    workflows: 'write',
    actions_variables: 'write',
    secrets: 'write',
  };
  const EVENTS = ['push', 'pull_request', 'issues', 'status', 'workflow_job', 'workflow_run'];
  const byName = (r: { permissions?: readonly { name: string }[] }) =>
    new Map((r.permissions ?? []).map((p) => [p.name, p]));

  it('all granted: every row ok with its level and feature; the App events subscribed', async () => {
    const g = scriptedGitHub({ installation: { permissions: { ...ALL, contents: 'admin' }, events: EVENTS } });
    const r = await new GitHubIntegrationAdapter({ fetch: g.fetch }).test(appCfg());
    expect(r.permissions?.map((p) => p.name)).toEqual([
      'metadata',
      'contents',
      'pull_requests',
      'administration',
      'repository_hooks',
      'issues',
      'checks',
      'statuses',
      'actions',
      'workflows',
      'actions_variables',
      'secrets',
    ]);
    expect(r.permissions?.every((p) => p.ok)).toBe(true);
    expect(byName(r).get('contents')).toEqual({
      name: 'contents',
      required: 'write',
      granted: 'admin',
      ok: true,
      feature: 'clone, push, merge branches, tags and releases',
    });
    expect(byName(r).get('actions')).toMatchObject({
      required: 'write',
      feature: expect.stringMatching(/CI logs.*ci run/),
    });
    expect(r.app_events?.every((e) => e.subscribed)).toBe(true);
    expect(r.permissions_note).toBeUndefined();
  });

  it('actions missing: marked with no grant; the unsubscribed events are listed', async () => {
    const { actions: _gone, ...rest } = ALL;
    const g = scriptedGitHub({ installation: { permissions: rest, events: ['push', 'status'] } });
    const r = await new GitHubIntegrationAdapter({ fetch: g.fetch }).test(appCfg());
    expect(byName(r).get('actions')).toMatchObject({ granted: null, required: 'write', ok: false });
    // Read only (VM-1470): starting workflows needs write, so it is reported too.
    const ro = scriptedGitHub({ installation: { permissions: { ...ALL, actions: 'read' }, events: EVENTS } });
    const r2 = await new GitHubIntegrationAdapter({ fetch: ro.fetch }).test(appCfg());
    expect(byName(r2).get('actions')).toMatchObject({ granted: 'read', required: 'write', ok: false });
    expect(r.permissions?.filter((p) => !p.ok).map((p) => p.name)).toEqual(['actions']);
    expect(r.app_events?.filter((e) => !e.subscribed).map((e) => e.name)).toEqual([
      'pull_request',
      'issues',
      'workflow_job',
      'workflow_run',
    ]);
  });

  it('contents read-only where write is needed: too low; the git provider test reports the same table', async () => {
    const g = scriptedGitHub({ installation: { permissions: { ...ALL, contents: 'read' } } });
    const adapter = new GitHubIntegrationAdapter({ fetch: g.fetch });
    const r = await adapter.test(appCfg());
    expect(byName(r).get('contents')).toMatchObject({ granted: 'read', required: 'write', ok: false });
    // The provider test (vibem git provider test) uses the same table, git rows only.
    const status = await (adapter.facets.git(appCfg()) as GitHubProvider).check();
    expect(status.ok).toBe(true);
    expect(status.permissions).toEqual(r.permissions);
    expect(status.app_events?.map((e) => e.name)).toEqual(EVENTS);
  });

  it('a tracker-only App skips the git rows; a personal token names its scopes or says it cannot', async () => {
    const g = scriptedGitHub({ installation: { permissions: ALL } });
    const adapter = new GitHubIntegrationAdapter({ fetch: g.fetch });
    const tracker = await adapter.test({ ...appCfg(), kinds: ['tracker'] } as IntegrationConfig);
    expect(tracker.permissions?.map((p) => p.name)).toEqual(['repository_hooks', 'issues']);
    const classic = await new GitHubIntegrationAdapter({
      fetch: scriptedGitHub({ scopes: 'repo, workflow' }).fetch,
    }).test(cfg());
    expect(classic).toMatchObject({ permissions_note: 'classic token scopes: repo, workflow' });
    expect(classic.permissions).toBeUndefined();
    const fine = await new GitHubIntegrationAdapter({ fetch: scriptedGitHub().fetch }).test(cfg());
    expect(fine.permissions_note).toMatch(/^fine-grained token: GitHub does not list/);
    const checked = await new GitHubIntegrationAdapter({ fetch: scriptedGitHub({ scopes: 'repo' }).fetch }).facets
      .git({ ...appCfg(), auth: { method: 'token', username: null, secret: 'pat', extra: {} } } as IntegrationConfig)
      .check();
    expect(checked.permissions_note).toBe('classic token scopes: repo');
  });
});
