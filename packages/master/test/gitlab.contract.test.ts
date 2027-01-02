// The `gitlab` integration adapter (task VM-831) on the adapter contract suite (SPEC §17.44.9):
//  - in the normal gate on fixtures (fixtures/integrations/gitlab-*.json). The ones in the tree are synthetic —
//    scripted from GitLab's documented REST v4 answers (GitLab 17.5) — and went through the same recorder and
//    scrubber as real recordings;
//  - live against GitLab CE in a container (heavy, 4 GB: never the gate or an ordinary run; on demand on a machine or
//    from a runbook that fits it):
//      [VIBEM_FIXTURES_RECORD=1] node scripts/it-services.mjs run gitlab --heavy -- \
//        pnpm vitest run packages/master/test/gitlab.contract.test.ts
//    (VIBEM_IT_GITLAB_URL/TOKEN/SCOPED_TOKEN/OWNER from the kit's provisioning), or against gitlab.com with a test
//    account's tokens in the same variables.
// Scenarios: ok = a token with api, read_user, repository and registry scopes and a group as owner; missing_scopes =
// a read_api token; unauthorized = a wrong token; unreachable = refused. Plus a group access token (a bot user).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { IntegrationConfig } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import type { FetchLike } from '../src/git/fetch.js';
import { GitLabIntegrationAdapter } from '../src/git/gitlab-adapter.js';
import { recording, recordingFetch, replayFetch } from './http-fixtures.js';
import { contractConfig, describeIntegrationAdapterContract, type ContractScenario } from './integration-contract.js';
import { CI_SECRET_VALUES, describeRepoSettingsContract, type HostSettings } from './repo-settings-contract.js';

const FIXTURES = join(import.meta.dirname, 'fixtures', 'integrations');
const fixture = (scenario: string) => join(FIXTURES, `gitlab-${scenario}.json`);
const RECORDED = ['ok', 'missing_scopes', 'unauthorized', 'group_token'] as const;

const refused: FetchLike = () =>
  Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }));

const adapterKinds = { name: 'gitlab', kinds: ['git', 'registry', 'tracker'] as const };

function config(url: string, token: string, owner: string | null): IntegrationConfig {
  return contractConfig(adapterKinds, token, { url, settings: owner ? { owner } : {} });
}

/** The scenario's missing capability: a read_api token cannot push. */
const MISSING = { capability: 'push', scopes: ['write_repository'] };

// ── replay (normal gate) ───────────────────────────────────────────────────

const REPLAY_URL = 'https://gitlab.com';
const REPLAY_OWNER = 'vibem-it';
const REPLAY_TOKENS: Record<(typeof RECORDED)[number], string> = {
  ok: 'replay-admin-token-not-real', // secret-scan: allow (fake)
  missing_scopes: 'replay-scoped-token-not-real', // secret-scan: allow (fake)
  unauthorized: 'wrong-token-not-real', // secret-scan: allow (fake)
  group_token: 'replay-group-token-not-real', // secret-scan: allow (fake)
};

const replayed = (scenario: (typeof RECORDED)[number]) => {
  const token = REPLAY_TOKENS[scenario];
  const replay = replayFetch(fixture(scenario), { secrets: { token }, baseUrl: `${REPLAY_URL}/api/v4` });
  return { token, replay, adapter: new GitLabIntegrationAdapter({ fetch: replay.fetch }) };
};

