// The built-in registry inside the master (task VM-292): served at /v2/ next to the API when the master has internal
// TLS, the default registry kind; the master's own clients (usage, cleanup) reach it in process.
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VERSION, type RegistryCleanupResult, type RegistryUsage } from '@vibem/shared';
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
let tokens: TokenService;
let owner: string;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'vibem-builtin-registry-'));
  mdb = memoryDb();
  tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master', VIBEM_DATA_DIR: dir, VIBEM_PUBLIC_HOSTS: 'vm.example.com' }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens,
    nodeTls: new NodeTls({ dir: join(dir, 'tls'), local: () => ({ dns: ['localhost'], ips: ['127.0.0.1'] }) }),
    buildInfo: { version: VERSION, commit: '3ecb144f'.padEnd(40, '0'), dirty: false, built_at: null, image: null },
  });
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await app.close();
  mdb.close();
  rmSync(dir, { recursive: true, force: true });
});

const sha = (b: Buffer | string) => `sha256:${createHash('sha256').update(b).digest('hex')}`;
const basic = (secret: string) => `Basic ${Buffer.from(`vibem:${secret}`).toString('base64')}`;

/** Pushes an image; `by: 'digest'` as buildx pushes the images of an index, `tag` then only tells them apart. */
async function push(
  name: string,
  tag: string,
  secret = owner,
  created = '2026-12-01T00:00:00Z',
  by: 'tag' | 'digest' = 'tag',
) {
  const auth = { authorization: basic(secret) };
  const config = Buffer.from(JSON.stringify({ architecture: 'arm64', os: 'linux', created, tag }));
  const layer = Buffer.from(`layer ${name}:${tag}`);
  for (const blob of [config, layer]) {
    const res = await app.inject({
      method: 'POST',
      url: `/v2/${name}/blobs/uploads/?digest=${sha(blob)}`,
      headers: { ...auth, 'content-type': 'application/octet-stream' },
      payload: blob,
    });
    expect(res.statusCode).toBe(201);
  }
  const manifest = JSON.stringify({
    schemaVersion: 2,
    mediaType: 'application/vnd.oci.image.manifest.v1+json',
    config: { mediaType: 'application/vnd.oci.image.config.v1+json', digest: sha(config), size: config.length },
    layers: [{ mediaType: 'application/vnd.oci.image.layer.v1.tar+gzip', digest: sha(layer), size: layer.length }],
  });
  await putManifest(name, by === 'tag' ? tag : sha(manifest), manifest, secret);
  return sha(manifest);
}

async function putManifest(name: string, reference: string, body: string, secret = owner) {
  const res = await app.inject({
    method: 'PUT',
    url: `/v2/${name}/manifests/${reference}`,
    headers: { authorization: basic(secret), 'content-type': (JSON.parse(body) as { mediaType: string }).mediaType },
    payload: body,
  });
  expect(res.statusCode).toBe(201);
}

