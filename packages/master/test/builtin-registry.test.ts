// The built-in registry inside the master (task VM-292): served at /v2/ next to the API when the master has internal
// TLS, the default registry kind; the master's own clients (node images status, usage, cleanup) reach it in process.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VERSION, type NodeImageBootstrap, type NodeImagesStatus, type RegistryUsage } from '@vibem/shared';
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
    // A build of a known commit (VM-533): its node images are `<version>-3ecb144f-<arch>`.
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

async function push(name: string, tag: string, secret = owner, created = '2026-12-01T00:00:00Z') {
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
  const res = await app.inject({
    method: 'PUT',
    url: `/v2/${name}/manifests/${tag}`,
    headers: { ...auth, 'content-type': 'application/vnd.oci.image.manifest.v1+json' },
    payload: manifest,
  });
  expect(res.statusCode).toBe(201);
  return sha(manifest);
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
  it('serves /v2/ with Basic auth: owner and node tokens, a join token only for the node image', async () => {
    expect((await app.inject({ method: 'GET', url: '/v2/' })).statusCode).toBe(401);
    expect(
      (await app.inject({ method: 'GET', url: '/v2/', headers: { authorization: basic(owner) } })).statusCode,
    ).toBe(200);
    const node = mdb.repos.nodes.create({ name: 'pi', arch: 'arm64' } as never);
    const nodeToken = tokens.create({ scope: `node:${node.id}` }).secret;
    await push('vibemachine/vibemachine', '1.0.0-arm64', nodeToken);
    const join = tokens.create({ scope: 'join' }).secret;
    const get = (url: string) => app.inject({ method: 'GET', url, headers: { authorization: basic(join) } });
    expect((await get('/v2/vibemachine/vibemachine/manifests/1.0.0-arm64')).statusCode).toBe(200);
    await push('vibemachine/shop-run', 'k1');
    expect((await get('/v2/vibemachine/shop-run/manifests/k1')).statusCode).toBe(403);
  });

  it('is the default kind: node images status and usage read it in process; cleanup deletes and collects', async () => {
    const before = await api<NodeImagesStatus>('GET', '/registry/node-images');
    expect(before.status).toBe(200);
    expect(before.body.configured).toBe(true);
    expect(before.body.repository).toBe('vm.example.com:3100/vibemachine/vibemachine');
    expect(before.body.arches.find((a) => a.arch === 'arm64')!.state).toBe('missing');
    expect(before.body.version).toBe(`${VERSION}-3ecb144f`);
    await push('vibemachine/vibemachine', `${before.body.version}-arm64`);
    const after = await api<NodeImagesStatus>('GET', '/registry/node-images');
    const arm = after.body.arches.find((a) => a.arch === 'arm64')!;
    expect(arm.state).toBe('current');
    expect(arm.digest).toMatch(/^sha256:/);

    mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
    await push('vibemachine/shop-run', 'k1', owner, '2026-11-01T00:00:00Z');
    await push('vibemachine/shop-run', 'k2', owner, '2026-11-02T00:00:00Z');
    await push('vibemachine/shop-run', 'k3', owner, '2026-11-03T00:00:00Z');
    const usage = await api<RegistryUsage>('GET', '/registry/usage?refresh=1');
    expect(usage.body.error).toBeNull();
    expect(usage.body.projects).toEqual([expect.objectContaining({ slug: 'shop', images: 1, versions: 3 })]);
    expect(usage.body.builtin!.bytes).toBeGreaterThan(0);
    expect(usage.body.projects[0]!.beyond_policy).toBe(1);
  });
});

