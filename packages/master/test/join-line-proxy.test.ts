// The join line of an owner who opened VibeMachine through the documented HTTPS proxy (VM-2465, docs/INSTALL.md section
// 7): it names the master's own address, because the proxy's certificate is not from the CA the node pins.
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import { loadEnv } from '../src/env.js';
import { createLogger } from '../src/logger.js';
import { Redactor } from '../src/redact.js';
import { NodeTls } from '../src/tls/node-tls.js';
import { certFingerprint, createCa, issueCert } from '../src/tls/x509.js';
import { memoryDb } from './db.js';
import { freeTestPort } from './ports.js';
import { pinMasterCa } from '@vibem/node';

const LAN = 'http://192.0.2.10:3100';
beforeEach(() => vi.stubEnv('VIBEM_RUN_MASTER_URL', LAN));
afterEach(() => vi.unstubAllEnvs());

/** The answer of `POST /nodes/tokens` to a browser that reached the master as `headers` say. */
async function joinLine(headers: Record<string, string>) {
  const dir = await mkdtemp(join(tmpdir(), 'nrem-proxy-'));
  const db = memoryDb();
  const tokens = new TokenService({ repos: db.repos });
  const owner = tokens.create({ scope: 'owner' }).secret;
  const app = await buildApp({
    env: loadEnv({
      VIBEM_ROLE: 'master',
      VIBEM_TRUSTED_PROXIES: '127.0.0.1/32',
      VIBEM_PUBLIC_HOSTS: 'vibem.example.com,192.0.2.10',
    }),
    logger: createLogger({ level: 'silent', redactor: new Redactor() }),
    db,
    tokens,
    nodeTls: new NodeTls({ dir: join(dir, 'tls') }),
  });
  try {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/nodes/tokens',
      headers: { authorization: `Bearer ${owner}`, ...headers },
      payload: {},
    });
    expect(res.statusCode, res.body).toBeLessThan(300);
    const { master_url, master_url_warning } = res.json<{ master_url: string; master_url_warning: string | null }>();
    return { master_url, master_url_warning };
  } finally {
    await app.close();
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
}

it('control: opened on the master’s own port, the line names that address', async () => {
  const line = await joinLine({ host: '192.0.2.10:3100' });
  expect(line.master_url).toMatch(/^https?:\/\/192\.0\.2\.10:3100$/);
});

it('opened through the HTTPS proxy, the line names the master’s own address and says why', async () => {
  const line = await joinLine({ host: 'vibem.example.com', 'x-forwarded-proto': 'https' });
  expect(line.master_url).toBe('https://192.0.2.10:3100');
  expect(line.master_url_warning).toMatch(/through the proxy vibem\.example\.com.*VIBEM_RUN_MASTER_URL/);
});

it.each([
  ['the master’s own port', false, /^pinned$/],
  ['the proxy with its own certificate (what makes the line useless)', true, /^ca_mismatch/],
])('control: `vibem-node join` against %s', async (_name, proxy, expected) => {
  const own = createCa('VibeMachine master CA (test)');
  const other = createCa('Caddy Local Authority');
  const cert = issueCert({ cn: 'x', ips: ['127.0.0.1'], serverAuth: true, days: 1, issuer: proxy ? other : own });
  const server = createServer({ key: cert.key, cert: cert.cert }, (_req, res) =>
    res.end(JSON.stringify({ pem: own.cert, fingerprint: certFingerprint(own.cert) })),
  );
  const port = await freeTestPort();
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', r));
  const url = `https://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const answer = await pinMasterCa(url, certFingerprint(own.cert)).then(
    () => 'pinned',
    (e: Error & { code?: string }) => `${e.code}: ${e.message}`,
  );
  await new Promise((r) => (server.closeAllConnections(), server.close(r)));
  expect(answer).toMatch(expected);
});
