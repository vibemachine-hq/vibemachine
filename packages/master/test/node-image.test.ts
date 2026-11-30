// The node image for provisioned machines without a registry (task 514): `GET /bootstrap/node-image/<arch>` streams
// the master's node image (a fake source here; node-image.it.test.ts uses the real Docker daemon) to a holder of a live
// node join token, without using the token up.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
import { NODE_SOURCE_REPO, nodeImageBuildSource, normalArch } from '../src/nodes/node-image.js';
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
    expect(script).toContain(`[ -n "$BUILT" ] || docker pull 'vibemachine:dev'`);
    // Without a source there is nothing to build.
    expect(script).not.toContain('docker build');
    expect(script).toContain('-e VIBEM_JOIN_TOKEN="$VIBEM_JOIN"');
    expect(normalArch('x86_64')).toBe('amd64');
    expect(normalArch('aarch64')).toBe('arm64');
  });

  /**
   * Runs the script under sh with fake `docker`, `curl` and system commands on PATH (the probe env from a temp file):
   * what it does on a machine whose architecture the master has no image for (task VM-181).
   */
  function runScript(source: { repo: string; refs: string[] } | null, docker: string) {
    const bin = join(dir, `bin-${Math.random().toString(36).slice(2)}`);
    mkdirSync(bin);
    const log = join(bin, 'calls.log');
    const fake = (name: string, body: string) =>
      writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    fake('docker', `echo "docker $*" >> '${log}'\n${docker}`);
    fake('curl', `echo "curl" >> '${log}'; exit 22`);
    for (const c of ['useradd', 'chown', 'mkdir']) fake(c, 'exit 0');
    fake('id', 'echo 1000');
    fake('stat', 'echo 999');
    fake('uname', 'echo x86_64');
    const env = join(bin, 'probe.env');
    writeFileSync(env, 'VIBEM_MASTER=https://master.example:3100\n');
    const script = nodeServiceScript({
      image: 'vibemachine:dev',
      token: 'vbm_tok',
      name: 'deck',
      caFingerprint: null,
      source,
    })
      .replace('. /etc/vibemachine/probe.env', `. '${env}'`)
      .replace(/mkdir -p \/var\/lib\/vibemachine\/node && chown vibem: \/var\/lib\/vibemachine\/node/, 'true');
    const res = spawnSync('sh', ['-c', script], { env: { PATH: `${bin}:/usr/bin:/bin` }, encoding: 'utf8' });
    const calls = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [];
    return { code: res.status, out: res.stdout + res.stderr, calls };
  }

  it("a machine of another architecture builds the node image from the source at the master's commit (task VM-181)", () => {
    const source = { repo: 'https://github.com/vibemachine-hq/vibemachine.git', refs: ['abc1234', 'v0.9.0'] };
    // The commit is not on the remote (build fails), the version tag builds: no pull, the node container starts.
    const built = runScript(
      source,
      `case "$1" in image) exit 1 ;; load) cat >/dev/null; exit 1 ;; build) case "$*" in *#abc1234) exit 1 ;; esac; exit 0 ;; esac; exit 0`,
    );
    expect(built.code, built.out).toBe(0);
    expect(built.calls.filter((c) => c.startsWith('docker build'))).toEqual([
      'docker build -t vibemachine:dev -f images/vibemachine/Dockerfile --build-arg VIBEM_BUILD_COMMIT=abc1234 https://github.com/vibemachine-hq/vibemachine.git#abc1234',
      'docker build -t vibemachine:dev -f images/vibemachine/Dockerfile --build-arg VIBEM_BUILD_COMMIT=v0.9.0 https://github.com/vibemachine-hq/vibemachine.git#v0.9.0',
    ]);
    expect(built.out).toContain('no amd64 node image on the master: building it here from');
    expect(built.calls.some((c) => c.startsWith('docker pull'))).toBe(false);
    expect(built.calls.at(-1)).toMatch(/^docker run -d --name vibem-node .* vibemachine:dev$/);
    // Nothing builds: the pull is the last resort, and its failure fails the script (no node container).
    const none = runScript(
      source,
      `case "$1" in image|build|pull) exit 1 ;; load) cat >/dev/null; exit 1 ;; esac; exit 0`,
    );
    expect(none.code).not.toBe(0);
    expect(none.calls.some((c) => c.startsWith('docker pull'))).toBe(true);
    expect(none.calls.some((c) => c.startsWith('docker run'))).toBe(false);
    // The image is there already: neither download nor build.
    const present = runScript(source, 'exit 0');
    expect(present.calls.some((c) => /^(curl|docker build|docker load)/.test(c))).toBe(false);
    expect(present.code).toBe(0);
  });

  it("the build source: the public repo at the master's commit and version tag; configurable, off (task VM-181)", () => {
    expect(nodeImageBuildSource({}, { commit: 'abc1234', version: '0.9.0' })).toEqual({
      repo: NODE_SOURCE_REPO,
      refs: ['abc1234', 'v0.9.0'],
    });
    expect(
      nodeImageBuildSource(
        { VIBEM_NODE_SOURCE_REPO: 'https://gitea.example.com/o/vm.git' },
        { commit: null, version: '0.9.0' },
      ),
    ).toEqual({
      repo: 'https://gitea.example.com/o/vm.git',
      refs: ['v0.9.0'],
    });
    expect(nodeImageBuildSource({ VIBEM_NODE_SOURCE_REPO: 'off' }, { commit: 'abc', version: '1' })).toBeNull();
    // A ref with shell metacharacters is never used.
    expect(nodeImageBuildSource({}, { commit: 'a;rm -rf /', version: '' })).toBeNull();
  });
});
