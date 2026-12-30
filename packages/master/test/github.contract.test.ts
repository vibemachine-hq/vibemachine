// The `github` integration adapter (task VM-830) on the adapter contract suite (SPEC §17.44.9):
//  - in the normal gate on fixtures (fixtures/integrations/github-*.json). The ones in the tree are synthetic —
//    scripted from GitHub's documented REST answers (API 2022-11-28), since no test token was available — and run
//    through the same recorder and scrubber as real recordings;
//  - live against GitHub with a test account (never the gate):
//      VIBEM_IT_GITHUB_TOKEN=<classic token with every scope> VIBEM_IT_GITHUB_SCOPED_TOKEN=<classic read:user token> \
//      VIBEM_IT_GITHUB_OWNER=<test org> [VIBEM_IT_GITHUB_URL=<GHE web URL>] [VIBEM_FIXTURES_RECORD=1] \
//        pnpm vitest run packages/master/test/github.contract.test.ts
//    which re-records the fixtures with VIBEM_FIXTURES_RECORD=1.
// Scenarios: ok = a classic token with repo, delete_repo, admin:repo_hook and packages scopes, an organisation as
// owner; missing_scopes = a classic `read:user, read:packages` token (no repo); unauthorized = a wrong token;
// unreachable = refused. Plus a fine-grained token (no X-OAuth-Scopes header) outside the shared suite.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { IntegrationConfig } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import type { FetchLike } from '../src/git/fetch.js';
import { GitHubIntegrationAdapter } from '../src/git/github-adapter.js';
import { recording, recordingFetch, replayFetch } from './http-fixtures.js';
import { contractConfig, describeIntegrationAdapterContract, type ContractScenario } from './integration-contract.js';

const FIXTURES = join(import.meta.dirname, 'fixtures', 'integrations');
const fixture = (scenario: string) => join(FIXTURES, `github-${scenario}.json`);
const RECORDED = ['ok', 'missing_scopes', 'unauthorized', 'fine_grained'] as const;

const refused: FetchLike = () =>
  Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }));

const adapterKinds = { name: 'github', kinds: ['git', 'registry', 'tracker'] as const };

function config(url: string, token: string, owner: string | null): IntegrationConfig {
  return contractConfig(adapterKinds, token, { url, settings: owner ? { owner } : {} });
}

/** The scenario's missing capability: a token without `repo` cannot push. */
const MISSING = { capability: 'push', scopes: ['repo'] };

// ── replay (normal gate) ───────────────────────────────────────────────────

const REPLAY_URL = 'https://github.com';
const REPLAY_API = 'https://api.github.com';
const REPLAY_OWNER = 'vibem-it';
const REPLAY_TOKENS: Record<(typeof RECORDED)[number], string> = {
  ok: 'replay-admin-token-not-real', // secret-scan: allow (fake)
  missing_scopes: 'replay-scoped-token-not-real', // secret-scan: allow (fake)
  unauthorized: 'wrong-token-not-real', // secret-scan: allow (fake)
  fine_grained: 'replay-fine-grained-not-real', // secret-scan: allow (fake)
};

const replayed = (scenario: (typeof RECORDED)[number]) => {
  const token = REPLAY_TOKENS[scenario];
  const replay = replayFetch(fixture(scenario), { secrets: { token }, baseUrl: REPLAY_API });
  return { token, replay, adapter: new GitHubIntegrationAdapter({ fetch: replay.fetch }) };
};

describeIntegrationAdapterContract('github on GitHub fixtures', {
  setup(scenario: ContractScenario) {
    if (scenario === 'unreachable') {
      return {
        adapter: new GitHubIntegrationAdapter({ fetch: refused }),
        config: config(REPLAY_URL, REPLAY_TOKENS.ok, REPLAY_OWNER),
      };
    }
    const { token, replay, adapter } = replayed(scenario);
    return {
      adapter,
      config: config(REPLAY_URL, token, scenario === 'ok' ? REPLAY_OWNER : null),
      ...(scenario === 'missing_scopes' ? { missing: MISSING } : {}),
      done: replay.done,
    };
  },
});

