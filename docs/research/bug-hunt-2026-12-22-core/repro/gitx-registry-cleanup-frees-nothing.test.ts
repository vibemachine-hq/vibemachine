/**
 * VM-2222: in the built-in registry a manifest without a tag is never removed: the cleanup lists tags only, and the
 * garbage collection counts every manifest as in use. So the images below a deleted index (each `docker buildx build
 * --push`, any multi-arch image) and the former images of a tag that is pushed again (`latest`) stay on the master's
 * disk for good, although the cleanup reports them deleted; nothing lists them.
 * Expected: SPEC §17.40 "The policy keeps current + previous per image ... deletes the rest"; "a cleanup ends with a
 * garbage collection: blobs no manifest references any more go"; cleanup.ts "that is what frees the disk".
 */
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { pino } from '../../../../packages/master/node_modules/pino/pino.js';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { NodeTls } from '../../../../packages/master/src/tls/node-tls.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let dir: string;
let mdb: MasterDatabase;
let app: FastifyInstance;
let owner: string;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'vibem-gitx-registry-'));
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
const NAME = 'vibemachine/shop-web';
const sha = (b: Buffer | string) => `sha256:${createHash('sha256').update(b).digest('hex')}`;
const auth = () => ({ authorization: `Basic ${Buffer.from(`vibem:${owner}`).toString('base64')}` });
const layerOf = (version: string) => Buffer.from(`layer of ${version}`);

async function put(reference: string, type: string, body: string): Promise<void> {
  const headers = { ...auth(), 'content-type': type };
  const res = await app.inject({ method: 'PUT', url: `/v2/${NAME}/manifests/${reference}`, headers, payload: body });
  expect(res.statusCode, res.body).toBe(201);
}

/** Pushes an image; `tag` null = by its digest, as the children of an index are pushed. */
async function image(version: string, tag: string | null, day: number) {
  const config = Buffer.from(JSON.stringify({ architecture: 'amd64', os: 'linux', created: `2026-12-0${day}T00:00:00Z` }));
  const layer = layerOf(version);
  for (const blob of [config, layer]) {
    const headers = { ...auth(), 'content-type': 'application/octet-stream' };
    const url = `/v2/${NAME}/blobs/uploads/?digest=${sha(blob)}`;
    expect((await app.inject({ method: 'POST', url, headers, payload: blob })).statusCode).toBe(201);
  }
  const body = JSON.stringify({
    schemaVersion: 2,
    mediaType: IMAGE,
    config: { mediaType: 'application/vnd.oci.image.config.v1+json', digest: sha(config), size: config.length },
    layers: [{ mediaType: 'application/vnd.oci.image.layer.v1.tar+gzip', digest: sha(layer), size: layer.length }],
  });
  await put(tag ?? sha(body), IMAGE, body);
  return { mediaType: IMAGE, digest: sha(body), size: body.length, platform: { architecture: 'amd64', os: 'linux' } };
}

/** What `docker buildx build --push` writes: the image by its digest and an index under the tag. */
async function buildx(version: string, day: number): Promise<void> {
  const manifests = [await image(version, null, day)];
  await put(version, INDEX, JSON.stringify({ schemaVersion: 2, mediaType: INDEX, manifests }));
}

/** The daily job (keep 2) two hours later: everything pushed is past the hour a running push gets. */
async function cleanup(): Promise<{ deleted: { tags: string[] }[] }> {
  const past = new Date(Date.now() - 2 * 3600_000);
  for (const f of readdirSync(join(dir, 'registry'), { recursive: true }) as string[])
    utimesSync(join(dir, 'registry', f), past, past);
  const headers = { authorization: `Bearer ${owner}` };
  const res = await app.inject({ method: 'POST', url: '/api/v1/registry/cleanup', headers, payload: {} });
  const id = (res.json() as { job_id: string }).job_id;
  for (const until = Date.now() + 15_000; Date.now() < until;) {
    const job = mdb.repos.jobs.get(id)!;
    if (job.status === 'succeeded') return job.result as never;
    if (job.status === 'failed') throw new Error(job.error ?? 'failed');
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('the cleanup did not end');
}

/** Versions whose layer the registry still has. */
async function stored(versions: string[]): Promise<string[]> {
  const out: string[] = [];
  for (const v of versions) {
    const url = `/v2/${NAME}/blobs/${sha(layerOf(v))}`;
    if ((await app.inject({ method: 'HEAD', url, headers: auth() })).statusCode === 200) out.push(v);
  }
  return out;
}

it('control: an image pushed under its tag goes with its layers', async () => {
  for (const day of [1, 2, 3]) await image(`v${day}`, `v${day}`, day);
  expect((await cleanup()).deleted.map((d) => d.tags)).toEqual([['v1']]);
  expect(await stored(['v1', 'v2', 'v3'])).toEqual(['v2', 'v3']);
});

it('an image pushed by buildx (an index and its image) goes with its layers', async () => {
  for (const day of [1, 2, 3]) await buildx(`v${day}`, day);
  expect((await cleanup()).deleted.map((d) => d.tags)).toEqual([['v1']]);
  expect(await stored(['v1', 'v2', 'v3'])).toEqual(['v2', 'v3']);
});

it('a tag pushed again and again does not keep every former image', async () => {
  for (const day of [1, 2, 3, 4]) await image(`build-${day}`, 'latest', day);
  await cleanup();
  const left = await stored(['build-1', 'build-2', 'build-3', 'build-4']);
  expect(left).toContain('build-4');
  expect(left).not.toContain('build-1');
});
