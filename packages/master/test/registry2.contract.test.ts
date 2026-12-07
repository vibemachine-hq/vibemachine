// The `oci` registry adapter (task VM-834; the integration test kit's worked example of VM-822, whose test-only OCI
// adapter it replaced) runs the adapter contract suite and the registry contract (`registry-contract.ts`)
//  - in the normal gate on fixtures recorded against `registry:2` (fixtures/integrations/registry2-*.json), and
//  - live against a `registry:2` container when one is up:
//      node scripts/it-services.mjs run registry -- pnpm vitest run packages/master/test/registry2.contract.test.ts
//    with VIBEM_FIXTURES_RECORD=1 the live run re-records the fixtures (scrubbed at record time).
import { join } from 'node:path';
import type { IntegrationConfig } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { OciRegistryAdapter } from '../src/registry/oci-adapter.js';
import { recording, recordingFetch, replayFetch, scrubText } from './http-fixtures.js';
import { contractConfig, describeIntegrationAdapterContract, type ContractScenario } from './integration-contract.js';
import { describeRegistryFacetContract } from './registry-contract.js';
import type { FetchLike } from '../src/git/fetch.js';

const FIXTURES = join(import.meta.dirname, 'fixtures', 'integrations');
const fixture = (scenario: string) => join(FIXTURES, `registry2-${scenario}.json`);

/** A fetch failing like a refused connection (undici's shape), for `unreachable`: no fixture needed. */
const refused: FetchLike = () =>
  Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }));

function config(url: string, user: string, password: string): IntegrationConfig {
  return contractConfig({ name: 'oci', kinds: ['registry'] }, password, {
    url,
    settings: { namespace: 'vibem' },
    auth: { method: 'basic', username: user },
  });
}

/** The registry contract on one fetch (replayed or recording): the facet with the password and with a wrong one. */
function facetSubject(fetchFn: FetchLike, url: string, user: string, password: string, done?: () => void) {
  const adapter = new OciRegistryAdapter({ fetch: fetchFn });
  return {
    facet: adapter.facets.registry(config(url, user, password)),
    rejected: adapter.facets.registry(config(url, user, 'wrong-password-not-real')),
    fetch: fetchFn,
    secrets: [password],
    ...(done ? { done } : {}),
  };
}

// ── replay (normal gate) ───────────────────────────────────────────────────

const REPLAY_URL = 'https://registry.example.com';
const REPLAY_USER = 'vibem';
const REPLAY_PASSWORD = 'replay-password-not-real'; // secret-scan: allow (fake)

describeIntegrationAdapterContract('oci example on recorded registry:2 fixtures', {
  setup(scenario: ContractScenario) {
    if (scenario === 'missing_scopes') return null; // htpasswd has no scopes
    if (scenario === 'unreachable') {
      return {
        adapter: new OciRegistryAdapter({ fetch: refused }),
        config: config(REPLAY_URL, REPLAY_USER, REPLAY_PASSWORD),
      };
    }
    const secret = scenario === 'unauthorized' ? 'wrong-password-not-real' : REPLAY_PASSWORD;
    const replay = replayFetch(fixture(scenario), { secrets: { password: secret }, baseUrl: REPLAY_URL });
    return {
      adapter: new OciRegistryAdapter({ fetch: replay.fetch }),
      config: config(REPLAY_URL, REPLAY_USER, secret),
      done: replay.done,
    };
  },
});

describeRegistryFacetContract('oci on recorded registry:2 fixtures', () => {
  const replay = replayFetch(fixture('facet'), {
    secrets: { password: REPLAY_PASSWORD, wrong: 'wrong-password-not-real' },
    baseUrl: REPLAY_URL,
  });
  return facetSubject(replay.fetch, REPLAY_URL, REPLAY_USER, REPLAY_PASSWORD, replay.done);
});

