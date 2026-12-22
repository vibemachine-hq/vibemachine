// How the `oci` adapter checks pull and push (VM-2191): pull the way nodes pull (the pull token, else anonymously),
// push by opening an upload and cancelling it. The registry:2 round trip itself is in test/registry2.contract.test.ts.
import type { IntegrationConfig } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import type { FetchLike } from '../git/fetch.js';
import { OciRegistryAdapter } from './oci-adapter.js';

const BASE = 'https://registry.example.com';
const LOGIN = `Basic ${Buffer.from('vibem:write-secret-not-real').toString('base64')}`; // secret-scan: allow (fake)
const PULL = `Basic ${Buffer.from('vibem:pull-secret-not-real').toString('base64')}`; // secret-scan: allow (fake)

function cfg(extra: Record<string, string> = {}): IntegrationConfig {
  return {
    id: '01M9OCITEST000000000000000',
    name: 'reg',
    provider: 'oci',
    kinds: ['registry'],
    url: BASE,
    settings: { namespace: 'Team' },
    auth: { method: 'basic', username: 'vibem', secret: 'write-secret-not-real', extra }, // secret-scan: allow (fake)
  };
}

interface Seen {
  method: string;
  url: string;
  auth: string | null;
}

/** A registry that takes the login (and `accepts`), answers `upload` to an upload POST. */
function registry(opts: { accepts: (auth: string | null) => boolean; upload?: number }) {
  const seen: Seen[] = [];
  const fetch: FetchLike = (url, init) => {
    const headers = (init.headers ?? {}) as Record<string, string>;
    const auth = headers.authorization ?? null;
    const method = init.method ?? 'GET';
    seen.push({ method, url, auth });
    const allowed = auth === LOGIN || opts.accepts(auth);
    if (method === 'POST') {
      if (!allowed) return Promise.resolve(new Response(null, { status: 401 }));
      const status = opts.upload ?? 202;
      return Promise.resolve(
        new Response(null, {
          status,
          headers: status === 202 ? { location: '/v2/team/vibem-push-probe/blobs/uploads/u1?_state=s' } : {},
        }),
      );
    }
    if (method === 'DELETE') return Promise.resolve(new Response(null, { status: 204 }));
    return Promise.resolve(new Response(allowed ? '{}' : null, { status: allowed ? 200 : 401 }));
  };
  return { fetch, seen };
}

const byName = async (adapter: OciRegistryAdapter, c: IntegrationConfig) => {
  const r = await adapter.test(c);
  return new Map(r.capabilities.map((x) => [x.name, x]));
};

describe('oci adapter pull and push checks (VM-2191)', () => {
  it('without a pull token pulls anonymously: a 401 is the pull-token gap', async () => {
    const reg = registry({ accepts: () => false });
    const caps = await byName(new OciRegistryAdapter({ fetch: reg.fetch }), cfg());
    expect(caps.get('registry.pull')).toEqual({
      name: 'registry.pull',
      ok: false,
      missing_scopes: ['pull token'],
      detail: 'nodes will not be able to pull: add a pull token',
    });
    expect(reg.seen.some((s) => s.method === 'GET' && s.url === `${BASE}/v2/` && s.auth === null)).toBe(true);
  });

  it('anonymous pulls that work and a pull token that works pass', async () => {
    const open = registry({ accepts: (a) => a === null });
    expect((await byName(new OciRegistryAdapter({ fetch: open.fetch }), cfg())).get('registry.pull')).toMatchObject({
      ok: true,
      detail: 'anonymous pulls work: nodes pull without a token',
    });
    const token = registry({ accepts: (a) => a === PULL });
    const caps = await byName(
      new OciRegistryAdapter({ fetch: token.fetch }),
      cfg({ pull_secret: 'pull-secret-not-real' }), // secret-scan: allow (fake)
    );
    expect(caps.get('registry.pull')).toMatchObject({ ok: true, detail: 'nodes pull with the pull token' });
    expect(token.seen.some((s) => s.auth === PULL)).toBe(true);
  });

  it('a refused pull token is the gap too', async () => {
    const reg = registry({ accepts: () => false });
    const caps = await byName(
      new OciRegistryAdapter({ fetch: reg.fetch }),
      cfg({ pull_secret: 'pull-secret-not-real' }), // secret-scan: allow (fake)
    );
    expect(caps.get('registry.pull')).toMatchObject({ ok: false, missing_scopes: ['pull token'] });
  });

  it('push is checked by an upload it cancels; an answer that tells nothing is "not checked"', async () => {
    const reg = registry({ accepts: () => true });
    const caps = await byName(new OciRegistryAdapter({ fetch: reg.fetch }), cfg());
    expect(caps.get('registry.push')).toMatchObject({
      ok: true,
      detail: 'checked: an upload to team/vibem-push-probe was accepted (cancelled)',
    });
    expect(reg.seen.filter((s) => s.method !== 'GET')).toEqual([
      { method: 'POST', url: `${BASE}/v2/team/vibem-push-probe/blobs/uploads/`, auth: LOGIN },
      { method: 'DELETE', url: `${BASE}/v2/team/vibem-push-probe/blobs/uploads/u1?_state=s`, auth: LOGIN },
    ]);
    const odd = registry({ accepts: () => true, upload: 404 });
    expect((await byName(new OciRegistryAdapter({ fetch: odd.fetch }), cfg())).get('registry.push')).toEqual({
      name: 'registry.push',
      ok: false,
      missing_scopes: [],
      detail: 'not checked: the registry answered 404 to an upload to team/vibem-push-probe',
    });
  });

  it('a login that may not push is the push gap', async () => {
    const reg = registry({ accepts: () => true });
    const refusing: FetchLike = (url, init) =>
      init.method === 'POST' ? Promise.resolve(new Response(null, { status: 403 })) : reg.fetch(url, init);
    const caps = await byName(new OciRegistryAdapter({ fetch: refusing }), cfg());
    expect(caps.get('registry.push')).toMatchObject({ ok: false, missing_scopes: ['push'] });
  });
});
