// Autonomous "Add node" part 1 (SPEC §17.36, task 420): one-time provisioning tokens and the bootstrap script served
// at /bootstrap/<token>. The script itself runs in a container in bootstrap.it.test.ts (VIBEM_IT_DOCKER=1).
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { bootstrapScript, ProvisionService } from '../src/nodes/provision.js';
import { NodeTls } from '../src/tls/node-tls.js';
import { memoryDb } from './db.js';
import { listenOnTestPort } from './ports.js';

let dir: string;
let mdb: MasterDatabase;
let t: number;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'vibem-provision-'));
  mdb = memoryDb();
  t = Date.parse('2026-11-28T12:00:00Z');
});
afterEach(() => {
  mdb.close();
  rmSync(dir, { recursive: true, force: true });
});

const CA = { pem: 'PEM', fingerprint: `sha256:${'ab'.repeat(32)}` };
const service = (ca: typeof CA | null = CA) =>
  new ProvisionService({ repos: mdb.repos, ca: () => ca, probeDir: join(dir, 'probe'), now: () => t });

describe('provisioning tokens (task 420)', () => {
  it('are single use, live at most one hour, and only their hash is stored', () => {
    const p = service();
    const created = p.create({ name: 'gpu box' }, 'owner');
    expect(created).toMatchObject({
      name: 'gpu box',
      ca_fingerprint: CA.fingerprint,
      bootstrap_path: `/bootstrap/${created.token}`,
      expires_at: '2026-11-28T13:00:00.000Z',
    });
    expect(created.token).toMatch(/^vbm_prov_[0-9a-f]{40}$/);
    expect(created.cert_hosts).toEqual([]); // no certificate names known to this service
    const withNames = new ProvisionService({
      repos: mdb.repos,
      ca: () => CA,
      certHosts: () => ['localhost', '10.0.1.185'],
      now: () => t,
    }).create({}, 'owner');
    expect(withNames.cert_hosts).toEqual(['localhost', '10.0.1.185']); // the UI checks its address (VM-81)
    const row = mdb.repos.provisionTokens.byHash(createHash('sha256').update(created.token).digest('hex'));
    expect(row).toMatchObject({ id: created.id, used_at: null, created_by: 'owner' });
    expect(JSON.stringify(row)).not.toContain(created.token);
    // Fetching the script does not use it up (a failed attempt can be retried); the probe's registration does.
    expect(p.live(created.token)?.id).toBe(created.id);
    expect(p.consume(created.token)?.id).toBe(created.id);
    expect(p.consume(created.token)).toBeUndefined();
    expect(p.live(created.token)).toBeUndefined();
    // Expiry.
    const other = p.create({ expires_in_s: 60 }, 'owner');
    t += 61_000;
    expect(p.live(other.token)).toBeUndefined();
    expect(p.consume(other.token)).toBeUndefined();
    expect(p.live('vbm_prov_nothex')).toBeUndefined();
  });

  it('refuse a lifetime above an hour and need the internal CA', () => {
    expect(() => service().create({ expires_in_s: 3601 }, 'owner')).toThrow(/60–3600/);
    expect(() => service(null).create({}, 'owner')).toThrow(/internal TLS/);
  });

  it('the script embeds host, token and CA hash; bad tokens or hosts get a script that only explains', () => {
    const p = service();
    const { token } = p.create({}, 'owner');
    const script = p.script(token, '10.0.1.140:3100');
    expect(script).toContain("MASTER_HOST='10.0.1.140:3100'");
    expect(script).toContain(`TOKEN='${token}'`);
    expect(script).toContain(`CA_SHA256='${'ab'.repeat(32)}'`);
    expect(script.startsWith('#!/bin/sh\n')).toBe(true);
    const refusal = p.script('vbm_prov_' + '0'.repeat(40), '10.0.1.140:3100');
    expect(refusal).toMatch(/invalid, used or expired/);
    expect(refusal).toMatch(/exit 1\n$/);
    expect(p.script(token, "evil'; rm -rf /; '")).toMatch(/not usable/);
    expect(p.script(token, undefined)).toMatch(/not usable/);
    expect(p.script(token, '[fd00::1]:3100')).toContain("MASTER_HOST='[fd00::1]:3100'");
    expect(service(null).script(token, 'pi.local')).toMatch(/no internal TLS/);
    // A new line replaces an earlier probe (task VM-176): stopped, its state removed before the new env is written.
    const replace = script.indexOf('rm -f "$CONF/probe.state"');
    expect(replace).toBeGreaterThan(0);
    expect(script.indexOf('systemctl stop vibem-probe.service')).toBeLessThan(replace);
    expect(replace).toBeLessThan(script.indexOf('cat > "$CONF/probe.env"'));
  });

  it('the script is valid POSIX sh (sh -n, and dash when installed)', () => {
    const file = join(dir, 'bootstrap.sh');
    writeFileSync(
      file,
      bootstrapScript({ host: 'pi.local:3100', token: 'vbm_prov_x', caSha256: 'ab', expiresAt: 'soon' }),
    );
    execFileSync('sh', ['-n', file]);
    try {
      execFileSync('dash', ['-n', file]);
    } catch (err) {
      if ((err as { code?: string }).code !== 'ENOENT') throw err;
    }
  });

  it('serves probe builds only for known arches present in the probe dir', () => {
    const p = service();
    expect(p.probeFile('arm64')).toBeNull();
    mkdirSync(join(dir, 'probe'));
    writeFileSync(join(dir, 'probe', 'vibem-probe-arm64.gz'), 'bin');
    expect(p.probeFile('arm64')).toBe(join(dir, 'probe', 'vibem-probe-arm64.gz'));
    expect(p.probeFile('../probe/vibem-probe-arm64')).toBeNull();
    expect(p.probeFile('amd64')).toBeNull();
  });
});