describe('github adapter on fixtures (VM-830)', () => {
  it('the fixtures hold no credential or address', () => {
    for (const s of RECORDED) {
      const text = readFileSync(fixture(s), 'utf8');
      expect(text).toContain('{{base}}');
      expect(text).not.toMatch(/authorization|set-cookie|ghp_|github_pat_|\b172\.\d+\.\d+\.\d+/i);
    }
  });

  it('ok: every capability but per-run tokens and machine accounts, which GitHub never has', async () => {
    const { adapter, token } = replayed('ok');
    const r = await adapter.test(config(REPLAY_URL, token, REPLAY_OWNER));
    expect(r).toMatchObject({ ok: true, reachable: true, identity: 'vibem-smoke', version: null });
    const notOk = r.capabilities.filter((c) => !c.ok).map((c) => c.name);
    expect(notOk).toEqual(['scoped_tokens', 'machine_account']);
    expect(r.capabilities.find((c) => c.name === 'scoped_tokens')?.detail).toMatch(/no repo-scoped tokens/);
  });

  it('missing_scopes: repo work names repo, packages read works, push/delete of packages name their scopes', async () => {
    const { adapter, token } = replayed('missing_scopes');
    const r = await adapter.test(config(REPLAY_URL, token, null));
    const by = new Map(r.capabilities.map((c) => [c.name, c]));
    for (const c of ['repos.read', 'push', 'merge', 'pull_requests', 'issues.read', 'branch_protection'])
      expect(by.get(c)?.missing_scopes, c).toEqual(['repo']);
    expect(by.get('webhooks')?.missing_scopes).toEqual(['admin:repo_hook']);
    expect(by.get('repos.delete')?.missing_scopes).toEqual(['delete_repo']);
    expect(by.get('registry.pull')?.ok).toBe(true);
    expect(by.get('registry.push')?.missing_scopes).toEqual(['write:packages']);
    expect(by.get('registry.delete')?.missing_scopes).toEqual(['delete:packages']);
  });

  it('unauthorized: GitHub rejected the token, health marks it revoked', async () => {
    const { adapter, token } = replayed('unauthorized');
    const cfg = config(REPLAY_URL, token, null);
    expect(await adapter.test(cfg)).toMatchObject({ ok: false, reachable: true, error: /^GitHub rejected the token/ });
  });

  it('fine-grained: repos read is probed, the rest is available with a note; the identity says so', async () => {
    const { adapter, token, replay } = replayed('fine_grained');
    const cfg = config(REPLAY_URL, token, null);
    const r = await adapter.test(cfg);
    expect(r).toMatchObject({ ok: true, identity: 'vibem-smoke (fine-grained token)' });
    const by = new Map(r.capabilities.map((c) => [c.name, c]));
    expect(by.get('repos.read')).toMatchObject({ ok: true, detail: null });
    expect(by.get('push')).toMatchObject({ ok: true, detail: expect.stringMatching(/fine-grained token/) });
    expect(by.get('scoped_tokens')?.ok).toBe(false);
    await adapter.health(cfg);
    await adapter.detect(cfg);
    replay.done();
  });
});

it('names the permissions a fine-grained token lacks, without creating anything (VM-3117)', async () => {
  const denied = { message: 'Resource not accessible by personal access token' };
  const posts: string[] = [];
  const fetch: FetchLike = (url, init) => {
    const path = String(url).replace(REPLAY_API, '');
    const answer = (status: number, body: unknown) => Promise.resolve(new Response(JSON.stringify(body), { status }));
    if (init?.method === 'POST') {
      posts.push(`${path} ${String(init.body)}`);
      return path === '/user/repos' || path.endsWith('/pulls') ? answer(403, denied) : answer(422, { message: 'x' });
    }
    if (path === '/user') return answer(200, { login: 'me' });
    if (path.startsWith('/user/repos')) return answer(200, [{ name: 'app', owner: { login: 'me' } }]);
    return path.includes('/hooks') ? answer(403, denied) : answer(200, {});
  };
  const r = await new GitHubIntegrationAdapter({ fetch }).test(config(REPLAY_URL, REPLAY_TOKENS.fine_grained, null));
  const missing = Object.fromEntries(r.capabilities.filter((c) => !c.ok).map((c) => [c.name, c.missing_scopes]));
  expect(missing).toMatchObject({
    'repos.create': ['Administration: write (or Repository creation: write)'],
    pull_requests: ['Pull requests: write'],
    webhooks: ['Webhooks: write'],
  });
  expect(r.capabilities.find((c) => c.name === 'push')).toMatchObject({ ok: true, detail: null });
  expect(posts.every((p) => p.endsWith(' {}'))).toBe(true);
});

