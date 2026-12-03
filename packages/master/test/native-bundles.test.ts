// Native bundles the master serves (task VM-590): the listing (valid .sha256 only, newest first, the master's own
// build marked), the download (only listed files, no paths), who may call (owner, global controller, node; not runs,
// project controllers or anonymous callers) and VIBEM_NATIVE_BUNDLE_DIR.
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildIdent, type NativeBundle } from '@vibem/shared';

type NativeBundleList = { items: NativeBundle[]; next_cursor: string | null };
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import { loadBuildInfo } from '../src/build-info.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { memoryDb } from './db.js';

let db: MasterDatabase;
let app: FastifyInstance;
let tokens: TokenService;
let owner: string;
let dir: string;
let bundles: string;
const build = buildIdent(loadBuildInfo());

const sha = (data: string) => createHash('sha256').update(data).digest('hex');

async function drop(name: string, data: string, opts: { sha?: string | null; mtime?: number } = {}) {
  await writeFile(join(bundles, name), data);
  if (opts.sha !== null) await writeFile(join(bundles, `${name}.sha256`), `${opts.sha ?? sha(data)}  ${name}\n`);
  if (opts.mtime) await utimes(join(bundles, name), opts.mtime / 1000, opts.mtime / 1000);
}

async function start(env: Record<string, string> = {}) {
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master', VIBEM_DATA_DIR: dir, ...env }),
    logger: pino({ level: 'silent' }),
    db,
    tokens,
  });
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'vibem-native-bundles-'));
  bundles = join(dir, 'bundles');
  await mkdir(bundles);
  db = memoryDb();
  tokens = new TokenService({ repos: db.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
});
afterEach(async () => {
  await app?.close();
  db.close();
  await rm(dir, { recursive: true, force: true });
});

const get = (url: string, token?: string) =>
  app.inject({ method: 'GET', url: `/api/v1${url}`, headers: token ? { authorization: `Bearer ${token}` } : {} });

describe('native bundles', () => {
  it('lists bundles with a valid checksum, newest first, and marks the master’s own build', async () => {
    await drop('vibemachine-1.0.0-linux-arm64.tar.gz', 'a', { mtime: Date.parse('2026-12-01T00:00:00Z') });
    await drop('vibemachine-1.2.0-linux-arm64.tar.gz', 'bb');
    await drop('vibemachine-1.10.0-rc1-linux-amd64.tar.gz', 'c');
    await drop(`vibemachine-${build}-linux-amd64.tar.gz`, 'own');
    await drop('vibemachine-2.0.0-linux-arm64.tar.gz', 'no checksum', { sha: null });
    await drop('vibemachine-3.0.0-linux-arm64.tar.gz', 'bad checksum', { sha: 'xyz' });
    await writeFile(join(bundles, 'notes.txt'), 'not a bundle');
    await start();
    const res = await get('/native-bundles', owner);
    expect(res.statusCode).toBe(200);
    const body = res.json<NativeBundleList>();
    expect(body.items.map((b) => b.file)).toEqual([
      'vibemachine-1.10.0-rc1-linux-amd64.tar.gz',
      'vibemachine-1.2.0-linux-arm64.tar.gz',
      'vibemachine-1.0.0-linux-arm64.tar.gz',
      `vibemachine-${build}-linux-amd64.tar.gz`,
    ]);
    expect(body.items[1]).toMatchObject({ version: '1.2.0', arch: 'arm64', sha256: sha('bb'), bytes: 2 });
    expect(body.items[2]!.modified_at).toBe('2026-12-01T00:00:00.000Z');
    expect(body.items.filter((b) => b.master_build).map((b) => b.version)).toEqual([build]);
    // List conventions: filters and keyset pages keep the order.
    const arm = (await get('/native-bundles?filter[arch]=arm64&limit=1', owner)).json<NativeBundleList>();
    expect(arm.items.map((b) => b.version)).toEqual(['1.2.0']);
    const next = await get(`/native-bundles?filter[arch]=arm64&limit=1&cursor=${arm.next_cursor}`, owner);
    expect(next.json<NativeBundleList>().items.map((b) => b.version)).toEqual(['1.0.0']);
  });

  it('serves a listed bundle to a node token; unknown names, paths and files without checksum are 404', async () => {
    await drop('vibemachine-1.2.0-linux-arm64.tar.gz', 'bundle bytes');
    await drop('vibemachine-2.0.0-linux-arm64.tar.gz', 'unchecked', { sha: null });
    await writeFile(join(dir, 'secret.tar.gz'), 'no');
    await start();
    const node = db.repos.nodes.create({ name: 'pi', arch: 'arm64', vibem_version: '0.0.0' } as never);
    const nodeToken = tokens.create({ scope: `node:${node.id}` }).secret;
    const ok = await get('/native-bundles/vibemachine-1.2.0-linux-arm64.tar.gz', nodeToken);
    expect(ok.statusCode).toBe(200);
    expect(ok.body).toBe('bundle bytes');
    expect(ok.headers['content-type']).toBe('application/gzip');
    expect(ok.headers['content-length']).toBe('12');
    expect(ok.headers['x-checksum-sha256']).toBe(sha('bundle bytes'));
    expect((await get('/native-bundles/vibemachine-2.0.0-linux-arm64.tar.gz', nodeToken)).statusCode).toBe(404);
    expect((await get('/native-bundles/vibemachine-9.9.9-linux-arm64.tar.gz', nodeToken)).statusCode).toBe(404);
    expect((await get('/native-bundles/..%2Fsecret.tar.gz', nodeToken)).statusCode).toBe(404);
    expect((await get('/native-bundles', nodeToken)).json<NativeBundleList>().items).toHaveLength(1);
  });

  it('owner, global controller and nodes only', async () => {
    await start();
    const project = db.repos.projects.create({ slug: 'demo', name: 'Demo' });
    const global = tokens.create({ scope: 'controller:global' }).secret;
    const projectController = tokens.create({ scope: `controller:${project.id}` }).secret;
    expect((await get('/native-bundles')).statusCode).toBe(401);
    expect((await get('/native-bundles', global)).statusCode).toBe(200);
    expect((await get('/native-bundles', projectController)).statusCode).toBe(403);
    expect((await get('/native-bundles/vibemachine-1.0.0-linux-arm64.tar.gz')).statusCode).toBe(401);
  });

  it('reads VIBEM_NATIVE_BUNDLE_DIR; a missing directory lists nothing', async () => {
    const other = join(dir, 'releases');
    await mkdir(other);
    await writeFile(join(other, 'vibemachine-1.0.0-linux-arm64.tar.gz'), 'x');
    await writeFile(join(other, 'vibemachine-1.0.0-linux-arm64.tar.gz.sha256'), sha('x'));
    await start({ VIBEM_NATIVE_BUNDLE_DIR: other });
    expect((await get('/native-bundles', owner)).json<NativeBundleList>().items.map((b) => b.version)).toEqual([
      '1.0.0',
    ]);
    await app.close();
    await start({ VIBEM_NATIVE_BUNDLE_DIR: join(dir, 'missing') });
    expect((await get('/native-bundles', owner)).json<NativeBundleList>().items).toEqual([]);
  });
});
