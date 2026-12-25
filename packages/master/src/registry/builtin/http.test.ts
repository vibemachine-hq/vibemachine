// Distribution API of the built-in registry (task VM-292): a fetch-based client against a real listening server,
// with the conformance cases Docker and BuildKit rely on (pull, push monolithic/chunked/streamed, mount, index,
// HEAD sizes, ranges, delete, tags paging, auth) plus storage garbage collection.
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { listenOnTestPort } from '../../../test/ports.js';
import { RegistryTokens } from './auth.js';
import { BUILTIN_REGISTRY_ORIGIN, inProcessFetch, registerBuiltinRegistry } from './http.js';
import { RegistryStore } from './store.js';

const sha = (b: Buffer | string) => `sha256:${createHash('sha256').update(b).digest('hex')}`;
const basic = (secret: string) => `Basic ${Buffer.from(`any:${secret}`).toString('base64')}`;

let app: FastifyInstance;
let base: string;
let dir: string;
let store: RegistryStore;
let tokens: RegistryTokens;
const OWNER = 'vbm_owner';
const NODE = 'vbm_node';
const JOIN = 'vbm_join';
const owner = { authorization: basic(OWNER) };

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'vibem-registry-'));
  store = new RegistryStore(join(dir, 'registry'));
  tokens = new RegistryTokens({ dir: join(dir, 'registry') });
  // Undici keeps client sockets alive; close them so afterAll does not wait on them under load.
  app = Fastify({ forceCloseConnections: true });
  // Other routes of the master keep their JSON parser.
  app.post('/api/echo', async (req) => req.body);
  registerBuiltinRegistry(app, {
    store,
    tokens,
    apiGrant: (s) =>
      s === OWNER ? { kind: 'owner' } : s === NODE ? { kind: 'node' } : s === JOIN ? { kind: 'join' } : undefined,
  });
  // Retries EADDRINUSE: another worker may take the port between the check and the bind (VM-730).
  const port = await listenOnTestPort((p) => app.listen({ port: p, host: '127.0.0.1' }));
  base = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  await app.close();
  rmSync(dir, { recursive: true, force: true });
});

const req = (path: string, init: RequestInit = {}) =>
  fetch(`${base}${path}`, { ...init, headers: { ...owner, ...(init.headers as Record<string, string>) } });

/** Pushes a blob monolithically (POST ?digest=). */
async function pushBlob(name: string, content: Buffer): Promise<string> {
  const digest = sha(content);
  const res = await req(`/v2/${name}/blobs/uploads/?digest=${digest}`, {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream' },
    body: content,
  });
  expect(res.status).toBe(201);
  return digest;
}

