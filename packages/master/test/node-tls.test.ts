// Internal TLS of the node channel (task 260): the CA store (permissions, reuse, rotation) and the master serving
// plain HTTP and TLS on one port, the CA at /nodes/ca and its fingerprint on join tokens.
import { X509Certificate } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { request as httpsRequest } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { masterCertNames } from '@vibem/node';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { bareHost, certHosts, NodeTls, splitHosts } from '../src/tls/node-tls.js';
import { certFingerprint, issueCert } from '../src/tls/x509.js';
import { memoryDb } from './db.js';
import { listenOnTestPort } from './ports.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'vibem-tls-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const local = () => ({ dns: ['localhost', 'pi.local'], ips: ['127.0.0.1', '10.0.1.140'] });

describe('NodeTls (task 260)', () => {
  it('creates the CA and a server certificate once, keys 0600, and reuses them', () => {
    const tls = new NodeTls({ dir: join(dir, 'tls'), local, hosts: ['vibem.example'] });
    const first = tls.ensure();
    expect(first.issued).toBe('none yet');
    expect(statSync(join(dir, 'tls')).mode & 0o777).toBe(0o700);
    expect(statSync(join(dir, 'tls', 'ca.key')).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, 'tls', 'server.key')).mode & 0o777).toBe(0o600);
    const server = new X509Certificate(first.serverCert);
    expect(server.checkIssued(new X509Certificate(first.caCert))).toBe(true);
    expect(server.checkHost('vibem.example')).toBe('vibem.example');
    expect(server.checkIP('10.0.1.140')).toBe('10.0.1.140');
    expect(first.fingerprint).toBe(certFingerprint(first.caCert));
    const again = new NodeTls({ dir: join(dir, 'tls'), local, hosts: ['vibem.example'] }).ensure();
    expect(again.issued).toBeNull();
    expect(again.serverCert).toBe(first.serverCert);
    expect(again.fingerprint).toBe(first.fingerprint);
  });

  it('re-issues the server certificate before expiry, for a new address, or from a foreign CA; the CA stays', () => {
    const path = join(dir, 'tls');
    const first = new NodeTls({ dir: path, local }).ensure();
    const later = Date.now() + 340 * 86_400_000;
    expect(new NodeTls({ dir: path, local, now: () => later }).ensure().issued).toBe('expires soon');
    const moved = () => ({ dns: ['localhost'], ips: ['127.0.0.1', '10.0.0.7'] });
    expect(new NodeTls({ dir: path, local: moved }).ensure().issued).toBe('missing 10.0.0.7');
    const foreign = new NodeTls({ dir: join(dir, 'foreign'), local: moved }).ensure();
    writeFileSync(join(path, 'server.crt'), foreign.serverCert);
    expect(new NodeTls({ dir: path, local: moved }).ensure().issued).toBe('not issued by the current CA');
    expect(new NodeTls({ dir: path, local: moved }).ensure().fingerprint).toBe(first.fingerprint);
  });

  it('every server certificate carries vibem-master; an older one is re-issued for it (task VM-580)', () => {
    const path = join(dir, 'tls');
    const first = new NodeTls({ dir: path, local }).ensure();
    expect(new X509Certificate(first.serverCert).checkHost('vibem-master')).toBe('vibem-master');
    const ca = { cert: first.caCert, key: readFileSync(join(path, 'ca.key'), 'utf8') };
    const old = issueCert({ cn: 'vibem-master', ...local(), serverAuth: true, days: 365, issuer: ca });
    writeFileSync(join(path, 'server.crt'), old.cert);
    writeFileSync(join(path, 'server.key'), old.key);
    expect(new NodeTls({ dir: path, local }).ensure().issued).toBe('missing vibem-master');
    expect(new NodeTls({ dir: path, local }).serverNames()).toContain('vibem-master');
    // Not an address to offer anybody (join lines, the Add node dialog's certificate hint).
    expect(new NodeTls({ dir: path, local }).addressNames()).not.toContain('vibem-master');
    expect(new NodeTls({ dir: path, local }).addressNames()).toContain('pi.local');
  });
});

