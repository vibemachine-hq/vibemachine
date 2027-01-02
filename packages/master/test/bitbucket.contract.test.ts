// The `bitbucket` integration adapter (task VM-1160) on the adapter contract suite (SPEC §17.44.9):
//  - in the normal gate on fixtures (fixtures/integrations/bitbucket-*.json). The ones in the tree are synthetic —
//    scripted from Bitbucket Cloud's documented REST API 2.0 answers, since no test workspace was available — and run
//    through the same recorder and scrubber as real recordings;
//  - live against Bitbucket Cloud with a test account (never the gate):
//      VIBEM_IT_BITBUCKET_USER=<account name> VIBEM_IT_BITBUCKET_TOKEN=<app password, every repo/PR/webhook scope> \
//      VIBEM_IT_BITBUCKET_SCOPED_TOKEN=<app password with repository read only> VIBEM_IT_BITBUCKET_WORKSPACE=<ws> \
//      [VIBEM_FIXTURES_RECORD=1] pnpm vitest run packages/master/test/bitbucket.contract.test.ts
//    which re-records the fixtures with VIBEM_FIXTURES_RECORD=1.
// Scenarios: ok = a user credential with repository:admin/delete/write, pullrequest:write and webhook; missing_scopes = one
// with `repository` (read) only; unauthorized = a wrong token; unreachable = refused. Plus a workspace access token
// (Bearer, no account) outside the shared suite.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { IntegrationConfig } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { BitbucketIntegrationAdapter } from '../src/git/bitbucket-adapter.js';
import { BITBUCKET_API } from '../src/git/bitbucket.js';
import type { FetchLike } from '../src/git/fetch.js';
import { recording, recordingFetch, replayFetch } from './http-fixtures.js';
import { contractConfig, describeIntegrationAdapterContract, type ContractScenario } from './integration-contract.js';
import { CI_SECRET_VALUES, describeRepoSettingsContract, type HostSettings } from './repo-settings-contract.js';

const FIXTURES = join(import.meta.dirname, 'fixtures', 'integrations');
const fixture = (scenario: string) => join(FIXTURES, `bitbucket-${scenario}.json`);
const RECORDED = ['ok', 'missing_scopes', 'unauthorized', 'access_token'] as const;

const refused: FetchLike = () =>
  Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }));

const URL_ = 'https://bitbucket.org';
const REPLAY_USER = 'vibem-smoke';
const REPLAY_WS = 'vibem-it';

function config(token: string, workspace: string, user: string | null): IntegrationConfig {
  return contractConfig({ name: 'bitbucket', kinds: ['git'] }, token, {
    url: URL_,
    settings: { owner: workspace },
    auth: user ? { method: 'basic', username: user } : {},
  });
}

/** The scenario's missing capability: a read-only credential cannot push. */
const MISSING = { capability: 'push', scopes: ['repository:write'] };

// ── replay (normal gate) ───────────────────────────────────────────────────

const REPLAY_TOKENS: Record<(typeof RECORDED)[number], string> = {
  ok: 'replay-api-token-not-real', // secret-scan: allow (fake)
  missing_scopes: 'replay-scoped-token-not-real', // secret-scan: allow (fake)
  unauthorized: 'wrong-token-not-real', // secret-scan: allow (fake)
  access_token: 'replay-access-token-not-real', // secret-scan: allow (fake)
};

const replayed = (scenario: (typeof RECORDED)[number]) => {
  const token = REPLAY_TOKENS[scenario];
  const replay = replayFetch(fixture(scenario), { secrets: { token }, baseUrl: BITBUCKET_API });
  return { token, replay, adapter: new BitbucketIntegrationAdapter({ fetch: replay.fetch }) };
};

describeIntegrationAdapterContract('bitbucket on Bitbucket Cloud fixtures', {
  setup(scenario: ContractScenario) {
    if (scenario === 'unreachable') {
      return {
        adapter: new BitbucketIntegrationAdapter({ fetch: refused }),
        config: config(REPLAY_TOKENS.ok, REPLAY_WS, REPLAY_USER),
      };
    }
    const { token, replay, adapter } = replayed(scenario);
    return {
      adapter,
      config: config(token, REPLAY_WS, REPLAY_USER),
      ...(scenario === 'missing_scopes' ? { missing: MISSING } : {}),
      done: replay.done,
    };
  },
});

