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
import { normalArch } from '../src/nodes/node-image.js';
import { NO_IMAGE_HINT, nodeServiceScript } from '../src/nodes/provision-agent.js';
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
    // A build of a known commit (VM-533): joins pull `<version>-3ecb144f-<arch>`, never a moving alias.
    buildInfo: { version: VERSION, commit: '3ecb144f'.padEnd(40, '0'), dirty: false, built_at: null, image: null },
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
    expect(anon.body).toBe(
      `registry.example.com/vm/vibemachine:${VERSION}-3ecb144f-amd64\nregistry.example.com\n\n\nhttps\n\n`,
    );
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
      `registry.example.com/vm/vibemachine:${VERSION}-3ecb144f-arm64\nregistry.example.com\npuller\nread-only-pull-token\nhttps\n\n`,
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
    expect(script).toContain(`docker pull 'vibemachine:dev' || {`);
    // A machine never builds the node image itself (owner decision 2026-11-30, VM-181).
    expect(script).not.toContain('docker build');
    expect(script).not.toContain('node-source');
    expect(script).toContain('-e VIBEM_JOIN_TOKEN="$VIBEM_JOIN"');
    expect(normalArch('x86_64')).toBe('amd64');
    expect(normalArch('aarch64')).toBe('arm64');
  });

  /**
   * Runs the script under sh with fake `docker`, `curl` and system commands on PATH (the probe env from a temp file):
   * what it does on a machine whose architecture the master has no image for (task VM-181).
   */
  function runScript(docker: string, registry: string | null = null, ids = { uid: 1000, gid: 1000 }) {
    const bin = join(dir, `bin-${Math.random().toString(36).slice(2)}`);
    mkdirSync(bin);
    const log = join(bin, 'calls.log');
    const fake = (name: string, body: string) =>
      writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    fake('docker', `echo "docker $*" >> '${log}'\n${docker}`);
    // The master has no image for this architecture (404).
    fake(
      'curl',
      `echo "curl $*" >> '${log}'\ncase "$*" in *node-registry*) ${
        registry === null
          ? 'exit 22'
          : `printf '%s\\n' ${registry
              .split('\n')
              .map((l) => `'${l}'`)
              .join(' ')}; exit 0`
      } ;; esac\nexit 22`,
    );
    for (const c of ['useradd', 'chown', 'mkdir']) fake(c, 'exit 0');
    fake('id', `case "$1" in -g) echo ${ids.gid} ;; *) echo ${ids.uid} ;; esac`);
    fake('stat', 'echo 999');
    fake('uname', 'echo x86_64');
    const env = join(bin, 'probe.env');
    writeFileSync(env, 'VIBEM_MASTER=https://master.example:3100\n');
    const script = nodeServiceScript({
      image: 'vibemachine:dev',
      token: 'vbm_tok',
      name: 'deck',
      caFingerprint: null,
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
    const ok = runScript(docker, lines);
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
    const anon = runScript(docker, 'r.example.com/ns/vibemachine:0.4.0-amd64\nr.example.com\n\n');
    expect(anon.code, anon.out).toBe(0);
    expect(anon.calls.some((c) => / login /.test(c))).toBe(false);
    expect(
      anon.calls.some((c) => /^docker --config \S+ pull r\.example\.com\/ns\/vibemachine:0\.4\.0-amd64$/.test(c)),
    ).toBe(true);

    // The registry has no image for it: the master's image is next (then the pull, as before).
    const missing = runScript(
      `case "$1" in image) exit 1 ;; load) cat >/dev/null; exit 0 ;; --config) [ "$3" = pull ] && exit 1; [ "$3" = login ] && cat >/dev/null; exit 0 ;; esac; exit 0`,
      lines,
    );
    expect(missing.calls.some((c) => c.includes('/bootstrap/node-image/amd64'))).toBe(true);
  });

  it('a plain-HTTP registry the machine refuses prints the insecure-registries hint (VM-291)', () => {
    const lines = '10.0.1.5:3000/vibemachine/vibemachine:0.4.0-amd64\n10.0.1.5:3000\n\n';
    const docker =
      'case "$1" in image) exit 1 ;; load) cat >/dev/null; exit 1 ;; ' +
      '--config) [ "$3" = pull ] && { echo "Error response from daemon: Get \\"https://10.0.1.5:3000/v2/\\": http: server gave HTTP response to HTTPS client" >&2; exit 1; }; exit 0 ;; ' +
      'pull) exit 1 ;; esac; exit 0';
    const res = runScript(docker, lines);
    expect(res.code).not.toBe(0);
    expect(res.out).toContain('server gave HTTP response to HTTPS client');
    expect(res.out).toContain(
      'hint: 10.0.1.5:3000 answers plain HTTP; add it to insecure-registries in /etc/docker/daemon.json and restart Docker',
    );
  });

  it('an http:// registry that fails with a TLS/x509 error gets the hint too; an https:// one does not (VM-291)', () => {
    const docker =
      'case "$1" in image) exit 1 ;; load) cat >/dev/null; exit 1 ;; ' +
      '--config) [ "$3" = login ] && { cat >/dev/null; echo "Error response from daemon: Get \\"https://10.0.1.5:8085/v2/\\": tls: failed to verify certificate: x509: certificate signed by unknown authority" >&2; exit 1; }; exit 0 ;; ' +
      'pull) exit 1 ;; esac; exit 0';
    const hint = 'hint: 10.0.1.5:8085 answers plain HTTP; add it to insecure-registries';
    const http = runScript(docker, '10.0.1.5:8085/vm/vibemachine:0.4.0-amd64\n10.0.1.5:8085\npuller\npw\nhttp');
    expect(http.out).toContain('x509: certificate signed by unknown authority');
    expect(http.out).toContain(hint);
    const https = runScript(docker, '10.0.1.5:8085/vm/vibemachine:0.4.0-amd64\n10.0.1.5:8085\npuller\npw\nhttps');
    expect(https.out).toContain('x509');
    expect(https.out).not.toContain(hint);
  });

  it('a machine of another architecture never builds the node image: without one anywhere it stops and says how to get one (task VM-181)', () => {
    // Neither the registry nor the master has it, the plain pull fails: no build, no node container, the hint.
    const none = runScript(`case "$1" in image|pull) exit 1 ;; load) cat >/dev/null; exit 1 ;; esac; exit 0`);
    expect(none.code).not.toBe(0);
    expect(none.calls.some((c) => c.includes('/bootstrap/node-image/amd64'))).toBe(true);
    expect(none.calls.some((c) => c.startsWith('docker pull'))).toBe(true);
    expect(none.calls.some((c) => /^docker (build|buildx|run)/.test(c))).toBe(false);
    expect(none.out).toContain('no amd64 node image: neither in the registry nor on the master.');
    expect(none.out).toContain(NO_IMAGE_HINT.replace('$ARCH', 'amd64'));
    // The image is there already: no download at all.
    const present = runScript('exit 0');
    expect(present.calls.some((c) => /^(curl|docker build|docker load|docker pull)/.test(c))).toBe(false);
    expect(present.code).toBe(0);
  });

  it('the node volume is handed to vibem before the node starts, whatever its uid (task VM-293)', () => {
    // The Steam Deck: vibem is uid 988; the image's /data (and so a new volume) belongs to uid 1000.
    const deck = runScript('exit 0', null, { uid: 988, gid: 977 });
    expect(deck.code, deck.out).toBe(0);
    const at = (re: RegExp) => deck.calls.findIndex((c) => re.test(c));
    const create = at(/^docker volume create vibem-node-data$/);
    const chown = at(
      /^docker run --rm --memory 64m --user 0 --entrypoint chown -v vibem-node-data:\/data:nocopy vibemachine:dev -R 988:977 \/data$/,
    );
    const node = at(/^docker run -d --name vibem-node /);
    expect(create).toBeGreaterThan(-1);
    expect(chown).toBeGreaterThan(create);
    expect(node).toBeGreaterThan(chown);
    expect(deck.calls[node]).toContain('--user 988:977');
    expect(deck.calls[node]).toContain('-v vibem-node-data:/data:nocopy');
    // The chown failing stops the script: no node that would use up its join token and then crash.
    const failed = runScript('case "$*" in *"--entrypoint chown"*) exit 1 ;; esac; exit 0', null, {
      uid: 988,
      gid: 977,
    });
    expect(failed.code).not.toBe(0);
    expect(failed.calls.some((c) => c.startsWith('docker run -d'))).toBe(false);
  });

  it('GET /bootstrap/node-source.tar.gz is gone: machines being provisioned get no build context (task VM-181)', async () => {
    // Even with a build context on the master (nodes still build from it over their own token, VM-277).
    const path = join(dir, 'node-source.tar.gz');
    writeFileSync(path, 'gzip bytes');
    process.env.VIBEM_NODE_SOURCE_TARBALL = path;
    try {
      const joinToken = tokens.create({ scope: 'join' }).secret;
      const res = await app.inject({
        method: 'GET',
        url: '/bootstrap/node-source.tar.gz',
        headers: { authorization: `Bearer ${joinToken}` },
      });
      // No route: at most the web app's fallback answers.
      expect(res.headers['content-type']).not.toBe('application/gzip');
      expect(res.body).not.toBe('gzip bytes');
    } finally {
      delete process.env.VIBEM_NODE_SOURCE_TARBALL;
    }
  });
});
