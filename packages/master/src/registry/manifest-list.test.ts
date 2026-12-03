// Multi-arch manifest written by the master (VM-456) against the real built-in registry, reached in process.
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RegistryTokens } from './builtin/auth.js';
import { BUILTIN_REGISTRY_ORIGIN, inProcessFetch, registerBuiltinRegistry } from './builtin/http.js';
import { RegistryStore } from './builtin/store.js';
import { httpManifestLists } from './manifest-list.js';

const sha = (b: Buffer | string) => `sha256:${createHash('sha256').update(b).digest('hex')}`;
const NAME = 'vibemachine/vibemachine';
const DOCKER_IMAGE = 'application/vnd.docker.distribution.manifest.v2+json';
const OCI_IMAGE = 'application/vnd.oci.image.manifest.v1+json';
const OCI_INDEX = 'application/vnd.oci.image.index.v1+json';

let app: FastifyInstance;
let dir: string;
let tokens: RegistryTokens;
let f: (url: string, init: RequestInit) => Promise<Response>;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'vibem-manifest-list-'));
  tokens = new RegistryTokens({ dir: join(dir, 'registry') });
  app = Fastify();
  registerBuiltinRegistry(app, {
    store: new RegistryStore(join(dir, 'registry')),
    tokens,
    apiGrant: () => undefined,
    nodeImageRepo: () => NAME,
  });
  await app.ready();
  f = inProcessFetch(
    () => app,
    () => `Bearer ${tokens.mint({ sub: 'master', repos: ['*'], actions: ['pull', 'push'], ttlMs: 60_000 })}`,
    () => Promise.reject(new Error('no network')),
  );
});

afterAll(async () => {
  await app.close();
  rmSync(dir, { recursive: true, force: true });
});

const url = (path: string) => `${BUILTIN_REGISTRY_ORIGIN}/v2/${NAME}${path}`;

async function blob(content: Buffer): Promise<{ digest: string; size: number }> {
  const digest = sha(content);
  const res = await f(url(`/blobs/uploads/?digest=${digest}`), {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream' },
    body: content,
  });
  expect(res.status).toBe(201);
  return { digest, size: content.length };
}

async function manifest(ref: string, doc: object, mediaType: string): Promise<{ digest: string; size: number }> {
  const body = Buffer.from(JSON.stringify(doc));
  const res = await f(url(`/manifests/${ref}`), { method: 'PUT', headers: { 'content-type': mediaType }, body });
  expect(res.status).toBe(201);
  return { digest: sha(body), size: body.length };
}

async function image(arch: string, mediaType: string, tag?: string) {
  const config = await blob(Buffer.from(JSON.stringify({ architecture: arch, os: 'linux' })));
  const layer = await blob(Buffer.from(`layer ${arch} ${mediaType}`));
  return manifest(
    tag ?? `${arch}-image`,
    { schemaVersion: 2, mediaType, config: { mediaType: 'x', ...config }, layers: [{ mediaType: 'y', ...layer }] },
    mediaType,
  );
}

const input = { origin: BUILTIN_REGISTRY_ORIGIN, name: NAME, username: null, password: null };

