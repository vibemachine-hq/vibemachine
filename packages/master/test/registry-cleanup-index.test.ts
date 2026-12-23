// The registry cleanup and multi-arch images (VM-2262, SPEC §17.40), with real pushes to the master's built-in registry:
// an index has no date of its own, it takes the one of its images, so the newest versions stay.
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { NodeTls } from '../src/tls/node-tls.js';
import { memoryDb } from './db.js';

let dir: string;
let mdb: MasterDatabase;
let app: FastifyInstance;
let owner: string;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'vibem-pipe-registry-'));
  mdb = memoryDb();
  const tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master', VIBEM_DATA_DIR: dir, VIBEM_PUBLIC_HOSTS: 'vm.example.com' }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens,
    nodeTls: new NodeTls({ dir: join(dir, 'tls'), local: () => ({ dns: ['localhost'], ips: ['127.0.0.1'] }) }),
  });
  mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
});
afterEach(async () => {
  await app.close();
  mdb.close();
  rmSync(dir, { recursive: true, force: true });
});

const IMAGE = 'application/vnd.oci.image.manifest.v1+json';
const INDEX = 'application/vnd.oci.image.index.v1+json';
const sha = (b: Buffer | string) => `sha256:${createHash('sha256').update(b).digest('hex')}`;
const auth = () => ({ authorization: `Basic ${Buffer.from(`vibem:${owner}`).toString('base64')}` });

async function put(name: string, reference: string, type: string, body: string): Promise<string> {
  const res = await app.inject({
    method: 'PUT',
    url: `/v2/${name}/manifests/${reference}`,
    headers: { ...auth(), 'content-type': type },
    payload: body,
  });
  expect(res.statusCode, res.body).toBe(201);
  return sha(body);
}

/** A single-architecture image; `reference` null = by its digest (a child of an index). */
async function image(name: string, reference: string | null, created: string, arch = 'amd64') {
  const config = Buffer.from(JSON.stringify({ architecture: arch, os: 'linux', created }));
  const layer = Buffer.from(`layer ${name} ${arch} ${created}`);
  for (const blob of [config, layer]) {
    const res = await app.inject({
      method: 'POST',
      url: `/v2/${name}/blobs/uploads/?digest=${sha(blob)}`,
      headers: { ...auth(), 'content-type': 'application/octet-stream' },
      payload: blob,
    });
    expect(res.statusCode).toBe(201);
  }
  const body = JSON.stringify({
    schemaVersion: 2,
    mediaType: IMAGE,
    config: { mediaType: 'application/vnd.oci.image.config.v1+json', digest: sha(config), size: config.length },
    layers: [{ mediaType: 'application/vnd.oci.image.layer.v1.tar+gzip', digest: sha(layer), size: layer.length }],
  });
  await put(name, reference ?? sha(body), IMAGE, body);
  return { mediaType: IMAGE, digest: sha(body), size: body.length, platform: { architecture: arch, os: 'linux' } };
}

/** What `docker buildx build --push` writes: the images by digest and an index under the tag. */
async function index(name: string, tag: string, created: string) {
  const manifests = [await image(name, null, created, 'amd64'), await image(name, null, created, 'arm64')];
  await put(name, tag, INDEX, JSON.stringify({ schemaVersion: 2, mediaType: INDEX, manifests }));
}

/** The daily job (`keep` 2), as `POST /registry/cleanup` queues it too. */
async function cleanup(): Promise<void> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/registry/cleanup',
    headers: { authorization: `Bearer ${owner}` },
    payload: {},
  });
  expect(res.statusCode, res.body).toBe(202);
  const id = (res.json() as { job_id: string }).job_id;
  await vi.waitFor(() => expect(mdb.repos.jobs.get(id)!.ended_at).toBeTruthy(), { timeout: 15_000, interval: 20 });
  expect(mdb.repos.jobs.get(id)).toMatchObject({ status: 'succeeded', error: null });
}

const tags = async (name: string) =>
  (await app.inject({ method: 'GET', url: `/v2/${name}/tags/list`, headers: auth() })).json<{ tags: string[] }>().tags;

const NAME = 'vibemachine/shop-web';

describe('registry cleanup keeps the newest versions of an image', () => {
  it('control: single-architecture images', async () => {
    await image(NAME, 'v8', '2026-12-08T00:00:00Z');
    await image(NAME, 'v9', '2026-12-09T00:00:00Z');
    await image(NAME, 'v10', '2026-12-10T00:00:00Z');
    await cleanup();
    expect((await tags(NAME)).sort()).toEqual(['v10', 'v9']);
  });

  it('an image that is pushed as an index since its last version is not deleted as the oldest one', async () => {
    await image(NAME, 'v8', '2026-12-08T00:00:00Z');
    await image(NAME, 'v9', '2026-12-09T00:00:00Z');
    await index(NAME, 'v10', '2026-12-10T00:00:00Z');
    await cleanup();
    expect(await tags(NAME)).toContain('v10');
  });

  it('of three index images the two newest stay, not the two with the highest tag text', async () => {
    await index(NAME, 'v8', '2026-12-08T00:00:00Z');
    await index(NAME, 'v9', '2026-12-09T00:00:00Z');
    await index(NAME, 'v10', '2026-12-10T00:00:00Z');
    await cleanup();
    expect((await tags(NAME)).sort()).toEqual(['v10', 'v9']);
  });
});