async function pushImage(name: string, tag: string, layer = Buffer.from(`layer of ${name}:${tag}`)) {
  const config = Buffer.from(JSON.stringify({ architecture: 'arm64', os: 'linux', created: '2026-12-01T00:00:00Z' }));
  const cd = await pushBlob(name, config);
  const ld = await pushBlob(name, layer);
  const manifest = Buffer.from(
    JSON.stringify({
      schemaVersion: 2,
      mediaType: 'application/vnd.oci.image.manifest.v1+json',
      config: { mediaType: 'application/vnd.oci.image.config.v1+json', digest: cd, size: config.length },
      layers: [{ mediaType: 'application/vnd.oci.image.layer.v1.tar+gzip', digest: ld, size: layer.length }],
    }),
  );
  const res = await req(`/v2/${name}/manifests/${tag}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/vnd.oci.image.manifest.v1+json' },
    body: manifest,
  });
  expect(res.status).toBe(201);
  expect(res.headers.get('docker-content-digest')).toBe(sha(manifest));
  return { digest: sha(manifest), manifest, layer: ld, config: cd };
}

describe('built-in registry: base and auth', () => {
  it('GET /v2/ challenges with Basic and accepts a credential', async () => {
    const anon = await fetch(`${base}/v2/`);
    expect(anon.status).toBe(401);
    expect(anon.headers.get('www-authenticate')).toMatch(/^Basic realm=/);
    expect(((await anon.json()) as { errors: { code: string }[] }).errors[0]!.code).toBe('UNAUTHORIZED');
    const ok = await req('/v2/');
    expect(ok.status).toBe(200);
    expect(ok.headers.get('docker-distribution-api-version')).toBe('registry/2.0');
    expect((await fetch(`${base}/v2/`, { headers: { authorization: basic('wrong') } })).status).toBe(401);
  });

  it('a join token gets nothing (VM-1581); a node token pulls and pushes but never deletes', async () => {
    const img = await pushImage('vibemachine/vibemachine', '1.0.0-arm64');
    await pushImage('vibemachine/proj-run', 'k1');
    const join = { authorization: basic(JOIN) };
    expect((await fetch(`${base}/v2/vibemachine/vibemachine/manifests/1.0.0-arm64`, { headers: join })).status).toBe(
      401,
    );
    expect((await fetch(`${base}/v2/vibemachine/proj-run/manifests/k1`, { headers: join })).status).toBe(401);
    const push = await fetch(`${base}/v2/vibemachine/vibemachine/blobs/uploads/`, { method: 'POST', headers: join });
    expect(push.status).toBe(401);
    const node = { authorization: basic(NODE) };
    expect((await fetch(`${base}/v2/vibemachine/other/blobs/uploads/`, { method: 'POST', headers: node })).status).toBe(
      202,
    );
    const del = await fetch(`${base}/v2/vibemachine/vibemachine/manifests/${img.digest}`, {
      method: 'DELETE',
      headers: node,
    });
    expect(del.status).toBe(403);
    expect((await fetch(`${base}/v2/_catalog`, { headers: node })).status).toBe(403);
  });

  it('signed registry tokens grant their repositories and actions until they expire', async () => {
    await pushImage('vibemachine/proj-web', 'v1');
    const t = tokens.mint({
      sub: 'test',
      repos: ['vibemachine/proj-*', 'vibemachine/proj-web'],
      actions: ['pull'],
      ttlMs: 60_000,
    });
    const h = { authorization: basic(t) };
    expect((await fetch(`${base}/v2/vibemachine/proj-web/manifests/v1`, { headers: h })).status).toBe(200);
    expect((await fetch(`${base}/v2/vibemachine/proj-web/blobs/uploads/`, { method: 'POST', headers: h })).status).toBe(
      403,
    );
    const wide = tokens.mint({ sub: 'x', repos: ['vibemachine/*'], actions: ['pull'], ttlMs: 60_000 });
    expect(
      (await fetch(`${base}/v2/vibemachine/proj-web/tags/list`, { headers: { authorization: basic(wide) } })).status,
    ).toBe(200);
    const expired = new RegistryTokens({ dir: join(dir, 'registry') }, () => Date.now() - 120_000).mint({
      sub: 'old',
      repos: ['*'],
      actions: ['pull'],
      ttlMs: 60_000,
    });
    expect((await fetch(`${base}/v2/`, { headers: { authorization: basic(expired) } })).status).toBe(401);
    const forged = `${t.slice(0, -4)}AAAA`;
    expect((await fetch(`${base}/v2/`, { headers: { authorization: basic(forged) } })).status).toBe(401);
  });
});

describe('built-in registry: blobs', () => {
  it('chunked upload: POST, PATCH with Content-Range, status GET, PUT ?digest= completes', async () => {
    const name = 'ns/chunked';
    const a = Buffer.from('hello ');
    const b = Buffer.from('world');
    const start = await req(`/v2/${name}/blobs/uploads/`, { method: 'POST' });
    expect(start.status).toBe(202);
    const loc = start.headers.get('location')!;
    expect(loc).toMatch(/^\/v2\/ns\/chunked\/blobs\/uploads\/[0-9a-f-]{36}$/);
    expect(start.headers.get('docker-upload-uuid')).toBeTruthy();
    const p1 = await req(loc, {
      method: 'PATCH',
      headers: { 'content-type': 'application/octet-stream', 'content-range': `0-${a.length - 1}` },
      body: a,
    });
    expect(p1.status).toBe(202);
    expect(p1.headers.get('range')).toBe(`0-${a.length - 1}`);
    // A chunk out of order is refused with 416.
    const bad = await req(loc, {
      method: 'PATCH',
      headers: { 'content-type': 'application/octet-stream', 'content-range': '0-4' },
      body: b,
    });
    expect(bad.status).toBe(416);
    const p2 = await req(loc, {
      method: 'PATCH',
      headers: {
        'content-type': 'application/octet-stream',
        'content-range': `${a.length}-${a.length + b.length - 1}`,
      },
      body: b,
    });
    expect(p2.status).toBe(202);
    const status = await req(loc);
    expect(status.status).toBe(204);
    expect(status.headers.get('range')).toBe(`0-${a.length + b.length - 1}`);
    const digest = sha(Buffer.concat([a, b]));
    const done = await req(`${loc}?digest=${digest}`, { method: 'PUT' });
    expect(done.status).toBe(201);
    expect(done.headers.get('docker-content-digest')).toBe(digest);
    expect(done.headers.get('location')).toBe(`/v2/${name}/blobs/${digest}`);
    const head = await req(`/v2/${name}/blobs/${digest}`, { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(head.headers.get('content-length')).toBe('11');
    expect(head.headers.get('docker-content-digest')).toBe(digest);
    const get = await req(`/v2/${name}/blobs/${digest}`);
    expect(await get.text()).toBe('hello world');
    const range = await req(`/v2/${name}/blobs/${digest}`, { headers: { range: 'bytes=6-' } });
    expect(range.status).toBe(206);
    expect(range.headers.get('content-range')).toBe('bytes 6-10/11');
    expect(await range.text()).toBe('world');
  });

  it('streamed upload (PATCH without Content-Range) and the final chunk in the PUT', async () => {
    const name = 'ns/streamed';
    const loc = (await req(`/v2/${name}/blobs/uploads/`, { method: 'POST' })).headers.get('location')!;
    expect((await req(loc, { method: 'PATCH', body: Buffer.from('abc') })).status).toBe(202);
    const digest = sha('abcdef');
    const put = await req(`${loc}?digest=${digest}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/octet-stream' },
      body: Buffer.from('def'),
    });
    expect(put.status).toBe(201);
    expect(await (await req(`/v2/${name}/blobs/${digest}`)).text()).toBe('abcdef');
  });

  it('a wrong digest fails the upload with DIGEST_INVALID; a deleted upload is unknown', async () => {
    const name = 'ns/bad';
    const res = await req(`/v2/${name}/blobs/uploads/?digest=${sha('other')}`, { method: 'POST', body: 'content' });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { errors: { code: string }[] }).errors[0]!.code).toBe('DIGEST_INVALID');
    const loc = (await req(`/v2/${name}/blobs/uploads/`, { method: 'POST' })).headers.get('location')!;
    expect((await req(loc, { method: 'DELETE' })).status).toBe(204);
    const gone = await req(loc);
    expect(gone.status).toBe(404);
    expect(((await gone.json()) as { errors: { code: string }[] }).errors[0]!.code).toBe('BLOB_UPLOAD_UNKNOWN');
    const unsupported = await req(`/v2/${name}/blobs/sha512:${'a'.repeat(128)}`);
    expect(unsupported.status).toBe(400);
  });

  it('blobs are per repository; a cross-repository mount links an existing one (201) and else starts an upload', async () => {
    const digest = await pushBlob('ns/src', Buffer.from('shared layer'));
    expect((await req(`/v2/ns/dst/blobs/${digest}`, { method: 'HEAD' })).status).toBe(404);
    const mount = await req(`/v2/ns/dst/blobs/uploads/?mount=${digest}&from=ns/src`, { method: 'POST' });
    expect(mount.status).toBe(201);
    expect(mount.headers.get('docker-content-digest')).toBe(digest);
    expect((await req(`/v2/ns/dst/blobs/${digest}`, { method: 'HEAD' })).status).toBe(200);
    const miss = await req(`/v2/ns/dst2/blobs/uploads/?mount=${sha('nope')}&from=ns/src`, { method: 'POST' });
    expect(miss.status).toBe(202);
    expect(miss.headers.get('location')).toMatch(/uploads\//);
    expect((await req(`/v2/ns/dst/blobs/${digest}`, { method: 'DELETE' })).status).toBe(202);
    expect((await req(`/v2/ns/dst/blobs/${digest}`, { method: 'HEAD' })).status).toBe(404);
  });

  it('invalid names are refused', async () => {
    const res = await req('/v2/Bad..Name/blobs/uploads/', { method: 'POST' });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { errors: { code: string }[] }).errors[0]!.code).toBe('NAME_INVALID');
    expect((await req('/v2/a/../b/tags/list')).status).toBeGreaterThanOrEqual(400);
  });
});

