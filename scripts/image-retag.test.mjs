// scripts/image-retag.mjs (VM-1589): a release copies the main build's index to its tags, byte for byte.
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { parseImage, retag, VERIFY_ATTEMPTS, VERIFY_DELAY_MS } from './image-retag.mjs';

const IMAGE = 'ghcr.io/vibemachine-hq/vibemachine';
const COMMIT = '0123456789abcdef0123456789abcdef01234567';
const INDEX = 'application/vnd.oci.image.index.v1+json';

const indexOf = (arches = ['amd64', 'arm64'], revision = COMMIT) =>
  JSON.stringify({
    schemaVersion: 2,
    mediaType: INDEX,
    manifests: [
      ...arches.map((a, i) => ({
        digest: `sha256:${String(i).repeat(64)}`,
        platform: { os: 'linux', architecture: a },
      })),
      // A BuildKit attestation manifest: copied with the index.
      { digest: `sha256:${'f'.repeat(64)}`, platform: { os: 'unknown', architecture: 'unknown' } },
    ],
    annotations: { 'org.opencontainers.image.revision': revision },
  });
const sha256 = (s) => `sha256:${createHash('sha256').update(s).digest('hex')}`;

/** A registry with a bearer challenge; `store` maps tag → {type, bytes}. */
function registry(store) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    const method = init.method ?? 'GET';
    calls.push(`${method} ${url}`);
    if (url.startsWith('https://ghcr.io/token')) {
      const q = new URL(url).searchParams;
      expect(q.get('scope')).toBe('repository:vibemachine-hq/vibemachine:pull,push');
      expect(init.headers?.Authorization).toBe(`Basic ${Buffer.from('bot:tok').toString('base64')}`); // secret-scan: allow (fake)
      return Response.json({ token: 'bearer-1' }); // secret-scan: allow (fake)
    }
    if (init.headers?.Authorization !== 'Bearer bearer-1') {
      return new Response('', {
        status: 401,
        headers: { 'www-authenticate': 'Bearer realm="https://ghcr.io/token",service="ghcr.io"' },
      });
    }
    const tag = url.slice(url.lastIndexOf('/') + 1);
    if (method === 'PUT') {
      const bytes = Buffer.from(init.body).toString('utf8');
      store[tag] = { type: init.headers['Content-Type'], bytes };
      return new Response('', { status: 201, headers: { 'docker-content-digest': sha256(bytes) } });
    }
    const m = store[tag];
    if (!m) return new Response('{"errors":[{"code":"MANIFEST_UNKNOWN"}]}', { status: 404 });
    const headers = { 'content-type': m.type, 'docker-content-digest': sha256(m.bytes) };
    return new Response(method === 'HEAD' ? null : m.bytes, { status: 200, headers });
  };
  return { fetch, calls };
}

const quiet = { sleep: async () => {}, log: () => {} };
const opts = (fetch, extra = {}) => ({
  image: IMAGE,
  user: 'bot',
  token: 'tok',
  fetch,
  commit: COMMIT,
  ...quiet,
  ...extra,
}); // secret-scan: allow (fake)

