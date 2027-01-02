// The clone address a Gitea, Forgejo or GitLab advertises is out of the master's reach (VM-3176): Test says so with the
// fix, and neither the probe nor any other request takes the token to that host (VM-1364).
import type { IntegrationConfig } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { cloneHostProblem } from './clone-host.js';
import type { FetchLike } from './fetch.js';
import { ForgejoIntegrationAdapter } from './forgejo-adapter.js';
import { GiteaIntegrationAdapter } from './gitea-adapter.js';
import { GitLabIntegrationAdapter } from './gitlab-adapter.js';

const BASE = 'http://192.0.2.10:3000';
const FOREIGN = 'http://forge.local:3000';
const TOKEN = 'clone-host-token-not-real'; // secret-scan: allow (fake)

const cfg = (provider: string, kinds: IntegrationConfig['kinds'] = ['git']): IntegrationConfig => ({
  id: 'i',
  name: 'forge',
  provider,
  kinds,
  url: BASE,
  settings: {},
  auth: { method: 'token', username: null, secret: TOKEN, extra: {} },
});

/** A server whose clone URLs are on `root`; `empty` = it has no repo yet, only its OpenID issuer names the address. */
function server(root: string, empty = false) {
  const calls: { url: URL; token: boolean }[] = [];
  const fetch: FetchLike = (input, init) => {
    const url = new URL(input);
    const headers = new Headers(init.headers);
    calls.push({ url, token: headers.has('authorization') || headers.has('private-token') });
    const json = (body: unknown, status = 200) => Promise.resolve(Response.json(body, { status }));
    switch (`${init.method ?? 'GET'} ${url.pathname}`) {
      case 'GET /api/v1/version':
        return json({ version: '11.0.1+gitea-1.22.0' });
      case 'GET /api/v4/version':
        return json({ version: '17.5.0' });
      case 'GET /api/v1/user':
        return json({ login: 'ann', is_admin: false });
      case 'GET /api/v4/user':
        return json({ username: 'ann' });
      case 'GET /api/v1/user/repos':
        return json(empty ? [] : [{ clone_url: `${root}/ann/app.git` }]);
      case 'GET /api/v4/projects':
        return json(empty ? [] : [{ http_url_to_repo: `${root}/ann/app.git` }]);
      case 'GET /.well-known/openid-configuration':
        return json({ issuer: root });
      default:
        return json({ message: 'not found' }, 404);
    }
  };
  return { fetch, calls };
}

function probe(error: string | null) {
  const asked: string[] = [];
  return { asked, probe: (url: string) => (asked.push(url), Promise.resolve({ error })) };
}

const ADAPTERS = [
  ['gitea', GiteaIntegrationAdapter, 'ROOT_URL'],
  ['forgejo', ForgejoIntegrationAdapter, 'ROOT_URL'],
  ['gitlab', GitLabIntegrationAdapter, 'external_url'],
] as const;

describe.each(ADAPTERS)('%s: the advertised clone host', (name, Adapter, setting) => {
  it.each([false, true])(
    'unreachable: a passing test warns with the host and the fix (empty server: %s)',
    async (e) => {
      const s = server(FOREIGN, e);
      const p = probe('its host name could not be resolved');
      const r = await new Adapter({ fetch: s.fetch, probe: p.probe }).test(cfg(name));
      expect(r.ok).toBe(true);
      expect(r.warnings).toHaveLength(1);
      expect(r.warnings![0]).toContain(FOREIGN);
      expect(r.warnings![0]).toContain('its host name could not be resolved');
      expect(r.warnings![0]).toContain(setting);
      expect(r.warnings![0]).toContain('Clone from this URL');
      // Only the bare address is asked; every request with the token stays on the integration's own server.
      expect(p.asked).toEqual([`${FOREIGN}/`]);
      expect(s.calls.every((c) => c.url.origin === BASE)).toBe(true);
      expect(s.calls.filter((c) => c.url.pathname.startsWith('/.well-known/')).every((c) => !c.token)).toBe(true);
    },
  );

  it('another host that answers, and the own one, give no warning', async () => {
    const other = probe(null);
    const r = await new Adapter({ fetch: server(FOREIGN).fetch, probe: other.probe }).test(cfg(name));
    expect(r).toMatchObject({ ok: true });
    expect(r.warnings).toBeUndefined();
    expect(other.asked).toHaveLength(1);
    const own = probe('not to be asked');
    expect((await new Adapter({ fetch: server(BASE).fetch, probe: own.probe }).test(cfg(name))).warnings).toBe(
      undefined,
    );
    expect(own.asked).toEqual([]);
  });

  it('is not asked of an integration that hosts no repos', async () => {
    const p = probe('down');
    const r = await new Adapter({ fetch: server(FOREIGN).fetch, probe: p.probe }).test(cfg(name, ['tracker']));
    expect(r.warnings).toBeUndefined();
    expect(p.asked).toEqual([]);
  });
});

it('a credential or a path in the advertised address never reaches the probe or the text', async () => {
  const p = probe('connection refused');
  const advertised = 'http://ann:hidden@forge.local:3000/git/ann/app.git'; // secret-scan: allow (fake)
  const text = await cloneHostProblem({ provider: 'gitea', advertised, probe: p.probe });
  expect(p.asked).toEqual([`${FOREIGN}/`]);
  expect(text).not.toContain('hidden');
  expect(
    await cloneHostProblem({ provider: 'gitea', advertised: 'git@forge.local:a/b.git', probe: p.probe }),
  ).toBeNull();
});
