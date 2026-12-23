// Registry catalog over the distribution API (task VM-317): a fake fetch plays a Gitea-like registry with a bearer
// token service — catalog pages, tags, manifest + config `created`, delete, and a registry that cannot delete.
import { describe, expect, it } from 'vitest';
import { CatalogError, httpRegistryCatalog } from './catalog.js';

const PASSWORD = 'gta_secretRegistryToken0123456789';
const target = { origin: 'https://registry.example.com', username: 'ci', password: PASSWORD };
const MANIFEST = {
  schemaVersion: 2,
  config: { digest: 'sha256:cfg', size: 100 },
  layers: [{ size: 1000 }, { size: 200 }],
};

function registry(opts: { canDelete?: boolean } = {}) {
  const calls: { method: string; path: string; auth: string | undefined }[] = [];
  const deleted: string[] = [];
  const f = (url: string, init: RequestInit) => {
    const u = new URL(url);
    const h = (init.headers ?? {}) as Record<string, string>;
    const method = init.method ?? 'GET';
    calls.push({ method, path: u.pathname + u.search, auth: h.authorization });
    if (u.pathname === '/v2/token') {
      const want = `Basic ${Buffer.from(`ci:${PASSWORD}`).toString('base64')}`;
      if (h.authorization !== want) return Promise.resolve(new Response('no', { status: 401 }));
      return Promise.resolve(Response.json({ token: `jwt-${u.searchParams.get('scope')}` }));
    }
    if (!h.authorization?.startsWith('Bearer jwt-')) {
      return Promise.resolve(
        new Response('', {
          status: 401,
          headers: { 'www-authenticate': 'Bearer realm="https://registry.example.com/v2/token",service="reg"' },
        }),
      );
    }
    if (u.pathname === '/v2/_catalog' && !u.searchParams.get('last')) {
      return Promise.resolve(
        Response.json(
          { repositories: ['team/shop-run', 'other/x'] },
          { headers: { link: '</v2/_catalog?last=other%2Fx&n=1000>; rel="next"' } },
        ),
      );
    }
    if (u.pathname === '/v2/_catalog') return Promise.resolve(Response.json({ repositories: ['team/shop-web'] }));
    if (u.pathname === '/v2/team/shop-run/tags/list') return Promise.resolve(Response.json({ tags: ['k1', 'k2'] }));
    if (u.pathname === '/v2/team/gone/tags/list') return Promise.resolve(new Response('', { status: 404 }));
    if (u.pathname === '/v2/team/shop-run/manifests/k1') {
      return Promise.resolve(
        new Response(JSON.stringify(MANIFEST), { headers: { 'docker-content-digest': 'sha256:m1' } }),
      );
    }
    if (u.pathname === '/v2/team/shop-run/manifests/multi') {
      const attestation = { platform: { os: 'unknown', architecture: 'unknown' } };
      const manifests = [
        { digest: 'sha256:att', size: 5, ...attestation },
        { digest: 'sha256:gone', size: 10, platform: { os: 'linux', architecture: 'arm64' } },
        { digest: 'sha256:m1', size: 20, platform: { os: 'linux', architecture: 'amd64' } },
      ];
      const headers = { 'docker-content-digest': 'sha256:idx' };
      return Promise.resolve(new Response(JSON.stringify({ schemaVersion: 2, manifests }), { headers }));
    }
    if (u.pathname === '/v2/team/shop-run/manifests/sha256:m1' && method === 'GET') {
      return Promise.resolve(new Response(JSON.stringify(MANIFEST)));
    }
    if (u.pathname === '/v2/team/shop-run/blobs/sha256:cfg') {
      return Promise.resolve(Response.json({ created: '2026-11-30T10:00:00Z', architecture: 'arm64' }));
    }
    if (method === 'DELETE' && u.pathname.startsWith('/v2/team/shop-run/manifests/')) {
      if (opts.canDelete === false) return Promise.resolve(new Response('', { status: 405 }));
      deleted.push(u.pathname.split('/manifests/')[1]!);
      return Promise.resolve(new Response('', { status: 202 }));
    }
    return Promise.resolve(new Response('{"errors":[]}', { status: 404 }));
  };
  return { f, calls, deleted };
}

describe('httpRegistryCatalog (task VM-317)', () => {
  it('lists repositories over pages, tags, manifests with size and created; deletes by digest', async () => {
    const r = registry();
    const c = httpRegistryCatalog({ fetch: r.f });
    expect(await c.repositories(target, 'team/')).toEqual(['team/shop-run', 'team/shop-web']);
    expect(await c.tags(target, 'team/shop-run')).toEqual(['k1', 'k2']);
    expect(await c.tags(target, 'team/gone')).toEqual([]);
    expect(await c.manifest(target, 'team/shop-run', 'k1')).toEqual({
      digest: 'sha256:m1',
      size_bytes: 1300,
      created: '2026-11-30T10:00:00Z',
    });
    expect(await c.manifest(target, 'team/shop-run', 'nope')).toBeNull();
    await c.remove(target, 'team/shop-run', 'sha256:m1');
    expect(r.deleted).toEqual(['sha256:m1']);
    // Token scopes: catalog, pull, and * for the delete; a token is reused per scope.
    const scopes = r.calls
      .filter((x) => x.path.startsWith('/v2/token'))
      .map((x) => new URL(`https://h${x.path}`).searchParams.get('scope'));
    expect(scopes).toEqual([
      'registry:catalog:*',
      'repository:team/shop-run:pull',
      'repository:team/gone:pull',
      'repository:team/shop-run:*',
    ]);
    expect(JSON.stringify(r.calls.filter((x) => !x.path.startsWith('/v2/token')))).not.toContain(PASSWORD);
  });

  it('an index has the date of its first readable platform image and names what it points to (VM-2262)', async () => {
    const r = registry();
    expect(await httpRegistryCatalog({ fetch: r.f }).manifest(target, 'team/shop-run', 'multi')).toEqual({
      digest: 'sha256:idx',
      size_bytes: 35,
      created: '2026-11-30T10:00:00Z',
      manifests: ['sha256:att', 'sha256:gone', 'sha256:m1'],
    });
    // The attestation is no image: never asked for.
    expect(r.calls.some((c) => c.path.endsWith('/sha256:att'))).toBe(false);
  });

  it('a registry without DELETE is unsupported; wrong credentials are unauthorized without the password', async () => {
    const c = httpRegistryCatalog({ fetch: registry({ canDelete: false }).f });
    const err = await c.remove(target, 'team/shop-run', 'sha256:m1').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CatalogError);
    expect(err).toMatchObject({ reason: 'unsupported' });
    const bad = httpRegistryCatalog({ fetch: registry().f });
    const e2 = await bad.tags({ ...target, password: 'wrong' }, 'team/shop-run').catch((e: unknown) => e);
    expect(e2).toMatchObject({ reason: 'unauthorized' });
    expect((e2 as Error).message).not.toContain('wrong');
  });
});
