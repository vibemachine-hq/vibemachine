// Node channel over the master's internal TLS (task 260): a master on a non-loopback local address (Docker's bridge
// when there is one, so nothing listens on the LAN), `vibem-node join` pinning the CA by fingerprint (wrong one →
// refused, none → usage error), then the node channel over wss with the pinned CA, which the master treats as secure —
// so session secrets need no VIBEM_NODE_SECRETS_INSECURE.
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../master/src/app.js';
import { TokenService } from '../../master/src/auth/tokens.js';
import type { MasterDatabase } from '../../master/src/db/index.js';
import { loadEnv } from '../../master/src/env.js';
import { createLogger } from '../../master/src/logger.js';
import { Redactor } from '../../master/src/redact.js';
import { NodeTls } from '../../master/src/tls/node-tls.js';
import { memoryDb } from '../../master/test/db.js';
import { listenOnTestPort } from '../../master/test/ports.js';
import { pinnedFetch } from '../../cli/src/http.js';
import { NodeAgent, nodeHello, nodeMain, pinnedWebSocketFactory, runMasterUrl } from '../src/index.js';
import { masterRefusesToken } from '../src/join.js';

/** A local IPv4 address that is not loopback, Docker's bridge first. */
function localAddress(): string | undefined {
  const all = Object.entries(networkInterfaces()).flatMap(([name, list]) =>
    (list ?? []).filter((a) => a.family === 'IPv4' && !a.internal).map((a) => ({ name, address: a.address })),
  );
  return (all.find((a) => a.name === 'docker0') ?? all[0])?.address;
}

const address = localAddress();
let db: MasterDatabase;
let app: Awaited<ReturnType<typeof buildApp>>;
let dir: string;
let owner: string;
let master: string;
let tls: NodeTls;

beforeAll(async () => {
  if (!address) return;
  dir = await mkdtemp(join(tmpdir(), 'vibem-tls-e2e-'));
  db = memoryDb();
  const tokens = new TokenService({ repos: db.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  tls = new NodeTls({ dir: join(dir, 'tls'), local: () => ({ dns: ['localhost'], ips: [address] }) });
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: createLogger({ level: 'silent', redactor: new Redactor() }),
    db,
    tokens,
    nodeTls: tls,
  });
  const port = await listenOnTestPort((p) => app.listen({ port: p, host: address }));
  master = `https://${address}:${port}`;
});
afterAll(async () => {
  if (!address) return;
  await app.close();
  db.close();
  await rm(dir, { recursive: true, force: true });
});

async function joinToken(): Promise<{ secret: string; ca_fingerprint: string }> {
  const res = await fetch(`${master.replace('https:', 'http:')}/api/v1/nodes/tokens`, {
    method: 'POST',
    headers: { authorization: `Bearer ${owner}`, 'content-type': 'application/json' },
    body: '{}',
  });
  return (await res.json()) as { secret: string; ca_fingerprint: string };
}

describe.skipIf(!address)('node channel over the internal TLS (task 260)', () => {
  it('join pins the CA; a wrong fingerprint or none is refused; the channel is secure', async () => {
    const out: string[] = [];
    const err: string[] = [];
    const config = join(dir, 'node.json');
    const io = { env: { VIBEM_NODE_CONFIG: config }, out: (l: string) => out.push(l), err: (l: string) => err.push(l) };

    const t1 = await joinToken();
    expect(t1.ca_fingerprint).toBe(tls.ca().fingerprint);
    // No fingerprint: no trust on first sight.
    expect(await nodeMain(['join', '--master', master, '--token', t1.secret], io)).toBe(2);
    expect(err.at(-1)).toMatch(/--ca-sha256/);
    // A wrong fingerprint (an attacker's CA would have another one): refused, nothing stored.
    const wrong = `sha256:${'0'.repeat(64)}`;
    expect(await nodeMain(['join', '--master', master, '--token', t1.secret, '--ca-sha256', wrong], io)).toBe(1);
    expect(err.at(-1)).toMatch(/ca_mismatch|fingerprint/);
    await expect(readFile(config, 'utf8')).rejects.toThrow();
    // The right one, written like people copy it (upper case with colons) also works.
    const pretty = `SHA256:${t1.ca_fingerprint.slice('sha256:'.length).toUpperCase().match(/.{2}/g)!.join(':')}`;
    const joined = await nodeMain(['join', '--master', master, '--token', t1.secret, '--ca-sha256', pretty], io);
    expect(joined, err.join('\n')).toBe(0);
    const cfg = JSON.parse(await readFile(config, 'utf8')) as {
      master: string;
      token: string;
      node_id: string;
      ca: string;
    };
    expect(cfg).toMatchObject({ master, ca: tls.ca().pem });
    // Runs reach the master over TLS too (VM-34): the session's vibem CLI pins the CA it gets as VIBEM_CA_FILE.
    expect(runMasterUrl(cfg)).toBe(master);
    const health = await pinnedFetch(cfg.ca)(`${master}/api/v1/health`, { method: 'GET', headers: {} });
    expect(health.status).toBe(200);
    // The watchdog's question to the master goes over the pinned CA too (VM-2457).
    const { master: at, ca } = cfg;
    expect(await masterRefusesToken({ master: at, ca, token: cfg.token })).toBe(false);
    expect(await masterRefusesToken({ master: at, ca, token: 'fake-unknown-token' })).toBe(true);
    // A name outside the certificate works too (pinned CA, no host-name check): packages/cli/src/http-tls.test.ts.

    const agent = new NodeAgent({
      master: cfg.master,
      token: cfg.token,
      hello: nodeHello,
      heartbeat: async () => ({}),
      connect: pinnedWebSocketFactory(cfg.ca),
    });
    agent.start();
    try {
      const end = Date.now() + 8000;
      while (agent.state !== 'connected' && Date.now() < end) await new Promise((r) => setTimeout(r, 25));
      expect(agent.state).toBe('connected');
      // TLS from a non-loopback peer: secrets may use this channel without the insecure opt-in.
      expect(app.nodes!.channelSecure(cfg.node_id)).toBe(true);
    } finally {
      await agent.stop();
    }
  });
});
