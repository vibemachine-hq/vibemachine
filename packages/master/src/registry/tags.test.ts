// Registry tag lookup over the distribution API (task VM-279): a fake fetch plays the registry and its token service.
import { describe, expect, it } from 'vitest';
import { httpTagLookup, manifestSize, parseChallenge, TagLookupError } from './tags.js';

const PASSWORD = 'gta_secretPullToken0123456789';
const MANIFEST = {
  schemaVersion: 2,
  mediaType: 'application/vnd.oci.image.manifest.v1+json',
  config: { size: 1000 },
  layers: [{ size: 300_000_000 }, { size: 12_000_000 }],
};

type Handler = (url: URL, headers: Record<string, string>) => Response;

function fakeFetch(handler: Handler) {
  const calls: { url: string; headers: Record<string, string> }[] = [];
  const f = (url: string, init: RequestInit) => {
    const headers = (init.headers ?? {}) as Record<string, string>;
    calls.push({ url, headers });
    return Promise.resolve(handler(new URL(url), headers));
  };
  return { f, calls };
}

const input = (over: Partial<Parameters<ReturnType<typeof httpTagLookup>['manifest']>[0]> = {}) => ({
  origin: 'https://gitea.example.com',
  name: 'vibemachine-hq/vibemachine',
  tag: '0.5.0-arm64',
  username: 'vibem-bot',
  password: PASSWORD,
  ...over,
});

/** A Gitea-like registry: bearer challenge, token for Basic credentials, the manifest for that token. */
function bearerRegistry(tags: Set<string>) {
  return fakeFetch((url, h) => {
    if (url.pathname === '/v2/token') {
      const want = `Basic ${Buffer.from(`vibem-bot:${PASSWORD}`).toString('base64')}`;
      if (h.authorization !== want) return new Response('no', { status: 401 });
      expect(url.searchParams.get('scope')).toBe('repository:vibemachine-hq/vibemachine:pull');
      return Response.json({ token: 'registry-jwt' });
    }
    if (h.authorization !== 'Bearer registry-jwt') {
      return new Response('', {
        status: 401,
        headers: {
          'www-authenticate': 'Bearer realm="https://gitea.example.com/v2/token",service="container_registry"',
        },
      });
    }
    const tag = url.pathname.split('/manifests/')[1]!;
    if (!tags.has(tag)) return new Response('{"errors":[]}', { status: 404 });
    return new Response(JSON.stringify(MANIFEST), { headers: { 'docker-content-digest': `sha256:${'a'.repeat(64)}` } });
  });
}

describe('httpTagLookup (task VM-279)', () => {
  it('bearer flow: token with the credentials, then the manifest with digest and size; 404 → null', async () => {
    const reg = bearerRegistry(new Set(['0.5.0-arm64']));
    const lookup = httpTagLookup({ fetch: reg.f });
    expect(await lookup.manifest(input())).toEqual({ digest: `sha256:${'a'.repeat(64)}`, size_bytes: 312_001_000 });
    expect(reg.calls.map((c) => new URL(c.url).pathname)).toEqual([
      '/v2/vibemachine-hq/vibemachine/manifests/0.5.0-arm64',
      '/v2/token',
      '/v2/vibemachine-hq/vibemachine/manifests/0.5.0-arm64',
    ]);
    expect(reg.calls[0]!.headers.accept).toContain('application/vnd.oci.image.manifest.v1+json');
    expect(await lookup.manifest(input({ tag: '0.5.0-amd64' }))).toBeNull();
  });

  it('wrong credentials → unauthorized, without the password in the message', async () => {
    const reg = bearerRegistry(new Set());
    const err = await httpTagLookup({ fetch: reg.f })
      .manifest(input({ password: 'wrong' }))
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TagLookupError);
    expect(err).toMatchObject({ reason: 'unauthorized' });
    expect(String((err as Error).message)).not.toContain(PASSWORD);
  });

  it('anonymous pull of a public registry: token without credentials', async () => {
    const reg = fakeFetch((url, h) => {
      if (url.pathname === '/token') {
        expect(h.authorization).toBeUndefined();
        return Response.json({ access_token: 'anon' });
      }
      if (h.authorization !== 'Bearer anon') {
        return new Response('', {
          status: 401,
          headers: {
            'www-authenticate': 'Bearer realm="https://auth.example.com/token",service="reg",scope="repository:x:pull"',
          },
        });
      }
      return new Response(JSON.stringify({ manifests: [] }));
    });
    const info = await httpTagLookup({ fetch: reg.f }).manifest(input({ username: null, password: null }));
    // An index has no size; the digest is computed from the body when the header is missing.
    expect(info).toMatchObject({ size_bytes: null, digest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/) });
    expect(new URL(reg.calls[1]!.url).searchParams.get('scope')).toBe('repository:x:pull');
  });

  it('basic challenge; no credentials for a basic registry; unreachable; other statuses', async () => {
    const basic = fakeFetch((_u, h) =>
      h.authorization
        ? new Response(JSON.stringify(MANIFEST))
        : new Response('', { status: 401, headers: { 'www-authenticate': 'Basic realm="registry"' } }),
    );
    expect(await httpTagLookup({ fetch: basic.f }).manifest(input())).toMatchObject({ size_bytes: 312_001_000 });
    await expect(
      httpTagLookup({ fetch: basic.f }).manifest(input({ username: null, password: null })),
    ).rejects.toMatchObject({ reason: 'unauthorized' });
    const down = httpTagLookup({ fetch: () => Promise.reject(new Error('getaddrinfo ENOTFOUND')) });
    await expect(down.manifest(input())).rejects.toMatchObject({
      reason: 'unreachable',
      message: 'gitea.example.com is not reachable: getaddrinfo ENOTFOUND',
    });
    const broken = httpTagLookup({ fetch: () => Promise.resolve(new Response('', { status: 500 })) });
    await expect(broken.manifest(input())).rejects.toMatchObject({ reason: 'failed' });
    const denied = httpTagLookup({ fetch: () => Promise.resolve(new Response('', { status: 403 })) });
    await expect(denied.manifest(input())).rejects.toMatchObject({ reason: 'unauthorized' });
  });

  it('parseChallenge and manifestSize', () => {
    expect(parseChallenge('Bearer realm="https://r/t",service="s",scope="repository:a/b:pull,push"')).toEqual({
      scheme: 'bearer',
      params: { realm: 'https://r/t', service: 's', scope: 'repository:a/b:pull,push' },
    });
    expect(parseChallenge(null)).toBeNull();
    expect(manifestSize(MANIFEST)).toBe(312_001_000);
    expect(manifestSize({ layers: [{}] })).toBeNull();
    expect(manifestSize(null)).toBeNull();
  });
});