describe('bootstrap endpoints on a master with node TLS (task 420)', () => {
  let app: FastifyInstance;
  let port: number;
  let owner: string;
  let tls: NodeTls;

  beforeEach(async () => {
    const tokens = new TokenService({ repos: mdb.repos });
    owner = tokens.create({ scope: 'owner' }).secret;
    tls = new NodeTls({ dir: join(dir, 'tls'), local: () => ({ dns: ['localhost'], ips: ['127.0.0.1'] }) });
    mkdirSync(join(dir, 'probe'));
    writeFileSync(join(dir, 'probe', 'vibem-probe-arm64.gz'), 'probe-bytes');
    process.env.VIBEM_PROBE_DIR = join(dir, 'probe');
    app = await buildApp({
      env: loadEnv({ VIBEM_ROLE: 'master' }),
      logger: pino({ level: 'silent' }),
      db: mdb,
      tokens,
      nodeTls: tls,
    });
    delete process.env.VIBEM_PROBE_DIR;
    port = await listenOnTestPort((p) => app.listen({ port: p, host: '127.0.0.1' }));
  });
  afterEach(async () => {
    await app.close();
  });

  // Both tests get the same port: no pooled keep-alive socket may outlive a test's server.
  const get = (url: string) => fetch(url, { headers: { connection: 'close' } });
  const create = async (token = owner, body: object = { name: 'nas' }) =>
    fetch(`http://127.0.0.1:${port}/api/v1/nodes/provision-tokens`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', connection: 'close' },
      body: JSON.stringify(body),
    });

  it('owner creates a token; the CA, the script and the probe are public for a live token', async () => {
    const res = await create();
    expect(res.status).toBe(201);
    const created = (await res.json()) as {
      token: string;
      bootstrap_path: string;
      ca_fingerprint: string;
      bootstrap_url: string;
      bootstrap_warning: string | null;
    };
    expect(created.ca_fingerprint).toBe(tls.ca().fingerprint);
    // Created over loopback (task VM-201): the URL ends in the path and the master says why the owner should check it.
    expect(created.bootstrap_url.endsWith(created.bootstrap_path)).toBe(true);
    expect(created.bootstrap_warning).toMatch(/loopback/);
    const base = `http://127.0.0.1:${port}`;
    const ca = await get(`${base}/bootstrap/ca.pem`);
    expect(ca.headers.get('cache-control')).toBe('no-store');
    expect(await ca.text()).toBe(tls.ca().pem);
    const script = await (await get(`${base}${created.bootstrap_path}`)).text();
    expect(script).toContain(`MASTER_HOST='127.0.0.1:${port}'`);
    expect(script).toContain(`CA_SHA256='${created.ca_fingerprint.slice('sha256:'.length)}'`);
    const probe = await get(`${base}${created.bootstrap_path}/probe/arm64`);
    expect(probe.status).toBe(200);
    expect(await probe.text()).toBe('probe-bytes');
    expect((await get(`${base}${created.bootstrap_path}/probe/amd64`)).status).toBe(404);
    expect((await get(`${base}/bootstrap/vbm_prov_${'0'.repeat(40)}/probe/arm64`)).status).toBe(410);
    // Audited (without the secret).
    const events = mdb.repos.events.list({ type: 'node.provision_token' } as never) as unknown as {
      items?: { summary: string }[];
    };
    expect(JSON.stringify(events)).not.toContain(created.token);
  });

  it('only the owner creates tokens', async () => {
    expect((await create('vbm_nope')).status).toBe(401);
    expect((await create(owner, { expires_in_s: 7200 })).status).toBe(400);
  });
});