describe('node image build line (VM-292)', () => {
  it('needs a build context; the line pins the CA, trusts it in certs.d, builds natively and pushes', async () => {
    vi.stubEnv('VIBEM_NODE_SOURCE_TARBALL', join(dir, 'missing.tar.gz'));
    const none = await api<{ error: { details: { reason: string } } }>('POST', '/registry/node-image-bootstrap', {});
    expect(none.status).toBe(409);
    expect(none.body.error.details.reason).toBe('no_source');

    const tarball = join(dir, 'source.tar.gz');
    writeFileSync(tarball, 'fake tarball');
    vi.stubEnv('VIBEM_NODE_SOURCE_TARBALL', tarball);
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/registry/node-image-bootstrap',
      headers: { authorization: `Bearer ${owner}`, host: '10.0.1.5:3100' },
      payload: {},
    });
    expect(res.statusCode).toBe(201);
    const line = res.json() as NodeImageBootstrap;
    expect(line.command).toMatch(
      /^curl -fsSL http:\/\/10\.0\.1\.5:3100\/bootstrap\/build-node-image\/vmreg_\S+ \| sudo sh$/,
    );
    expect(line.image).toBe('10.0.1.5:3100/vibemachine/vibemachine');
    const token = line.url.split('/').pop()!;

    const script = await app.inject({
      method: 'GET',
      url: `/bootstrap/build-node-image/${token}`,
      headers: { host: '10.0.1.5:3100' },
    });
    expect(script.statusCode).toBe(200);
    const body = script.body;
    expect(body).toContain("REGISTRY='10.0.1.5:3100'");
    expect(body).toContain("IMAGE='10.0.1.5:3100/vibemachine/vibemachine'");
    // The master's commit tag plus the moving aliases, and the build identity for the labels (VM-533).
    expect(line.version).toBe(`${VERSION}-3ecb144f`);
    expect(body).toContain(`VERSION='${VERSION}-3ecb144f'`);
    expect(body).toContain(`ALIASES='${VERSION} latest'`);
    expect(body).toContain(`IDENT='${VERSION}+3ecb144f'`);
    expect(body).toContain('--build-arg "VIBEM_BUILD_VERSION=$IDENT"');
    expect(body).toContain(`CA_SHA256='${line.ca_fingerprint.replace(/^sha256:/, '')}'`);
    expect(body).toContain('/etc/docker/certs.d/$REGISTRY/ca.crt');
    expect(body).toContain('DOCKER_BUILDKIT=1 docker build');
    expect(body).toContain('--password-stdin "$REGISTRY"');
    // Nothing touches the daemon's configuration or restarts it.
    expect(body).not.toMatch(/>\s*\S*daemon\.json|restart docker|systemctl restart/);
    // Valid POSIX shell.
    const file = join(dir, 'build.sh');
    writeFileSync(file, body);
    execFileSync('sh', ['-n', file]);

    // The build context for the token only; the token pushes the node image and nothing else.
    const src = await app.inject({ method: 'GET', url: `/bootstrap/build-node-image/${token}/source.tar.gz` });
    expect(src.statusCode).toBe(200);
    expect(src.body).toBe('fake tarball');
    expect(
      (await app.inject({ method: 'GET', url: `/bootstrap/build-node-image/${token}x/source.tar.gz` })).statusCode,
    ).toBe(401);
    await push('vibemachine/vibemachine', '9.9.9-amd64', token);
    const denied = await app.inject({
      method: 'POST',
      url: '/v2/vibemachine/shop-run/blobs/uploads/',
      headers: { authorization: basic(token) },
    });
    expect(denied.statusCode).toBe(403);
    // A bad token gets a script that only explains.
    const bad = await app.inject({ method: 'GET', url: '/bootstrap/build-node-image/vmreg_x.y' });
    expect(bad.body).toMatch(/invalid or expired/);
    expect(bad.body).toContain('exit 1');
  });

  it('refuses when the registry is not the built-in one', async () => {
    mdb.repos.config.put({ registry: { kind: 'none' } } as never);
    const res = await api<{ error: { details: { reason: string } } }>('POST', '/registry/node-image-bootstrap', {});
    expect(res.status).toBe(409);
  });
});