describeIntegrationAdapterContract('gitlab on GitLab fixtures', {
  setup(scenario: ContractScenario) {
    if (scenario === 'unreachable') {
      return {
        adapter: new GitLabIntegrationAdapter({ fetch: refused }),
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

export const GITLAB_SETTINGS: HostSettings = {
  unsupported: [
    'homepage',
    'discussions',
    'merge_commit',
    'rebase_merge',
    'ci_allowed_actions',
    'ci_allow_host_actions',
    'ci_allow_verified_actions',
    'ci_allowed_patterns',
    'ci_token_permissions',
    'ci_may_approve_pull_requests',
    'rulesets',
  ],
  changes: {
    description: 'Settings contract',
    topics: ['alpha', 'beta'],
    visibility: 'internal',
    issues: false,
    wiki: false,
    squash_merge: false,
    delete_branch_on_merge: false,
    ci_enabled: false,
  },
  refused: {
    changes: { visibility: 'public' },
    setting: 'visibility',
    reason: /restricted by your GitLab administrator/,
  },
};

describeRepoSettingsContract('gitlab repository settings on fixtures (VM-3190)', {
  ...GITLAB_SETTINGS,
  setup() {
    const token = REPLAY_TOKENS.ok;
    const replay = replayFetch(fixture('settings'), {
      secrets: { token, ...CI_SECRET_VALUES },
      baseUrl: `${REPLAY_URL}/api/v4`,
    });
    const adapter = new GitLabIntegrationAdapter({ fetch: replay.fetch });
    return { git: adapter.facets.git(config(REPLAY_URL, token, REPLAY_OWNER)), done: replay.done };
  },
});

describe('gitlab adapter on fixtures (VM-831)', () => {
  it('the fixtures hold no credential or address', () => {
    for (const s of [...RECORDED, 'settings']) {
      const text = readFileSync(fixture(s), 'utf8');
      expect(text).toContain('{{base}}');
      expect(text).not.toMatch(/private-token|set-cookie|glpat-|\b172\.\d+\.\d+\.\d+/i);
    }
  });

  it('ok: the version, every capability but per-run tokens and machine accounts', async () => {
    const { adapter, token } = replayed('ok');
    const r = await adapter.test(config(REPLAY_URL, token, REPLAY_OWNER));
    expect(r).toMatchObject({ ok: true, identity: 'vibem-smoke', version: expect.stringMatching(/^17\./) });
    expect(r.capabilities.filter((c) => !c.ok).map((c) => c.name)).toEqual(['scoped_tokens', 'machine_account']);
  });

  it('missing_scopes: a read_api token reads repos and issues; writes name api, pushes write_repository', async () => {
    const { adapter, token } = replayed('missing_scopes');
    const r = await adapter.test(config(REPLAY_URL, token, null));
    const by = new Map(r.capabilities.map((c) => [c.name, c]));
    for (const c of ['repos.read', 'issues.read', 'registry.catalog']) expect(by.get(c)?.ok, c).toBe(true);
    for (const c of ['repos.create', 'merge', 'pull_requests', 'webhooks', 'branch_protection', 'issues.write'])
      expect(by.get(c)?.missing_scopes, c).toEqual(['api']);
    expect(by.get('push')?.missing_scopes).toEqual(['write_repository']);
    expect(by.get('registry.pull')?.missing_scopes).toEqual(['read_registry']);
  });

  it('a group access token shows as such; without registry scopes the registry is missing', async () => {
    const { adapter, token, replay } = replayed('group_token');
    const cfg = config(REPLAY_URL, token, null);
    const r = await adapter.test(cfg);
    expect(r.identity).toBe('group_9_bot_4f1c (group or project token)');
    expect(r.capabilities.find((c) => c.name === 'push')?.ok).toBe(true);
    expect(r.capabilities.find((c) => c.name === 'registry.push')?.missing_scopes).toEqual(['write_registry']);
    await adapter.health(cfg);
    await adapter.detect(cfg);
    replay.done();
  });
});

describe('gitlab adapter: self-managed, owners, old GitLab (VM-831)', () => {
  const scripted = (answers: Record<string, [number, unknown]>) => {
    const urls: string[] = [];
    const fetch: FetchLike = (url) => {
      urls.push(url);
      const [status, body] = answers[new URL(url).pathname] ?? [404, { message: '404 Not Found' }];
      return Promise.resolve(new Response(JSON.stringify(body), { status }));
    };
    return { fetch, urls };
  };

  it('a self-managed URL, a missing namespace, and scopes GitLab does not report', async () => {
    const s = scripted({ '/git/api/v4/user': [200, { username: 'ann' }], '/git/api/v4/version': [200, {}] });
    const adapter = new GitLabIntegrationAdapter({ fetch: s.fetch });
    const missing = await adapter.test(config('https://gl.example.com/git/', 't-not-real', 'team/sub'));
    expect(missing.error).toBe('GitLab namespace "team/sub" does not exist or the token cannot see it');
    expect(s.urls).toContain('https://gl.example.com/git/api/v4/namespaces/team%2Fsub');
    const r = await adapter.test(config('https://gl.example.com/git', 't-not-real', null));
    expect(r).toMatchObject({ ok: true, version: null, identity: 'ann' });
    expect(r.capabilities.find((c) => c.name === 'merge')).toMatchObject({
      ok: true,
      detail: expect.stringMatching(/did not name the token scopes/),
    });
  });
});

// ── live against GitLab CE (heavy) or gitlab.com with a test account ─────────

const LIVE_URL = process.env.VIBEM_IT_GITLAB_URL ?? (process.env.VIBEM_IT_GITLAB_TOKEN ? REPLAY_URL : undefined);
const LIVE_TOKEN = process.env.VIBEM_IT_GITLAB_TOKEN; // secret-scan: allow (env reference)
const LIVE_SCOPED = process.env.VIBEM_IT_GITLAB_SCOPED_TOKEN;
if (LIVE_URL && LIVE_TOKEN && LIVE_SCOPED) {
  const owner = process.env.VIBEM_IT_GITLAB_OWNER ?? null;
  describeIntegrationAdapterContract('gitlab live', {
    setup(scenario: ContractScenario) {
      if (scenario === 'unreachable') {
        return {
          adapter: new GitLabIntegrationAdapter({ fetch: refused }),
          config: config(LIVE_URL, LIVE_TOKEN, owner),
        };
      }
      const token =
        scenario === 'ok' ? LIVE_TOKEN : scenario === 'missing_scopes' ? LIVE_SCOPED : 'wrong-token-not-real';
      const rec = recordingFetch((u, init) => fetch(u, init), {
        secrets: { token },
        baseUrl: `${LIVE_URL.replace(/\/+$/, '')}/api/v4`,
        source: `gitlab (${process.env.VIBEM_IT_GITLAB_URL ? (process.env.VIBEM_TEST_GITLAB_IMAGE ?? 'gitlab/gitlab-ce:17.5.2-ce.0') : 'gitlab.com test account'})`,
      });
      return {
        adapter: new GitLabIntegrationAdapter({ fetch: rec.fetch }),
        config: config(LIVE_URL, token, scenario === 'ok' ? owner : null),
        ...(scenario === 'missing_scopes' ? { missing: MISSING } : {}),
        done: () => {
          if (recording()) rec.save(fixture(scenario));
        },
      };
    },
  });
}