describe('image retag (VM-1589)', () => {
  it('copies sha-<short> to the release tags: same bytes, same digest, attestations included', async () => {
    const bytes = indexOf();
    const store = { 'sha-01234567': { type: INDEX, bytes } };
    const { fetch, calls } = registry(store);
    const out = await retag(opts(fetch, { source: 'sha-01234567', tags: ['v0.5.2', 'latest'] }));
    expect(out.digest).toBe(sha256(bytes));
    expect(store['v0.5.2']).toEqual({ type: INDEX, bytes });
    expect(store.latest).toEqual({ type: INDEX, bytes });
    // One token for pull and push; nothing else but manifests.
    expect(calls.filter((c) => c.includes('/token')).length).toBe(1);
    expect(calls.every((c) => c.includes('/token') || c.includes('/v2/vibemachine-hq/vibemachine/manifests/'))).toBe(
      true,
    );
  });

  it('a commit without a main build fails with a clear message, nothing pushed', async () => {
    const store = {};
    const { fetch } = registry(store);
    await expect(retag(opts(fetch, { source: 'sha-01234567', tags: ['v0.5.2'] }))).rejects.toThrow(
      'ghcr.io/vibemachine-hq/vibemachine:sha-01234567 does not exist: the commit was never published by a main push',
    );
    expect(store).toEqual({});
  });

  it('refuses a single-arch source, a missing arch and a build of another commit', async () => {
    const single = { type: 'application/vnd.oci.image.manifest.v1+json', bytes: '{"schemaVersion":2}' };
    const cases = [
      [single, 'is no multi-arch index'],
      [{ type: INDEX, bytes: indexOf(['amd64']) }, 'has no linux/arm64 image'],
      [{ type: INDEX, bytes: indexOf(undefined, 'e'.repeat(40)) }, `was built from ${'e'.repeat(40)}, not ${COMMIT}`],
    ];
    for (const [src, message] of cases) {
      const store = { 'sha-01234567': src };
      const { fetch } = registry(store);
      await expect(retag(opts(fetch, { source: 'sha-01234567', tags: ['v0.5.2'] }))).rejects.toThrow(message);
      expect(store['v0.5.2']).toBeUndefined();
    }
  });

  it('a push the registry refuses or a tag that ends on another digest fails', async () => {
    const store = { 'sha-01234567': { type: INDEX, bytes: indexOf() } };
    const { fetch } = registry(store);
    const refusing = async (url, init = {}) =>
      init.method === 'PUT' ? new Response('denied', { status: 403 }) : fetch(url, init);
    await expect(retag(opts(refusing, { source: 'sha-01234567', tags: ['v0.5.2'] }))).rejects.toThrow(
      'push refused (HTTP 403): denied',
    );
    const drifting = async (url, init = {}) =>
      init.method === 'HEAD'
        ? new Response(null, { status: 200, headers: { 'docker-content-digest': `sha256:${'9'.repeat(64)}` } })
        : fetch(url, init);
    await expect(retag(opts(drifting, { source: 'sha-01234567', tags: ['v0.5.2'] }))).rejects.toThrow(
      `is sha256:${'9'.repeat(64)} after the copy`,
    );
  });

  /** Answers the first `stale` read-backs with the tag's previous digest, as GHCR did for v0.5.3's `latest`. */
  const staleReads = (fetch, stale) => {
    const seen = { heads: 0, puts: 0 };
    const old = `sha256:${'2'.repeat(64)}`;
    const wrapped = async (url, init = {}) => {
      if (init.method === 'PUT') seen.puts++;
      if (init.method === 'HEAD' && ++seen.heads <= stale)
        return new Response(null, { status: 200, headers: { 'content-type': INDEX, 'docker-content-digest': old } });
      return fetch(url, init);
    };
    return { fetch: wrapped, seen, old };
  };

  it('a stale first read after the push is read again and logged with both digests and types (VM-2219)', async () => {
    const bytes = indexOf();
    const { fetch, seen, old } = staleReads(registry({ 'sha-01234567': { type: INDEX, bytes } }).fetch, 1);
    const sleeps = [];
    const lines = [];
    const out = await retag(
      opts(fetch, {
        source: 'sha-01234567',
        tags: ['latest'],
        sleep: async (ms) => sleeps.push(ms),
        log: (l) => lines.push(l),
      }),
    );
    expect(out.digest).toBe(sha256(bytes));
    expect(seen).toEqual({ heads: 2, puts: 1 });
    expect(sleeps).toEqual([VERIFY_DELAY_MS]);
    const want = `expected ${sha256(bytes)} (${INDEX})`;
    expect(lines).toEqual([
      `${IMAGE}:latest read 1/${VERIFY_ATTEMPTS}: ${old} (${INDEX}), ${want}`,
      `${IMAGE}:latest read 2/${VERIFY_ATTEMPTS}: ${sha256(bytes)} (${INDEX}), ${want}`,
    ]);
  });

  it('a tag that stays on another digest fails after a bounded number of reads (VM-2219)', async () => {
    const { fetch, seen, old } = staleReads(
      registry({ 'sha-01234567': { type: INDEX, bytes: indexOf() } }).fetch,
      Infinity,
    );
    await expect(retag(opts(fetch, { source: 'sha-01234567', tags: ['latest'] }))).rejects.toThrow(
      `latest is ${old} after the copy`,
    );
    expect(seen).toEqual({ heads: VERIFY_ATTEMPTS, puts: 1 });
  });

  it('parses registry images and refuses a tagged or local one', () => {
    expect(parseImage(IMAGE)).toEqual({ host: 'ghcr.io', repo: 'vibemachine-hq/vibemachine' });
    expect(parseImage('localhost:5000/x/y')).toEqual({ host: 'localhost:5000', repo: 'x/y' });
    expect(() => parseImage('vibemachine')).toThrow('not a registry image');
    expect(() => parseImage(`${IMAGE}:v0.5.2`)).toThrow('not a registry image');
  });
});
