// The `forgejo` integration adapter (task VM-829) on the adapter contract suite (SPEC §17.44.9):
//  - in the normal gate on fixtures recorded against a real Forgejo (fixtures/integrations/forgejo-*.json), and
//  - live against a throwaway Forgejo of the integration test kit:
//      VIBEM_FIXTURES_RECORD=1 node scripts/it-services.mjs run forgejo -- \
//        pnpm vitest run packages/master/test/forgejo.contract.test.ts
//    (VIBEM_IT_FORGEJO_URL/TOKEN/OWNER/SCOPED_TOKEN; with VIBEM_FIXTURES_RECORD=1 that run re-records the fixtures).
// Scenarios as for Gitea: ok = the site admin's `all` token with the organisation as owner; missing_scopes = a regular
// user's `read:repository,read:user` token; unauthorized = a wrong token; unreachable = refused.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { IntegrationConfig } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import type { FetchLike } from '../src/git/fetch.js';
import { ForgejoIntegrationAdapter } from '../src/git/forgejo-adapter.js';
import { recording, recordingFetch, replayFetch } from './http-fixtures.js';
import { contractConfig, describeIntegrationAdapterContract, type ContractScenario } from './integration-contract.js';

const FIXTURES = join(import.meta.dirname, 'fixtures', 'integrations');
const fixture = (scenario: string) => join(FIXTURES, `forgejo-${scenario}.json`);
const RECORDED = ['ok', 'missing_scopes', 'unauthorized'] as const;

const refused: FetchLike = () =>
  Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }));

const adapterKinds = { name: 'forgejo', kinds: ['git', 'registry', 'tracker'] as const };

function config(url: string, token: string, owner: string | null): IntegrationConfig {
  return contractConfig(adapterKinds, token, { url, settings: owner ? { owner } : {} });
}

/** The scenario's missing capability: the read-only token cannot push (write:repository). */
const MISSING = { capability: 'push', scopes: ['write:repository'] };

// ── replay (normal gate) ───────────────────────────────────────────────────

const REPLAY_URL = 'https://forgejo.example.com';
const REPLAY_OWNER = 'vibem-it';
const REPLAY_TOKENS: Record<(typeof RECORDED)[number], string> = {
  ok: 'replay-admin-token-not-real', // secret-scan: allow (fake)
  missing_scopes: 'replay-scoped-token-not-real', // secret-scan: allow (fake)
  unauthorized: 'wrong-token-not-real', // secret-scan: allow (fake)
};

describeIntegrationAdapterContract('forgejo on recorded Forgejo fixtures', {
  setup(scenario: ContractScenario) {
    if (scenario === 'unreachable') {
      return {
        adapter: new ForgejoIntegrationAdapter({ fetch: refused }),
        config: config(REPLAY_URL, REPLAY_TOKENS.ok, REPLAY_OWNER),
      };
    }
    const token = REPLAY_TOKENS[scenario];
    const replay = replayFetch(fixture(scenario), { secrets: { token }, baseUrl: REPLAY_URL });
    return {
      adapter: new ForgejoIntegrationAdapter({ fetch: replay.fetch }),
      config: config(REPLAY_URL, token, scenario === 'ok' ? REPLAY_OWNER : null),
      ...(scenario === 'missing_scopes' ? { missing: MISSING } : {}),
      done: replay.done,
    };
  },
});

describe('forgejo adapter on recorded fixtures (VM-829)', () => {
  const adapterFor = (scenario: (typeof RECORDED)[number]) => {
    const token = REPLAY_TOKENS[scenario];
    const replay = replayFetch(fixture(scenario), { secrets: { token }, baseUrl: REPLAY_URL });
    return { adapter: new ForgejoIntegrationAdapter({ fetch: replay.fetch }), token };
  };

  it('the fixtures hold no host, address or credential', () => {
    for (const s of RECORDED) {
      const text = readFileSync(fixture(s), 'utf8');
      expect(text).toContain('{{base}}');
      expect(text).not.toMatch(/vibem-test-forgejo|authorization|set-cookie|\b172\.\d+\.\d+\.\d+/i);
    }
  });

  it('ok: a Forgejo version, the admin token can do everything the platform asks', async () => {
    const { adapter, token } = adapterFor('ok');
    const r = await adapter.test(config(REPLAY_URL, token, REPLAY_OWNER));
    expect(r.ok).toBe(true);
    expect(r.version).toMatch(/^\d+\.\d+.*\+gitea-\d/);
    expect(r.identity).toMatch(/\(site admin\)$/);
    expect(r.capabilities.filter((c) => !c.ok).map((c) => c.name)).toEqual([]);
  });

  it('missing_scopes: reads work, writes name write:repository, machine accounts need a site admin', async () => {
    const { adapter, token } = adapterFor('missing_scopes');
    const r = await adapter.test(config(REPLAY_URL, token, null));
    const by = new Map(r.capabilities.map((c) => [c.name, c]));
    expect(by.get('repos.read')?.ok).toBe(true);
    for (const c of ['push', 'merge', 'branch_protection', 'webhooks', 'pull_requests'])
      expect(by.get(c)?.missing_scopes).toEqual(['write:repository']);
    expect(by.get('machine_account')).toMatchObject({ ok: false, missing_scopes: [] });
    expect(by.get('machine_account')?.detail).toMatch(/Forgejo site-admin/);
  });

  it('unauthorized: the message names Forgejo', async () => {
    const { adapter, token } = adapterFor('unauthorized');
    const r = await adapter.test(config(REPLAY_URL, token, null));
    expect(r).toMatchObject({
      ok: false,
      reachable: true,
      error: expect.stringMatching(/^Forgejo rejected the token/),
    });
  });
});

// ── live against the Forgejo of the integration test kit ────────────────────

const LIVE_URL = process.env.VIBEM_IT_FORGEJO_URL;
const LIVE_TOKEN = process.env.VIBEM_IT_FORGEJO_TOKEN; // secret-scan: allow (env reference)
const LIVE_SCOPED = process.env.VIBEM_IT_FORGEJO_SCOPED_TOKEN;
if (LIVE_URL && LIVE_TOKEN && LIVE_SCOPED) {
  const owner = process.env.VIBEM_IT_FORGEJO_OWNER ?? 'vibem-it';
  describeIntegrationAdapterContract('forgejo live (scripts/it-services.mjs run forgejo)', {
    setup(scenario: ContractScenario) {
      if (scenario === 'unreachable') {
        return {
          adapter: new ForgejoIntegrationAdapter(),
          config: config(LIVE_URL.replace(/:\d+$/, ':1'), LIVE_TOKEN, owner),
        };
      }
      const token =
        scenario === 'ok' ? LIVE_TOKEN : scenario === 'missing_scopes' ? LIVE_SCOPED : 'wrong-token-not-real';
      const rec = recordingFetch((url, init) => fetch(url, init), {
        secrets: { token },
        baseUrl: LIVE_URL,
        source: `forgejo (scripts/it-services.mjs, ${process.env.VIBEM_TEST_FORGEJO_IMAGE ?? 'codeberg.org/forgejo/forgejo:9'})`,
      });
      return {
        adapter: new ForgejoIntegrationAdapter({ fetch: rec.fetch }),
        config: config(LIVE_URL, token, scenario === 'ok' ? owner : null),
        ...(scenario === 'missing_scopes' ? { missing: MISSING } : {}),
        done: () => {
          if (recording()) rec.save(fixture(scenario));
        },
      };
    },
  });
}