export const BITBUCKET_SETTINGS: HostSettings = {
  unsupported: [
    'homepage',
    'topics',
    'discussions',
    'merge_commit',
    'squash_merge',
    'rebase_merge',
    'delete_branch_on_merge',
    'ci_allowed_actions',
    'ci_allow_host_actions',
    'ci_allow_verified_actions',
    'ci_allowed_patterns',
    'ci_token_permissions',
    'ci_may_approve_pull_requests',
    'rulesets',
  ],
  changes: { description: 'Settings contract', visibility: 'public', issues: true, wiki: true, ci_enabled: true },
  refused: { changes: { visibility: 'internal' }, setting: 'visibility', reason: /no visibility 'internal'/ },
};

describeRepoSettingsContract('bitbucket repository settings on fixtures (VM-3190)', {
  ...BITBUCKET_SETTINGS,
  setup() {
    const token = REPLAY_TOKENS.ok;
    const replay = replayFetch(fixture('settings'), {
      secrets: { token, ...CI_SECRET_VALUES },
      baseUrl: BITBUCKET_API,
    });
    const adapter = new BitbucketIntegrationAdapter({ fetch: replay.fetch });
    return { git: adapter.facets.git(config(token, REPLAY_WS, REPLAY_USER)), done: replay.done };
  },
});

describe('bitbucket adapter on fixtures (VM-1160)', () => {
  it('the fixtures hold no credential or address', () => {
    for (const s of [...RECORDED, 'settings']) {
      const text = readFileSync(fixture(s), 'utf8');
      expect(text).toContain('{{base}}');
      expect(text).not.toMatch(/authorization|set-cookie|ATBB|ATAT|\b172\.\d+\.\d+\.\d+/i);
    }
  });

  it('ok: repos, push, pull requests, branch restrictions, merges and webhooks; never per-run tokens', async () => {
    const { adapter, token } = replayed('ok');
    const r = await adapter.test(config(token, REPLAY_WS, REPLAY_USER));
    expect(r).toMatchObject({ ok: true, reachable: true, identity: REPLAY_USER, version: null });
    expect(r.capabilities.filter((c) => !c.ok).map((c) => c.name)).toEqual(['scoped_tokens', 'machine_account']);
  });

  it('missing_scopes: a read-only credential reads repos and names the scopes of the rest', async () => {
    const { adapter, token } = replayed('missing_scopes');
    const by = new Map(
      (await adapter.test(config(token, REPLAY_WS, REPLAY_USER))).capabilities.map((c) => [c.name, c]),
    );
    expect(by.get('repos.read')?.ok).toBe(true);
    expect(by.get('push')?.missing_scopes).toEqual(['repository:write']);
    expect(by.get('repos.create')?.missing_scopes).toEqual(['repository:admin']);
    expect(by.get('repos.delete')?.missing_scopes).toEqual(['repository:delete']);
    expect(by.get('pull_requests')?.missing_scopes).toEqual(['pullrequest:write']);
    expect(by.get('branch_protection')?.missing_scopes).toEqual(['repository:admin']);
    expect(by.get('merge')?.missing_scopes).toEqual(['repository:write']);
    expect(by.get('webhooks')?.missing_scopes).toEqual(['webhook']);
    expect(by.get('push_events')?.missing_scopes).toEqual(['webhook']);
  });

  it('unauthorized: Bitbucket rejected the credential, health marks it revoked', async () => {
    const { adapter, token } = replayed('unauthorized');
    const cfg = config(token, REPLAY_WS, REPLAY_USER);
    expect(await adapter.test(cfg)).toMatchObject({ ok: false, reachable: true, error: /^Bitbucket rejected/ });
    expect(await adapter.health(cfg)).toMatchObject({ ok: false, revoked: true });
  });

  it('a workspace access token: no account, the workspace answers with the scopes', async () => {
    const { adapter, token, replay } = replayed('access_token');
    const cfg = config(token, REPLAY_WS, null);
    const r = await adapter.test(cfg);
    expect(r).toMatchObject({ ok: true, identity: `access token (${REPLAY_WS})` });
    const by = new Map(r.capabilities.map((c) => [c.name, c]));
    expect(by.get('push')?.ok).toBe(true); // admin includes write
    expect(by.get('repos.read')?.ok).toBe(true);
    await adapter.health(cfg);
    await adapter.detect(cfg);
    replay.done();
  });
});