describe('recorded registry:2 fixtures (VM-822)', () => {
  it('hold no host, address or credential: base URL and secrets are placeholders', async () => {
    const { readFileSync } = await import('node:fs');
    for (const s of ['ok', 'unauthorized', 'facet']) {
      const text = readFileSync(fixture(s), 'utf8');
      expect(text).toContain('{{base}}');
      expect(text).not.toMatch(/vibem-test-registry|authorization|set-cookie|\b172\.\d+\.\d+\.\d+/i);
    }
  });

  it('scrubs credentials in every form, the base URL, e-mails and addresses', () => {
    const opts = { secrets: { password: 'hunter2-long' }, baseUrl: 'http://vibem-test-registry-ab12cd34:5000' };
    const basic = Buffer.from('hunter2-long').toString('base64');
    expect(
      scrubText(
        `http://vibem-test-registry-ab12cd34:5000/v2/?p=hunter2-long ${basic} Basic dXNlcjpodW50ZXIyLWxvbmc= bob@corp.example.org 10.1.2.3 127.0.0.1`,
        opts,
      ),
    ).toBe(
      '{{base}}/v2/?p={{secret:password}} {{base64:password}} Basic {{basic}} user@example.invalid 192.0.2.1 127.0.0.1',
    );
  });

  it('replay refuses an unrecorded request and reports unused exchanges', async () => {
    const r = replayFetch(fixture('ok'), { secrets: {}, baseUrl: REPLAY_URL });
    await expect(r.fetch(`${REPLAY_URL}/v2/nope`, { method: 'GET' })).rejects.toThrow(
      'no recorded exchange for GET {{base}}/v2/nope',
    );
    expect(() => r.done()).toThrow('recorded exchanges never requested');
  });

  it('a recording that still holds a credential is not written', async () => {
    const upstream: FetchLike = () => Promise.resolve(new Response('{"token":"x"}', { status: 200 }));
    const rec = recordingFetch(upstream, { secrets: { password: 'abcd-secret' }, source: 'test' });
    await rec.fetch('https://x.example.com/v2/', { method: 'GET' });
    rec.exchanges[0]!.response.body = 'leaked abcd-secret'; // as if a scrub rule had missed it
    expect(() => rec.save(join(FIXTURES, 'never-written.json'))).toThrow('still holds credential(s) password');
  });
});

// ── live against registry:2 (scripts/it-services.mjs run registry -- …) ─────

const LIVE_URL = process.env.VIBEM_IT_REGISTRY_URL;
if (LIVE_URL) {
  const user = process.env.VIBEM_IT_REGISTRY_USER ?? '';
  const password = process.env.VIBEM_IT_REGISTRY_PASSWORD ?? '';
  describeIntegrationAdapterContract('oci example live on registry:2', {
    setup(scenario: ContractScenario) {
      if (scenario === 'missing_scopes') return null;
      if (scenario === 'unreachable') {
        // A closed port on the same host: a real refused connection.
        return {
          adapter: new OciRegistryAdapter({ fetch: (url, init) => fetch(url, init) }),
          config: config(LIVE_URL.replace(/:\d+$/, ':1'), user, password),
        };
      }
      const secret = scenario === 'unauthorized' ? 'wrong-password-not-real' : password;
      const rec = recordingFetch((url, init) => fetch(url, init), {
        secrets: { password: secret },
        baseUrl: LIVE_URL,
        source: 'registry:2 (scripts/it-services.mjs)',
      });
      return {
        adapter: new OciRegistryAdapter({ fetch: rec.fetch }),
        config: config(LIVE_URL, user, secret),
        done: () => {
          if (recording()) rec.save(fixture(scenario));
        },
      };
    },
  });

  describeRegistryFacetContract('oci live on registry:2', () => {
    const rec = recordingFetch((url, init) => fetch(url, init), {
      secrets: { password, wrong: 'wrong-password-not-real' },
      baseUrl: LIVE_URL,
      source: 'registry:2 (scripts/it-services.mjs)',
    });
    return facetSubject(rec.fetch, LIVE_URL, user, password, () => {
      if (recording()) rec.save(fixture('facet'));
    });
  });
}