describe('github adapter: Enterprise Server and owners (VM-830)', () => {
  const scripted = (answers: Record<string, [number, unknown]>) => {
    const urls: string[] = [];
    const fetch: FetchLike = (url) => {
      urls.push(url);
      const [status, body] = answers[new URL(url).pathname] ?? [404, { message: 'Not Found' }];
      return Promise.resolve(
        new Response(JSON.stringify(body), {
          status,
          headers: { 'content-type': 'application/json', 'x-oauth-scopes': 'repo' },
        }),
      );
    };
    return { fetch, urls };
  };

  it('talks to <url>/api/v3 on Enterprise Server and reports its version', async () => {
    const s = scripted({
      '/api/v3/meta': [200, { installed_version: '3.15.2' }],
      '/api/v3/user': [200, { login: 'ann' }],
    });
    const r = await new GitHubIntegrationAdapter({ fetch: s.fetch }).test(
      config('https://ghe.example.com', 'ghe-token-not-real', null),
    );
    expect(r).toMatchObject({ ok: true, version: '3.15.2', identity: 'ann' });
    expect(s.urls[0]).toBe('https://ghe.example.com/api/v3/meta');
  });

  it('refuses an unknown owner and another user as owner', async () => {
    const s = scripted({
      '/meta': [200, {}],
      '/user': [200, { login: 'ann' }],
      '/users/bob': [200, { login: 'bob', type: 'User' }],
    });
    const adapter = new GitHubIntegrationAdapter({ fetch: s.fetch });
    expect((await adapter.test(config(REPLAY_URL, 't-not-real', 'ghost'))).error).toBe(
      'GitHub owner "ghost" does not exist',
    );
    expect((await adapter.test(config(REPLAY_URL, 't-not-real', 'bob'))).error).toMatch(/bob is another user/);
    expect((await adapter.test(config(REPLAY_URL, 't-not-real', 'ANN'))).ok).toBe(true);
  });
});

// ── live against GitHub with a test account ──────────────────────────────────

const LIVE_TOKEN = process.env.VIBEM_IT_GITHUB_TOKEN; // secret-scan: allow (env reference)
const LIVE_SCOPED = process.env.VIBEM_IT_GITHUB_SCOPED_TOKEN;
if (LIVE_TOKEN && LIVE_SCOPED) {
  const url = process.env.VIBEM_IT_GITHUB_URL ?? REPLAY_URL;
  const api = url === REPLAY_URL ? REPLAY_API : `${url.replace(/\/+$/, '')}/api/v3`;
  const owner = process.env.VIBEM_IT_GITHUB_OWNER ?? null;
  describeIntegrationAdapterContract('github live (test account)', {
    setup(scenario: ContractScenario) {
      if (scenario === 'unreachable') {
        return { adapter: new GitHubIntegrationAdapter({ fetch: refused }), config: config(url, LIVE_TOKEN, owner) };
      }
      const token =
        scenario === 'ok' ? LIVE_TOKEN : scenario === 'missing_scopes' ? LIVE_SCOPED : 'wrong-token-not-real';
      const rec = recordingFetch((u, init) => fetch(u, init), {
        secrets: { token },
        baseUrl: api,
        source: `github (${url === REPLAY_URL ? 'github.com' : 'GitHub Enterprise Server'}, test account)`,
      });
      return {
        adapter: new GitHubIntegrationAdapter({ fetch: rec.fetch }),
        config: config(url, token, scenario === 'ok' ? owner : null),
        ...(scenario === 'missing_scopes' ? { missing: MISSING } : {}),
        done: () => {
          if (recording()) rec.save(fixture(scenario));
        },
      };
    },
  });
}

// ── GitHub App auth (VM-1159) on a fixture ───────────────────────────────────

describe('github adapter with GitHub App auth on fixtures (VM-1159)', () => {
  it('Test names the App installation; capabilities from its permissions; health and detect reuse it', async () => {
    const { generateKeyPairSync } = await import('node:crypto');
    const pem = generateKeyPairSync('rsa', { modulusLength: 2048 })
      .privateKey.export({ type: 'pkcs8', format: 'pem' })
      .toString();
    const replay = replayFetch(fixture('app'), {
      secrets: { token: 'ghs-replayed-installation-token-not-real' }, // secret-scan: allow (fake)
      baseUrl: REPLAY_API,
    });
    const adapter = new GitHubIntegrationAdapter({ fetch: replay.fetch });
    const cfg = contractConfig(adapterKinds, pem, {
      url: REPLAY_URL,
      settings: { owner: REPLAY_OWNER, app_id: '424242' },
      auth: { method: 'app' },
    });
    const r = await adapter.test(cfg);
    expect(r).toMatchObject({ ok: true, identity: 'vibem-it-app (App installation 5550001 on vibem-it)' });
    expect(r.capabilities.filter((c) => !c.ok).map((c) => c.name)).toEqual([
      'scoped_tokens',
      'machine_account',
      'registry.pull',
      'registry.push',
      'registry.delete',
      'registry.catalog',
    ]);
    expect(await adapter.health(cfg)).toMatchObject({ ok: true });
    expect((await adapter.detect(cfg)).find((c) => c.name === 'webhooks')?.ok).toBe(true);
    // The git facet clones with the (cached) installation token, never the key.
    const cred = (await (adapter.facets.git(cfg) as { gitCredential(): Promise<unknown> }).gitCredential()) as {
      username: string;
      password: string;
    };
    expect(cred.username).toBe('x-access-token');
    expect(cred.password).toBeTruthy();
    expect(cred.password).not.toContain('PRIVATE KEY');
    replay.done();
    const text = readFileSync(fixture('app'), 'utf8');
    expect(text).not.toMatch(/PRIVATE KEY|ghs_|authorization/i);
  });
});
