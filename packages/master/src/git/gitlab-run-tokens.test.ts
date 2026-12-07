// Per-run tokens on GitLab (task VM-1206) against a scripted REST API v4 (GitLab's documented project access token
// answers): a project access token on the run project's first repo, read_api at Reporter or api at Developer, expiring
// the day after the wanted lifetime, revoked by its `<project>:<token>` ref; a 404 on revoke counts as gone.
import type { IntegrationConfig } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import type { FetchLike } from './fetch.js';
import { GitLabIntegrationAdapter } from './gitlab-adapter.js';

const TOKEN = 'fake-gitlab-admin-token'; // secret-scan: allow (fake)
const MINTED = 'fake-minted-project-token'; // secret-scan: allow (fake)

type Call = { method: string; path: string; headers: Record<string, string>; body: unknown };

function scripted(handlers: Record<string, (c: Call) => [number, unknown?]>) {
  const calls: Call[] = [];
  const fetchFn: FetchLike = async (url, init) => {
    const u = new URL(url);
    const call: Call = {
      method: init.method ?? 'GET',
      path: u.pathname,
      headers: init.headers as Record<string, string>,
      body: init.body ? JSON.parse(init.body as string) : undefined,
    };
    calls.push(call);
    const h = handlers[`${call.method} ${u.pathname}`];
    const [status, body] = h ? h(call) : [404, { message: '404 Not Found' }];
    return new Response(body === undefined || status === 204 ? null : JSON.stringify(body), { status });
  };
  return { calls, fetchFn };
}

const cfg: IntegrationConfig = {
  id: '01JINT',
  name: 'lab',
  provider: 'gitlab',
  kinds: ['git'],
  url: 'https://gitlab.example.com',
  auth: { method: 'token', secret: TOKEN, username: null, extra: {} },
  settings: { owner: 'acme/team' },
} as IntegrationConfig;

const api = {
  'GET /api/v4/namespaces/acme%2Fteam': () =>
    [200, { id: 7, full_path: 'acme/team', kind: 'group' }] as [number, unknown],
  'GET /api/v4/projects/acme%2Fteam%2Fshop-app': () => [200, { id: 42, path: 'shop-app' }] as [number, unknown],
};

describe('GitLab per-run tokens (VM-1206)', () => {
  it('mints a read-only project access token on the first repo, expiring by day', async () => {
    const { calls, fetchFn } = scripted({
      ...api,
      'POST /api/v4/projects/42/access_tokens': (c) => [
        201,
        {
          id: 913,
          name: (c.body as { name: string }).name,
          token: MINTED,
          expires_at: '2026-12-09',
          scopes: ['read_api'],
        },
      ],
    });
    const adapter = new GitLabIntegrationAdapter({ fetch: fetchFn });
    const t = await adapter.runTokens.mint(cfg, {
      run_id: '01JRUNABC',
      repos: ['shop-app', 'shop-docs'],
      write: false,
      ttl_s: 7200,
    });
    expect(t).toEqual({ token: MINTED, ref: '42:913', expires_at: '2026-12-09T00:00:00Z' });
    const post = calls.find((c) => c.method === 'POST')!;
    expect(post.headers['private-token']).toBe(TOKEN);
    const body = post.body as { name: string; scopes: string[]; access_level: number; expires_at: string };
    expect(body).toMatchObject({ name: 'vibem-run-01jrunabc', scopes: ['read_api'], access_level: 20 });
    // The day after now + 2 h (UTC).
    const end = new Date(Date.now() + 7200 * 1000);
    const day = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate() + 1));
    expect(body.expires_at).toBe(day.toISOString().slice(0, 10));
  });

  it('writes get api at Developer', async () => {
    const { calls, fetchFn } = scripted({
      ...api,
      'POST /api/v4/projects/42/access_tokens': () => [201, { id: 1, token: MINTED, expires_at: '2026-12-09' }],
    });
    await new GitLabIntegrationAdapter({ fetch: fetchFn }).runTokens.mint(cfg, {
      run_id: 'R',
      repos: ['shop-app'],
      write: true,
      ttl_s: 600,
    });
    expect(calls.find((c) => c.method === 'POST')!.body).toMatchObject({ scopes: ['api'], access_level: 30 });
  });

  it('refusals and missing repos say why, without the token', async () => {
    const forbidden = scripted({
      ...api,
      'POST /api/v4/projects/42/access_tokens': () => [403, { message: '403 Forbidden' }],
    });
    const err = await new GitLabIntegrationAdapter({ fetch: forbidden.fetchFn }).runTokens
      .mint(cfg, { run_id: 'R', repos: ['shop-app'], write: false, ttl_s: 600 })
      .catch((e: Error) => e);
    expect(String(err)).toMatch(/Maintainer and api/);
    expect(String(err)).not.toContain(TOKEN);
    await expect(
      new GitLabIntegrationAdapter({ fetch: forbidden.fetchFn }).runTokens.mint(cfg, {
        run_id: 'R',
        repos: [],
        write: false,
        ttl_s: 600,
      }),
    ).rejects.toThrow(/no repo/);
    await expect(
      new GitLabIntegrationAdapter({ fetch: forbidden.fetchFn }).runTokens.mint(cfg, {
        run_id: 'R',
        repos: ['missing'],
        write: false,
        ttl_s: 600,
      }),
    ).rejects.toThrow(/does not exist/);
  });

  it('revokes by ref; a token GitLab no longer has counts as revoked', async () => {
    const { calls, fetchFn } = scripted({
      'DELETE /api/v4/projects/42/access_tokens/913': () => [204],
      'DELETE /api/v4/projects/42/access_tokens/914': () => [404, { message: '404 Not Found' }],
    });
    const adapter = new GitLabIntegrationAdapter({ fetch: fetchFn });
    await adapter.runTokens.revoke(cfg, '42:913');
    await adapter.runTokens.revoke(cfg, '42:914');
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'DELETE /api/v4/projects/42/access_tokens/913',
      'DELETE /api/v4/projects/42/access_tokens/914',
    ]);
    await expect(adapter.runTokens.revoke(cfg, 'junk')).rejects.toThrow(/not a GitLab project token ref/);
  });
});