describe('bitbucket adapter: settings and unnamed scopes (VM-1160)', () => {
  const answering =
    (status: number, scopes?: string): FetchLike =>
    () =>
      Promise.resolve(
        new Response(JSON.stringify({ username: 'ann', slug: 'acme' }), {
          status,
          headers: { 'content-type': 'application/json', ...(scopes ? { 'x-oauth-scopes': scopes } : {}) },
        }),
      );

  it('needs the workspace and, for basic auth, the user name', async () => {
    const a = new BitbucketIntegrationAdapter({ fetch: answering(200) });
    const noWs = contractConfig({ name: 'bitbucket', kinds: ['git'] }, 't-not-real', { url: URL_ });
    expect((await a.test(noWs)).error).toMatch(/needs the workspace/);
    expect((await a.test(config('t-not-real', 'acme', null))).ok).toBe(true);
    const noUser = contractConfig({ name: 'bitbucket', kinds: ['git'] }, 't-not-real', {
      url: URL_,
      settings: { owner: 'acme' },
      auth: { method: 'basic' },
    });
    expect((await a.test(noUser)).error).toMatch(/needs the user name/);
  });

  it('an unknown workspace is an error, not a revoked credential', async () => {
    const a = new BitbucketIntegrationAdapter({
      fetch: (url) =>
        Promise.resolve(new Response('{}', { status: new URL(url).pathname.endsWith('/user') ? 200 : 404 })),
    });
    expect(await a.health(config('t-not-real', 'ghost', null))).toMatchObject({ ok: false, revoked: false });
  });

  it('without a scope header everything is available with a note; the API-token spelling counts too', async () => {
    const plain = await new BitbucketIntegrationAdapter({ fetch: answering(200) }).test(config('t', 'acme', 'ann'));
    expect(plain.capabilities.find((c) => c.name === 'push')).toMatchObject({
      ok: true,
      detail: expect.stringMatching(/checked on use/),
    });
    const api = await new BitbucketIntegrationAdapter({
      fetch: answering(200, 'read:repository:bitbucket write:repository:bitbucket'),
    }).test(config('t', 'acme', 'ann'));
    const by = new Map(api.capabilities.map((c) => [c.name, c]));
    expect(by.get('push')?.ok).toBe(true);
    expect(by.get('repos.create')?.ok).toBe(false);
  });

  it('its git facet is a Bitbucket provider for the workspace', async () => {
    const git = new BitbucketIntegrationAdapter({ fetch: answering(200) }).facets.git(config('t', 'acme', 'ann'));
    expect(await git.check()).toMatchObject({ kind: 'bitbucket', ok: true, owner: 'acme' });
    expect(await git.gitCredential?.()).toEqual({ username: 'ann', password: 't' });
  });
});

// ── live against Bitbucket Cloud with a test account ─────────────────────────

const LIVE_USER = process.env.VIBEM_IT_BITBUCKET_USER;
const LIVE_TOKEN = process.env.VIBEM_IT_BITBUCKET_TOKEN; // secret-scan: allow (env reference)
const LIVE_SCOPED = process.env.VIBEM_IT_BITBUCKET_SCOPED_TOKEN;
const LIVE_WS = process.env.VIBEM_IT_BITBUCKET_WORKSPACE;
if (LIVE_USER && LIVE_TOKEN && LIVE_SCOPED && LIVE_WS) {
  describeIntegrationAdapterContract('bitbucket live (test account)', {
    setup(scenario: ContractScenario) {
      if (scenario === 'unreachable') {
        return {
          adapter: new BitbucketIntegrationAdapter({ fetch: refused }),
          config: config(LIVE_TOKEN, LIVE_WS, LIVE_USER),
        };
      }
      const token =
        scenario === 'ok' ? LIVE_TOKEN : scenario === 'missing_scopes' ? LIVE_SCOPED : 'wrong-token-not-real';
      const rec = recordingFetch((u, init) => fetch(u, init), {
        secrets: { token },
        baseUrl: BITBUCKET_API,
        source: 'bitbucket (Bitbucket Cloud, test account)',
      });
      return {
        adapter: new BitbucketIntegrationAdapter({ fetch: rec.fetch }),
        config: config(token, LIVE_WS, LIVE_USER),
        ...(scenario === 'missing_scopes' ? { missing: MISSING } : {}),
        done: () => {
          if (recording()) rec.save(fixture(scenario));
        },
      };
    },
  });
}