describe('certificate names from the environment (task VM-81)', () => {
  // A master in Docker sees only its container addresses; the host's LAN IP comes from the environment.
  const docker = () => ({ dns: ['localhost', 'c0ffee'], ips: ['127.0.0.1', '172.20.0.2'] });

  it('certHosts takes VIBEM_PUBLIC_HOSTS and the host of VIBEM_RUN_MASTER_URL, bare', () => {
    expect(bareHost('http://10.0.1.185:3200/')).toBe('10.0.1.185');
    expect(bareHost('vibem.lan:3200')).toBe('vibem.lan');
    expect(bareHost('[fd00::5]:3200')).toBe('fd00::5');
    expect(bareHost('fd00::5')).toBe('fd00::5');
    expect(bareHost('  ')).toBeUndefined();
    expect(certHosts(['Vibem.LAN', '10.0.1.185'], 'http://10.0.1.185:3200')).toEqual(['vibem.lan', '10.0.1.185']);
    expect(certHosts([], undefined)).toEqual([]);
    expect(splitHosts(['vibem.lan', '10.0.1.185', 'fd00::5'])).toEqual({
      dns: ['vibem.lan'],
      ips: ['10.0.1.185', 'fd00::5'],
    });
  });

  it('IP literals become IP SANs (curl matches them); names stay DNS SANs', () => {
    const hosts = certHosts(['vibem.lan'], 'http://10.0.1.185:3200');
    const m = new NodeTls({ dir: join(dir, 'tls'), hosts, local: docker }).ensure();
    const x = new X509Certificate(m.serverCert);
    expect(x.checkIP('10.0.1.185')).toBe('10.0.1.185');
    expect(x.checkHost('vibem.lan')).toBe('vibem.lan');
    expect(x.subjectAltName).toContain('IP Address:10.0.1.185');
    expect(x.subjectAltName).not.toContain('DNS:10.0.1.185');
    expect(new NodeTls({ dir: join(dir, 'tls'), hosts, local: docker }).serverNames()).toEqual(
      expect.arrayContaining(['vibem.lan', '10.0.1.185', '172.20.0.2']),
    );
  });

  it('a certificate from before (the IP as a DNS name, or not at all) is re-issued on start; the CA stays', () => {
    const path = join(dir, 'tls');
    const before = new NodeTls({ dir: path, local: docker }).ensure();
    expect(new X509Certificate(before.serverCert).checkIP('10.0.1.185')).toBeUndefined();
    const after = new NodeTls({ dir: path, hosts: ['10.0.1.185'], local: docker }).ensure();
    expect(after.issued).toBe('missing 10.0.1.185');
    expect(after.fingerprint).toBe(before.fingerprint);
    expect(new X509Certificate(after.serverCert).checkIP('10.0.1.185')).toBe('10.0.1.185');
    expect(new NodeTls({ dir: path, hosts: ['10.0.1.185'], local: docker }).ensure().issued).toBeNull();
  });
});