const api = async <T>(method: 'GET' | 'POST', url: string, body?: unknown) => {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${owner}` },
    ...(body !== undefined ? { payload: body as object } : {}),
  });
  return { status: res.statusCode, body: res.json() as T };
};

describe('built-in registry in the master (VM-292)', () => {
  it('serves /v2/ with Basic auth: owner and node tokens; a join token gets nothing (VM-1581)', async () => {
    expect((await app.inject({ method: 'GET', url: '/v2/' })).statusCode).toBe(401);
    expect(
      (await app.inject({ method: 'GET', url: '/v2/', headers: { authorization: basic(owner) } })).statusCode,
    ).toBe(200);
    const node = mdb.repos.nodes.create({ name: 'pi', arch: 'arm64' } as never);
    const nodeToken = tokens.create({ scope: `node:${node.id}` }).secret;
    await push('vibemachine/vibemachine', '1.0.0-arm64', nodeToken);
    const join = tokens.create({ scope: 'join' }).secret;
    const get = (url: string) => app.inject({ method: 'GET', url, headers: { authorization: basic(join) } });
    expect((await get('/v2/vibemachine/vibemachine/manifests/1.0.0-arm64')).statusCode).toBe(401);
    await push('vibemachine/shop-run', 'k1');
    expect((await get('/v2/vibemachine/shop-run/manifests/k1')).statusCode).toBe(401);
  });

  it('is the default kind: usage reads it in process and names its address; cleanup deletes and collects', async () => {
    mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
    await push('vibemachine/shop-run', 'k1', owner, '2026-11-01T00:00:00Z');
    await push('vibemachine/shop-run', 'k2', owner, '2026-11-02T00:00:00Z');
    await push('vibemachine/shop-run', 'k3', owner, '2026-11-03T00:00:00Z');
    const usage = await api<RegistryUsage>('GET', '/registry/usage?refresh=1');
    expect(usage.body.error).toBeNull();
    expect(usage.body.address).toBe('vm.example.com:3100');
    expect(usage.body.projects).toEqual([expect.objectContaining({ slug: 'shop', images: 1, versions: 3 })]);
    expect(usage.body.builtin!.bytes).toBeGreaterThan(0);
    expect(usage.body.projects[0]!.beyond_policy).toBe(1);
  });

  it('the cleanup frees the images of deleted indexes and of a tag that moved on (VM-2444)', async () => {
    mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
    const [plain, buildx, moving] = ['vibemachine/shop-run', 'vibemachine/shop-web', 'vibemachine/shop-api'];
    for (const n of [1, 2, 3]) {
      const created = `2026-11-0${n}T00:00:00Z`;
      await push(plain, `v${n}`, owner, created);
      // `docker buildx build --push`: the image by its digest, an index under the tag.
      const digest = await push(buildx, `v${n}`, owner, created, 'digest');
      const mediaType = 'application/vnd.oci.image.index.v1+json';
      const manifests = [{ digest, size: 1, platform: { os: 'linux', architecture: 'arm64' } }];
      await putManifest(buildx, `v${n}`, JSON.stringify({ schemaVersion: 2, mediaType, manifests }));
      // One tag for every build: the image moves to `latest`.
      const image = await push(moving, `v${n}`, owner, created, 'digest');
      const url = `/v2/${moving}/manifests/${image}`;
      const body = await app.inject({ method: 'GET', url, headers: { authorization: basic(owner) } });
      await putManifest(moving, 'latest', body.payload);
    }
    // The daily job two hours later: past the hour a running push gets.
    const past = new Date(Date.now() - 2 * 3_600_000);
    const root = join(dir, 'registry');
    for (const f of readdirSync(root, { recursive: true }) as string[]) utimesSync(join(root, f), past, past);
    const { body } = await api<{ job_id: string }>('POST', '/registry/cleanup', {});
    await vi.waitFor(() => expect(mdb.repos.jobs.get(body.job_id)!.status).toBe('succeeded'), { timeout: 15_000 });
    const result = mdb.repos.jobs.get(body.job_id)!.result as unknown as RegistryCleanupResult;
    expect(result.deleted.map((d) => `${d.repository}:${d.tags.join()}`).sort()).toEqual([
      `${plain}:v1`,
      `${buildx}:v1`,
    ]);
    expect(result.gc_bytes).toBeGreaterThan(0);
    const stored = async (name: string) => {
      const out: string[] = [];
      for (const v of ['v1', 'v2', 'v3']) {
        const url = `/v2/${name}/blobs/${sha(`layer ${name}:${v}`)}`;
        const res = await app.inject({ method: 'HEAD', url, headers: { authorization: basic(owner) } });
        if (res.statusCode === 200) out.push(v);
      }
      return out;
    };
    expect(await stored(plain)).toEqual(['v2', 'v3']);
    expect(await stored(buildx)).toEqual(['v2', 'v3']);
    expect(await stored(moving)).toEqual(['v3']);
  });
});

describe('node image builds are gone (VM-1581)', () => {
  it('the build line, the node images status and the prebuild answer 404; the master serves no build context', async () => {
    for (const [method, path] of [
      ['POST', '/registry/node-image-bootstrap'],
      ['GET', '/registry/node-images'],
      ['POST', '/registry/node-images/prebuild'],
      ['GET', '/nodes/source.tar.gz'],
    ] as const) {
      expect((await api(method, path, method === 'POST' ? {} : undefined)).status, path).toBe(404);
    }
    expect((await app.inject({ method: 'GET', url: '/bootstrap/build-node-image/vmreg_x.y' })).statusCode).toBe(404);
  });
});