describe('multi-arch manifest on the master (VM-456)', () => {
  it('skips while an architecture is missing, then writes the index from a plain image and a BuildKit index', async () => {
    const lists = httpManifestLists({ fetch: f });
    // amd64: a plain Docker image manifest under its tag.
    const amd = await image('amd64', DOCKER_IMAGE, '1.0.0-amd64');
    const skipped = await lists.push({ ...input, version: '1.0.0', arches: ['amd64', 'arm64'] });
    expect(skipped).toEqual({
      status: 'skipped',
      digest: null,
      reason: expect.stringMatching(/^no image for arm64 in the registry yet/),
    });

    // arm64: what BuildKit pushes with provenance — an index of the image and an attestation manifest.
    const arm = await image('arm64', OCI_IMAGE, 'arm64-image');
    const att = await image('unknown', OCI_IMAGE, 'attestation');
    await manifest(
      '1.0.0-arm64',
      {
        schemaVersion: 2,
        mediaType: OCI_INDEX,
        manifests: [
          { mediaType: OCI_IMAGE, ...arm, platform: { architecture: 'arm64', os: 'linux', variant: 'v8' } },
          {
            mediaType: OCI_IMAGE,
            ...att,
            platform: { architecture: 'unknown', os: 'unknown' },
            annotations: {
              'vnd.docker.reference.type': 'attestation-manifest',
              'vnd.docker.reference.digest': arm.digest,
            },
          },
        ],
      },
      OCI_INDEX,
    );

    const pushed = await lists.push({ ...input, version: '1.0.0', arches: ['arm64', 'amd64'] });
    expect(pushed).toMatchObject({ status: 'pushed', reason: null, digest: expect.stringMatching(/^sha256:/) });
    const res = await f(url('/manifests/1.0.0'), { method: 'GET', headers: { accept: OCI_INDEX } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      schemaVersion: 2,
      mediaType: OCI_INDEX,
      manifests: [
        { mediaType: DOCKER_IMAGE, ...amd, platform: { architecture: 'amd64', os: 'linux' } },
        { mediaType: OCI_IMAGE, ...arm, platform: { architecture: 'arm64', os: 'linux', variant: 'v8' } },
      ],
    });
  });

  it('a failing lookup is reported as failed with its reason, never as a missing image', async () => {
    const answering = (status: number) =>
      httpManifestLists({ fetch: () => Promise.resolve(new Response('nope', { status })) });
    const denied = await answering(403).push({ ...input, version: '2.0.0', arches: ['amd64'] });
    expect(denied).toEqual({ status: 'failed', digest: null, reason: 'the registry answered 403 for 2.0.0-amd64' });
    const down = await httpManifestLists({ fetch: () => Promise.reject(new Error('x509: unknown authority')) }).push({
      ...input,
      origin: 'https://10.0.1.5:3100',
      version: '2.0.0',
      arches: ['amd64'],
    });
    expect(down.status).toBe('failed');
    expect(down.reason).toMatch(/10\.0\.1\.5:3100 is not reachable: x509/);
  });

  it('a refused write is failed with the registry answer; the password never shows', async () => {
    const lists = httpManifestLists({
      fetch: (u, init) =>
        init.method === 'PUT' ? Promise.resolve(new Response('denied for s3cret', { status: 403 })) : f(u, init),
    });
    await image('amd64', DOCKER_IMAGE, '3.0.0-amd64');
    const r = await lists.push({ ...input, password: 's3cret', version: '3.0.0', arches: ['amd64'] });
    expect(r).toEqual({
      status: 'failed',
      digest: null,
      reason: 'the registry refused the manifest (403): denied for ***',
    });
  });

  it('retag (VM-533): the moving aliases name the same manifest (same digest); a missing source is skipped', async () => {
    const lists = httpManifestLists({ fetch: f });
    const built = await image('arm64', DOCKER_IMAGE, '4.0.0-3ecb144f-arm64');
    const r = await lists.retag!({ ...input, from: '4.0.0-3ecb144f-arm64', to: ['4.0.0-arm64', 'latest-arm64'] });
    expect(r).toEqual({ status: 'pushed', reason: null });
    for (const tag of ['4.0.0-arm64', 'latest-arm64']) {
      const res = await f(url(`/manifests/${tag}`), { method: 'GET', headers: { accept: DOCKER_IMAGE } });
      expect(res.status, tag).toBe(200);
      expect(sha(Buffer.from(await res.arrayBuffer()))).toBe(built.digest);
    }
    expect(await lists.retag!({ ...input, from: '4.0.0-ffffffff-arm64', to: ['4.0.0-arm64'] })).toEqual({
      status: 'skipped',
      reason: '4.0.0-ffffffff-arm64 is not in the registry',
    });
  });
});
