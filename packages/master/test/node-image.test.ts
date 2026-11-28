// The node image for provisioned machines without a registry (task 514): `GET /bootstrap/node-image/<arch>` streams
// the master's node image (a fake source here; node-image.it.test.ts uses the real Docker daemon) to a holder of a live
// node join token, without using the token up.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import type { NodeImageSource } from '../src/nodes/node-image.js';
import { normalArch } from '../src/nodes/node-image.js';
import { nodeServiceScript } from '../src/nodes/provision-agent.js';
import { NodeTls } from '../src/tls/node-tls.js';
import { memoryDb } from './db.js';

let dir: string;
let mdb: MasterDatabase;
let app: FastifyInstance;
let tokens: TokenService;
let images: Record<string, string>;
let saved: string[];

const source: NodeImageSource = {
  arch: (name) => Promise.resolve(images[name] ?? null),
  save: (name) => {
    saved.push(name);
    return Promise.resolve(Readable.from([Buffer.from(`tar of ${name}`)]));
  },
};

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'vibem-node-image-'));
  mdb = memoryDb();
  tokens = new TokenService({ repos: mdb.repos });
  images = { 'vibemachine:dev': 'arm64' };
  saved = [];
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens,
    nodeTls: new NodeTls({ dir: join(dir, 'tls'), local: () => ({ dns: ['localhost'], ips: ['127.0.0.1'] }) }),
    nodeImageSource: source,
  });
});
afterEach(async () => {
  await app.close();
  mdb.close();
  rmSync(dir, { recursive: true, force: true });
});

const get = (arch: string, token?: string) =>
  app.inject({
    method: 'GET',
    url: `/bootstrap/node-image/${arch}`,
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });

describe('GET /bootstrap/node-image/<arch> (task 514)', () => {
  it('streams the image to a live join token, which stays usable for the join', async () => {
    const join = tokens.create({ scope: 'join', name: 'provision P1 gpu-box' }).secret;
    const res = await get('arm64', join);
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('application/x-tar');
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toBe('tar of vibemachine:dev');
    expect(saved).toEqual(['vibemachine:dev']);
    // `uname -m` spelling works too; the token is not used up.
    expect((await get('aarch64', join)).statusCode).toBe(200);
    expect(tokens.resolve(join)?.grant.kind).toBe('join');
    const served = mdb.repos.events.list().filter((e) => e.type === 'node.image_served');
    expect(served).toHaveLength(2);
    expect(JSON.stringify(served)).not.toContain(join);
  });

  it('refuses without a live join token: none, an owner token, a used one', async () => {
    expect((await get('arm64')).statusCode).toBe(401);
    expect((await get('arm64', tokens.create({ scope: 'owner' }).secret)).statusCode).toBe(401);
    // A join token that was used up (the node joined): gone.
    const used = tokens.create({ scope: 'join' });
    mdb.repos.apiTokens.delete(used.token.id);
    expect((await get('arm64', used.secret)).statusCode).toBe(401);
    expect(saved).toEqual([]);
  });

  it('404 with the reason when the image or its architecture is not on the master', async () => {
    const join = tokens.create({ scope: 'join' }).secret;
    const other = await get('amd64', join);
    expect(other.statusCode).toBe(404);
    expect(other.body).toBe('this master has vibemachine:dev for arm64 only, not amd64: use a registry\n');
    images = {};
    const none = await get('arm64', join);
    expect(none.statusCode).toBe(404);
    expect(none.body).toMatch(/does not have the image vibemachine:dev/);
    expect(saved).toEqual([]);
  });

  it('the node service script loads the image from the master before falling back to a pull', () => {
    const script = nodeServiceScript({
      image: 'vibemachine:dev',
      token: 'vbm_tok',
      name: 'gpu-box',
      caFingerprint: 'ab',
    });
    const lines = script.split('\n');
    expect(lines[0]).toBe('# vibem node service for gpu-box (join token inside, single use)');
    expect(script).toContain("VIBEM_JOIN='vbm_tok'");
    expect(script).toContain('-H "Authorization: Bearer $VIBEM_JOIN"');
    expect(script).toContain('"$VIBEM_MASTER/bootstrap/node-image/$ARCH" | docker load');
    expect(script).toContain("|| docker pull 'vibemachine:dev'");
    expect(script).toContain('-e VIBEM_JOIN_TOKEN="$VIBEM_JOIN"');
    expect(normalArch('x86_64')).toBe('amd64');
    expect(normalArch('aarch64')).toBe('arm64');
  });
});
