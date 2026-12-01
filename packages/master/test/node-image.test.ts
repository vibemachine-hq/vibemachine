// The node image for provisioned machines without a registry (task 514): `GET /bootstrap/node-image/<arch>` streams
// the master's node image (a fake source here; node-image.it.test.ts uses the real Docker daemon) to a holder of a live
// node join token, without using the token up.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { VERSION } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import type { NodeImageSource } from '../src/nodes/node-image.js';
import { NODE_SOURCE_REPO, nodeImageBuildSource, normalArch } from '../src/nodes/node-image.js';
import { nodeServiceScript, type NodeImageBuild } from '../src/nodes/provision-agent.js';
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

  it('GET /bootstrap/node-registry/<arch>: the registry location for a join token; read-only login or anonymous (task VM-268)', async () => {
    const join = tokens.create({ scope: 'join', name: 'provision P2 deck' }).secret;
    const owner = tokens.create({ scope: 'owner' }).secret;
    const reg = (arch: string, token?: string) =>
      app.inject({
        method: 'GET',
        url: `/bootstrap/node-registry/${arch}`,
        headers: token ? { authorization: `Bearer ${token}` } : {},
      });
    expect((await reg('amd64')).statusCode).toBe(401);
    // No registry configured: 404, the script goes on with the master's image.
    expect((await reg('amd64', join)).statusCode).toBe(404);
    mdb.repos.config.put({
      registry: {
        kind: 'external',
        url: 'https://registry.example.com',
        namespace: 'vm',
        username: 'puller',
        secret: 'W',
      },
    } as never);
    const anon = await reg('x86_64', join);
    expect(anon.statusCode).toBe(200);
    expect(anon.body).toBe(`registry.example.com/vm/vibemachine:${VERSION}-amd64\nregistry.example.com\n\n\n`);
    // With a read-only pull token: its value, never the write token's.
    const put = await app.inject({
      method: 'POST',
      url: '/api/v1/secrets',
      headers: { authorization: `Bearer ${owner}` },
      payload: { name: 'PULL_RO', value: 'read-only-pull-token' },
    });
    expect(put.statusCode, put.body).toBe(201);
    mdb.repos.config.put({
      registry: {
        kind: 'external',
        url: 'https://registry.example.com',
        namespace: 'vm',
        username: 'puller',
        secret: 'W',
        pull_secret: 'PULL_RO',
      },
    } as never);
    const withLogin = await reg('arm64', join);
    expect(withLogin.body).toBe(
      `registry.example.com/vm/vibemachine:${VERSION}-arm64\nregistry.example.com\npuller\nread-only-pull-token\n`,
    );
    expect(withLogin.headers['cache-control']).toBe('no-store');
    expect(tokens.resolve(join)?.grant.kind).toBe('join');
    expect(JSON.stringify(mdb.repos.events.list())).not.toContain('read-only-pull-token');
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
  function runScript(source: NodeImageBuild | null, docker: string, served = false, registry: string | null = null) {
    const bin = join(dir, `bin-${Math.random().toString(36).slice(2)}`);
    mkdirSync(bin);
    const log = join(bin, 'calls.log');
    const fake = (name: string, body: string) =>
      writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    fake('docker', `echo "docker $*" >> '${log}'\n${docker}`);
    // The master has no image for this architecture (404); its build context is there when `served`.
    fake(
      'curl',
      `echo "curl $*" >> '${log}'\ncase "$*" in *node-source.tar.gz*) ${served ? ': > /tmp/vibem-node-source.tar.gz; exit 0' : 'exit 22'} ;; *node-registry*) ${
        registry === null
          ? 'exit 22'
          : `printf '%s\\n' ${registry
              .split('\n')
              .map((l) => `'${l}'`)
              .join(' ')}; exit 0`
      } ;; esac\nexit 22`,
    );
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

  it('pulls the node image of its architecture from the registry first, with a throwaway login (task VM-268)', () => {
    const lines = 'gitea.example.com/vibemachine/vibemachine:0.4.0-amd64\ngitea.example.com\nvibem-pull\npull-pass-123';
    const docker = `case "$1" in image) exit 1 ;; load) cat >/dev/null; exit 1 ;; --config) [ "$3" = login ] && cat >/dev/null; exit 0 ;; esac; exit 0`;
    const ok = runScript(null, docker, false, lines);
    expect(ok.code, ok.out).toBe(0);
    const calls = ok.calls;
    const at = (re: RegExp) => calls.findIndex((c) => re.test(c));
    expect(at(/^curl .*\/bootstrap\/node-registry\/amd64$/)).toBeGreaterThanOrEqual(0);
    expect(
      at(/^docker --config \S+ login --username vibem-pull --password-stdin gitea\.example\.com$/),
    ).toBeGreaterThan(-1);
    expect(
      at(/^docker --config \S+ pull gitea\.example\.com\/vibemachine\/vibemachine:0\.4\.0-amd64$/),
    ).toBeGreaterThan(-1);
    expect(calls).toContain('docker tag gitea.example.com/vibemachine/vibemachine:0.4.0-amd64 vibemachine:dev');
    // Neither the master's image nor a build: the registry had it. The password never is an argument.
    expect(calls.some((c) => c.includes('/bootstrap/node-image/'))).toBe(false);
    expect(calls.join('\n')).not.toContain('pull-pass-123');
    expect(ok.out).toContain('node image pulled from the registry');
    expect(calls.at(-1)).toMatch(/^docker run -d --name vibem-node .* vibemachine:dev$/);

    // Anonymous (no username): no login, just the pull.
    const anon = runScript(null, docker, false, 'r.example.com/ns/vibemachine:0.4.0-amd64\nr.example.com\n\n');
    expect(anon.code, anon.out).toBe(0);
    expect(anon.calls.some((c) => / login /.test(c))).toBe(false);
    expect(
      anon.calls.some((c) => /^docker --config \S+ pull r\.example\.com\/ns\/vibemachine:0\.4\.0-amd64$/.test(c)),
    ).toBe(true);

    // The registry has no image for it: the master's image is next (then build, then pull, as before).
    const missing = runScript(
      null,
      `case "$1" in image) exit 1 ;; load) cat >/dev/null; exit 0 ;; --config) [ "$3" = pull ] && exit 1; [ "$3" = login ] && cat >/dev/null; exit 0 ;; esac; exit 0`,
      false,
      lines,
    );
    expect(missing.calls.some((c) => c.includes('/bootstrap/node-image/amd64'))).toBe(true);
  });

  it('a machine of another architecture builds the node image itself: master sources, then git refs, then pull (task VM-181)', () => {
    const repo = 'https://github.com/vibemachine-hq/vibemachine.git';
    const source: NodeImageBuild = { master: true, commit: 'abc1234', repo, refs: ['abc1234', 'v0.9.0'] };
    const builds = (calls: string[]) => calls.filter((c) => c.startsWith('docker build'));
    // The master's build context builds (docker reads it from stdin): nothing else is tried, the node starts.
    const fromMaster = runScript(
      source,
      `case "$1" in image) exit 1 ;; load) cat >/dev/null; exit 1 ;; esac; exit 0`,
      true,
    );
    expect(fromMaster.code, fromMaster.out).toBe(0);
    expect(
      fromMaster.calls.some((c) => /^curl .*node-source\.tar\.gz -o \/tmp\/vibem-node-source\.tar\.gz$/.test(c)),
    ).toBe(true);
    expect(builds(fromMaster.calls)).toEqual([
      'docker build -t vibemachine:dev -f images/vibemachine/Dockerfile --build-arg VIBEM_BUILD_COMMIT=abc1234 -',
    ]);
    expect(fromMaster.out).toContain("no amd64 node image on the master: building it here from the master's sources");
    expect(fromMaster.calls.at(-1)).toMatch(/^docker run -d --name vibem-node .* vibemachine:dev$/);
    // No build context on the master, the commit is not on the remote: the version tag builds; no pull.
    const fromRepo = runScript(
      source,
      `case "$1" in image) exit 1 ;; load) cat >/dev/null; exit 1 ;; build) case "$*" in *#abc1234) exit 1 ;; esac; exit 0 ;; esac; exit 0`,
    );
    expect(fromRepo.code, fromRepo.out).toBe(0);
    expect(builds(fromRepo.calls)).toEqual([
      `docker build -t vibemachine:dev -f images/vibemachine/Dockerfile --build-arg VIBEM_BUILD_COMMIT=abc1234 ${repo}#abc1234`,
      `docker build -t vibemachine:dev -f images/vibemachine/Dockerfile --build-arg VIBEM_BUILD_COMMIT=v0.9.0 ${repo}#v0.9.0`,
    ]);
    expect(fromRepo.calls.some((c) => c.startsWith('docker pull'))).toBe(false);
    expect(fromRepo.calls.at(-1)).toMatch(/^docker run /);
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

  it("the build source: the master's build context, then the repo at its commit and version tag (task VM-181)", () => {
    const build = { commit: 'abc1234', version: '0.9.0' };
    expect(nodeImageBuildSource({}, build, true)).toEqual({
      master: true,
      commit: 'abc1234',
      repo: NODE_SOURCE_REPO,
      refs: ['abc1234', 'v0.9.0'],
    });
    expect(
      nodeImageBuildSource(
        { VIBEM_NODE_SOURCE_REPO: 'https://gitea.example.com/o/vm.git' },
        { commit: null, version: '0.9.0' },
        false,
      ),
    ).toEqual({ master: false, commit: null, repo: 'https://gitea.example.com/o/vm.git', refs: ['v0.9.0'] });
    expect(nodeImageBuildSource({ VIBEM_NODE_SOURCE_REPO: 'off' }, build, true)).toEqual({
      master: true,
      commit: 'abc1234',
      repo: null,
      refs: [],
    });
    expect(nodeImageBuildSource({ VIBEM_NODE_SOURCE_REPO: 'off' }, build, false)).toBeNull();
    // A ref with shell metacharacters is never used.
    expect(nodeImageBuildSource({}, { commit: 'a;rm -rf /', version: '' }, false)).toBeNull();
  });

  it("GET /bootstrap/node-source.tar.gz serves the master's build context to a live join token (task VM-181)", async () => {
    const path = join(dir, 'node-source.tar.gz');
    writeFileSync(path, 'gzip bytes');
    const joinToken = tokens.create({ scope: 'join' }).secret;
    const fetchCtx = (token?: string) =>
      app.inject({
        method: 'GET',
        url: '/bootstrap/node-source.tar.gz',
        headers: token ? { authorization: `Bearer ${token}` } : {},
      });
    process.env.VIBEM_NODE_SOURCE_TARBALL = join(dir, 'missing.tar.gz');
    try {
      expect((await fetchCtx(joinToken)).statusCode).toBe(404);
      process.env.VIBEM_NODE_SOURCE_TARBALL = path;
      expect((await fetchCtx()).statusCode).toBe(401);
      expect((await fetchCtx(tokens.create({ scope: 'owner' }).secret)).statusCode).toBe(401);
      const res = await fetchCtx(joinToken);
      expect(res.statusCode).toBe(200);
      expect(res.headers['content-type']).toBe('application/gzip');
      expect(res.body).toBe('gzip bytes');
      expect(tokens.resolve(joinToken)?.grant.kind).toBe('join');
      expect(mdb.repos.events.list().some((e) => e.type === 'node.source_served')).toBe(true);
    } finally {
      delete process.env.VIBEM_NODE_SOURCE_TARBALL;
    }
  });
});