describe('built-in registry: manifests and tags', () => {
  it('GET and HEAD by tag and by digest carry the media type, digest and length', async () => {
    const img = await pushImage('ns/app', 'v1');
    for (const ref of ['v1', img.digest]) {
      const head = await req(`/v2/ns/app/manifests/${ref}`, { method: 'HEAD' });
      expect(head.status).toBe(200);
      expect(head.headers.get('content-type')).toBe('application/vnd.oci.image.manifest.v1+json');
      expect(head.headers.get('docker-content-digest')).toBe(img.digest);
      expect(head.headers.get('content-length')).toBe(String(img.manifest.length));
      const get = await req(`/v2/ns/app/manifests/${ref}`);
      expect(Buffer.from(await get.arrayBuffer()).equals(img.manifest)).toBe(true);
    }
    const missing = await req('/v2/ns/app/manifests/nope');
    expect(missing.status).toBe(404);
    expect(((await missing.json()) as { errors: { code: string }[] }).errors[0]!.code).toBe('MANIFEST_UNKNOWN');
  });

  it('a manifest referencing an unknown blob is MANIFEST_BLOB_UNKNOWN; a digest mismatch is DIGEST_INVALID', async () => {
    const body = JSON.stringify({
      schemaVersion: 2,
      mediaType: 'application/vnd.docker.distribution.manifest.v2+json',
      config: { digest: sha('missing config'), size: 1 },
      layers: [],
    });
    const res = await req('/v2/ns/broken/manifests/v1', {
      method: 'PUT',
      headers: { 'content-type': 'application/vnd.docker.distribution.manifest.v2+json' },
      body,
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { errors: { code: string }[] }).errors[0]!.code).toBe('MANIFEST_BLOB_UNKNOWN');
    const img = await pushImage('ns/dm', 'v1');
    const mismatch = await req(`/v2/ns/dm/manifests/${sha('x')}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/vnd.oci.image.manifest.v1+json' },
      body: img.manifest,
    });
    expect(mismatch.status).toBe(400);
    const invalid = await req('/v2/ns/dm/manifests/v2', { method: 'PUT', body: 'not json' });
    expect(invalid.status).toBe(400);
  });

  it('an image index (multi-arch) is stored once its manifests are there', async () => {
    const amd = await pushImage('ns/multi', '1.0-amd64', Buffer.from('amd64 layer'));
    const arm = await pushImage('ns/multi', '1.0-arm64', Buffer.from('arm64 layer'));
    const index = {
      schemaVersion: 2,
      mediaType: 'application/vnd.docker.distribution.manifest.list.v2+json',
      manifests: [
        {
          mediaType: 'application/vnd.oci.image.manifest.v1+json',
          digest: amd.digest,
          size: amd.manifest.length,
          platform: { architecture: 'amd64', os: 'linux' },
        },
        {
          mediaType: 'application/vnd.oci.image.manifest.v1+json',
          digest: arm.digest,
          size: arm.manifest.length,
          platform: { architecture: 'arm64', os: 'linux' },
        },
      ],
    };
    const put = await req('/v2/ns/multi/manifests/1.0', {
      method: 'PUT',
      headers: { 'content-type': 'application/vnd.docker.distribution.manifest.list.v2+json' },
      body: JSON.stringify(index),
    });
    expect(put.status).toBe(201);
    const get = await req('/v2/ns/multi/manifests/1.0');
    expect(get.headers.get('content-type')).toBe('application/vnd.docker.distribution.manifest.list.v2+json');
    const unknownChild = await req('/v2/ns/multi/manifests/bad', {
      method: 'PUT',
      headers: { 'content-type': 'application/vnd.oci.image.index.v1+json' },
      body: JSON.stringify({ ...index, mediaType: undefined, manifests: [{ digest: sha('nope'), size: 1 }] }),
    });
    expect(unknownChild.status).toBe(400);
  });

  it('tags list with paging; deleting by digest removes its tags, by tag only the tag', async () => {
    const one = await pushImage('ns/tags', 'a');
    await req('/v2/ns/tags/manifests/b', {
      method: 'PUT',
      headers: { 'content-type': 'application/vnd.oci.image.manifest.v1+json' },
      body: one.manifest,
    });
    await pushImage('ns/tags', 'c', Buffer.from('another layer'));
    const all = (await (await req('/v2/ns/tags/tags/list')).json()) as { name: string; tags: string[] };
    expect(all).toEqual({ name: 'ns/tags', tags: ['a', 'b', 'c'] });
    const page = await req('/v2/ns/tags/tags/list?n=2');
    expect(((await page.json()) as { tags: string[] }).tags).toEqual(['a', 'b']);
    expect(page.headers.get('link')).toBe('</v2/ns/tags/tags/list?n=2&last=b>; rel="next"');
    const next = await req('/v2/ns/tags/tags/list?n=2&last=b');
    expect(((await next.json()) as { tags: string[] }).tags).toEqual(['c']);
    expect((await req('/v2/ns/tags/manifests/c', { method: 'DELETE' })).status).toBe(202);
    expect((await req(`/v2/ns/tags/manifests/${one.digest}`, { method: 'DELETE' })).status).toBe(202);
    expect(((await (await req('/v2/ns/tags/tags/list')).json()) as { tags: string[] }).tags).toEqual([]);
    expect((await req(`/v2/ns/tags/manifests/${one.digest}`)).status).toBe(404);
    expect((await req('/v2/ns/none/tags/list')).status).toBe(404);
  });

  it('the catalog lists repositories (owner) with paging', async () => {
    // Pushing the same image again is idempotent: each test pushes what it reads (VM-1528).
    await pushImage('ns/app', 'v1');
    await pushImage('vibemachine/vibemachine', '1.0.0-arm64');
    const body = (await (await req('/v2/_catalog')).json()) as { repositories: string[] };
    expect(body.repositories).toContain('ns/app');
    expect(body.repositories).toContain('vibemachine/vibemachine');
    const page = await req('/v2/_catalog?n=1');
    expect(((await page.json()) as { repositories: string[] }).repositories).toHaveLength(1);
    expect(page.headers.get('link')).toMatch(/rel="next"/);
  });

  it('other routes keep their own body parsing', async () => {
    const res = await fetch(`${base}/api/echo`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"a":1}',
    });
    expect(await res.json()).toEqual({ a: 1 });
  });
});

describe('built-in registry: in-process fetch, usage and garbage collection', () => {
  it('the master reaches its own registry in process with a minted token', async () => {
    await pushImage('ns/app', 'v1');
    const f = inProcessFetch(
      () => app,
      () => basic(tokens.mint({ sub: 'master', repos: ['*'], actions: ['pull'], catalog: true, ttlMs: 60_000 })),
      () => Promise.reject(new Error('no network')),
    );
    const res = await f(`${BUILTIN_REGISTRY_ORIGIN}/v2/ns/app/manifests/v1`, { method: 'GET' });
    expect(res.status).toBe(200);
    expect(res.headers.get('docker-content-digest')).toMatch(/^sha256:/);
    const head = await f(`${BUILTIN_REGISTRY_ORIGIN}/v2/ns/app/manifests/v1`, { method: 'HEAD' });
    expect(head.status).toBe(200);
    await expect(f('https://elsewhere.example.com/v2/', {})).rejects.toThrow('no network');
  });

  it('collect removes unreferenced blobs past the grace period and keeps referenced ones', async () => {
    await pushImage('ns/app', 'v1');
    const img = await pushImage('gc/app', 'v1', Buffer.from('gc layer'));
    const orphan = await pushBlob('gc/app', Buffer.from('orphan layer'));
    const before = await store.usage();
    expect(before.bytes).toBeGreaterThan(0);
    // Within the grace period nothing goes.
    expect((await store.collect({ graceMs: 3_600_000 })).blobs).toBe(0);
    await req(`/v2/gc/app/manifests/${img.digest}`, { method: 'DELETE' });
    const swept = await store.collect({ now: Date.now() + 2 * 3_600_000 });
    expect(swept.blobs).toBeGreaterThanOrEqual(1);
    expect((await req(`/v2/gc/app/blobs/${orphan}`, { method: 'HEAD' })).status).toBe(404);
    // Images still tagged elsewhere survive.
    expect((await req('/v2/ns/app/manifests/v1')).status).toBe(200);
    const blob = JSON.parse(Buffer.from(await (await req('/v2/ns/app/manifests/v1')).arrayBuffer()).toString()) as {
      layers: { digest: string }[];
    };
    expect((await req(`/v2/ns/app/blobs/${blob.layers[0]!.digest}`)).status).toBe(200);
  });

  it('a HEAD of a push keeps what it found from the collection, a reader does not (VM-2444)', async () => {
    const layer = Buffer.from('skipped layer');
    const img = await pushImage('gc/skip', 'v1', layer);
    const paths = [`/v2/gc/skip/blobs/${sha(layer)}`, `/v2/gc/skip/manifests/${img.digest}`];
    const pull = basic(tokens.mint({ sub: 'reader', repos: ['*'], actions: ['pull'], ttlMs: 60_000 }));
    const root = join(dir, 'registry');
    const collectAfter = async (method: string, authorization: string) => {
      const past = new Date(Date.now() - 2 * 3_600_000);
      for (const f of readdirSync(root, { recursive: true }) as string[]) utimesSync(join(root, f), past, past);
      for (const p of paths) {
        const res = await req(p, { method, headers: { authorization } });
        expect(res.status).toBe(200);
        await res.arrayBuffer();
      }
      await store.collect();
      return Promise.all(paths.map(async (p) => (await req(p, { method: 'HEAD' })).status));
    };
    expect((await req('/v2/gc/skip/manifests/v1', { method: 'DELETE' })).status).toBe(202);
    expect(await collectAfter('HEAD', basic(NODE))).toEqual([200, 200]);
    expect(await collectAfter('HEAD', pull)).toEqual([404, 404]);
    await pushImage('gc/skip', 'v1', layer);
    expect((await req('/v2/gc/skip/manifests/v1', { method: 'DELETE' })).status).toBe(202);
    expect(await collectAfter('GET', basic(OWNER))).toEqual([404, 404]);
  });
});