describe('master with node TLS on its port (task 260)', () => {
  let mdb: MasterDatabase;
  let app: FastifyInstance;
  let port: number;
  let owner: string;
  let tls: NodeTls;

  beforeEach(async () => {
    mdb = memoryDb();
    const tokens = new TokenService({ repos: mdb.repos });
    owner = tokens.create({ scope: 'owner' }).secret;
    tls = new NodeTls({ dir: join(dir, 'tls'), local });
    app = await buildApp({
      env: loadEnv({ VIBEM_ROLE: 'master' }),
      logger: pino({ level: 'silent' }),
      db: mdb,
      tokens,
      nodeTls: tls,
    });
    port = await listenOnTestPort((p) => app.listen({ port: p, host: '127.0.0.1' }));
  });
  afterEach(async () => {
    await app.close();
    mdb.close();
  });

  const https = (path: string, ca: string, init: { method?: string; body?: string; token?: string } = {}) =>
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = httpsRequest(
        {
          host: '127.0.0.1',
          port,
          path,
          method: init.method ?? 'GET',
          ca,
          headers: {
            ...(init.body ? { 'content-type': 'application/json' } : {}),
            ...(init.token ? { authorization: `Bearer ${init.token}` } : {}),
          },
        },
        (res) => {
          let body = '';
          res.on('data', (d: Buffer) => (body += d.toString()));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
        },
      );
      req.on('error', reject);
      req.end(init.body);
    });

  it('serves HTTP and TLS on the same port; the CA is public and pinned by join tokens', async () => {
    const plain = await fetch(`http://127.0.0.1:${port}/api/v1/health`);
    expect(plain.status).toBe(200);
    const ca = tls.ca();
    const secure = await https('/api/v1/health', ca.pem);
    expect(secure.status).toBe(200);
    const served = (await (await fetch(`http://127.0.0.1:${port}/api/v1/nodes/ca`)).json()) as {
      pem: string;
      fingerprint: string;
    };
    expect(served).toEqual({ pem: ca.pem, fingerprint: ca.fingerprint });
    const token = await https('/api/v1/nodes/tokens', ca.pem, { method: 'POST', body: '{}', token: owner });
    expect(token.status).toBe(201);
    expect(JSON.parse(token.body)).toMatchObject({ ca_fingerprint: ca.fingerprint, secret: expect.any(String) });
    // A client pinning another CA refuses the server.
    const other = new NodeTls({ dir: join(dir, 'other'), local }).ca().pem;
    await expect(https('/api/v1/health', other)).rejects.toThrow(/certificate|signature/i);
  });

  it('git reaches the master as vibem-master with only the CA, host name checked (task VM-580)', async () => {
    const ca = tls.ca();
    // What the node reads before a run: the served certificate carries the name.
    expect(await masterCertNames(`https://127.0.0.1:${port}`, ca.pem)).toContain('vibem-master');
    const caFile = join(dir, 'ca.pem');
    writeFileSync(caFile, ca.pem);
    // A run's git (libcurl): the CA for the URL only, the name mapped like the run's /etc/hosts entry.
    // Async: the master answering git runs in this process.
    const git = (url: string) =>
      new Promise<string>((resolve) => {
        execFile(
          'git',
          [
            '-c',
            `http.${url}.sslCAInfo=${caFile}`,
            '-c',
            `http.curloptResolve=vibem-master:${port}:127.0.0.1`,
            '-c',
            `http.curloptResolve=other-name:${port}:127.0.0.1`,
            'ls-remote',
            `${url}git-proxy/none.git`,
          ],
          { timeout: 20_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_GLOBAL: '/dev/null' } },
          (_err, _stdout, stderr) => resolve(String(stderr)),
        );
      });
    const ok = await git(`https://vibem-master:${port}/`);
    // TLS holds; the proxy itself refuses the missing credentials.
    expect(ok).not.toMatch(/SSL|certificate/i);
    expect(ok).toMatch(/401|Authentication|could not read Username|terminal prompts disabled|not found|404/i);
    // A name outside the certificate fails the host-name check.
    expect(await git(`https://other-name:${port}/`)).toMatch(/SSL|certificate|subject/i);
  });

  it('WebSocket upgrades work over TLS (the node channel answers its auth check)', async () => {
    const status = await new Promise<number>((resolve) => {
      const ws = new WebSocket(`wss://127.0.0.1:${port}/api/v1/nodes/ws`, { ca: tls.ca().pem });
      ws.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
      ws.on('error', () => resolve(-1));
    });
    expect(status).toBe(401);
  });

  it('a join token without TLS has no fingerprint; /nodes/ca is 404', async () => {
    const m = memoryDb();
    const tokens = new TokenService({ repos: m.repos });
    const o = tokens.create({ scope: 'owner' }).secret;
    const plain = await buildApp({
      env: loadEnv({ VIBEM_ROLE: 'master' }),
      logger: pino({ level: 'silent' }),
      db: m,
      tokens,
    });
    try {
      const res = await plain.inject({
        method: 'POST',
        url: '/api/v1/nodes/tokens',
        headers: { authorization: `Bearer ${o}` },
        payload: {},
      });
      expect(res.json()).toMatchObject({ ca_fingerprint: null });
      expect((await plain.inject({ method: 'GET', url: '/api/v1/nodes/ca' })).statusCode).toBe(404);
    } finally {
      await plain.close();
      m.close();
    }
  });

  it('the join address is never loopback when the master knows another one (task VM-408)', async () => {
    const m = memoryDb();
    const tokens = new TokenService({ repos: m.repos });
    const o = tokens.create({ scope: 'owner' }).secret;
    const plain = await buildApp({
      env: loadEnv({ VIBEM_ROLE: 'master', VIBEM_PUBLIC_HOSTS: '10.0.1.140' }),
      logger: pino({ level: 'silent' }),
      db: m,
      tokens,
    });
    const create = async (host: string) =>
      (
        await plain.inject({
          method: 'POST',
          url: '/api/v1/nodes/tokens',
          headers: { authorization: `Bearer ${o}`, host },
          payload: {},
        })
      ).json() as { master_url: string; master_url_warning: string | null };
    try {
      // Over an SSH tunnel: the master picks its public address and says so.
      const tunnel = await create('127.0.0.1:3113');
      expect(tunnel.master_url).toBe('http://10.0.1.140:3113');
      expect(tunnel.master_url_warning).toMatch(/loopback/);
      // Over the LAN: the address the owner used, no warning.
      expect(await create('10.0.1.7:3200')).toMatchObject({
        master_url: 'http://10.0.1.7:3200',
        master_url_warning: null,
      });
    } finally {
      await plain.close();
      m.close();
    }
  });
});
