// VM-201 acceptance: `vibem node provision` from a loopback CLI (the host wrapper runs it inside the master container)
// prints the master's LAN URL from VIBEM_RUN_MASTER_URL with its published port, not 127.0.0.1.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../master/src/app.js';
import { TokenService } from '../../master/src/auth/tokens.js';
import { loadEnv } from '../../master/src/env.js';
import { createLogger } from '../../master/src/logger.js';
import { Redactor } from '../../master/src/redact.js';
import { NodeTls } from '../../master/src/tls/node-tls.js';
import { memoryDb } from '../../master/test/db.js';
import { listenOnTestPort } from '../../master/test/ports.js';
import { main } from '../src/index.js';
import { fakeIO } from './io.js';

let app: Awaited<ReturnType<typeof buildApp>>;
let url: string;
let owner: string;
const dir = mkdtempSync(join(tmpdir(), 'vibem-cli-provision-'));
const db = memoryDb();

beforeAll(async () => {
  const tokens = new TokenService({ repos: db.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  const before = process.env.VIBEM_RUN_MASTER_URL;
  // Prod-like: the container listens on 3100, the host publishes it on 3200.
  process.env.VIBEM_RUN_MASTER_URL = 'http://10.0.1.140:3200';
  try {
    app = await buildApp({
      env: loadEnv({ VIBEM_ROLE: 'master', VIBEM_PUBLIC_HOSTS: '10.0.1.140' }),
      logger: createLogger({ level: 'silent', redactor: new Redactor() }),
      db,
      tokens,
      nodeTls: new NodeTls({
        dir: join(dir, 'tls'),
        local: () => ({ dns: ['localhost'], ips: ['127.0.0.1', '172.18.0.2'] }),
      }),
    });
  } finally {
    if (before === undefined) delete process.env.VIBEM_RUN_MASTER_URL;
    else process.env.VIBEM_RUN_MASTER_URL = before;
  }
  const port = await listenOnTestPort((p) => app.listen({ port: p, host: '127.0.0.1' }));
  url = `http://127.0.0.1:${port}`;
});
afterAll(async () => {
  await app.close();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('vibem node provision from a loopback CLI (VM-201)', () => {
  it('prints http://<LAN IP>:<published port>/bootstrap/… and says where the address comes from', async () => {
    const io = fakeIO({ env: { VIBEM_API: url, VIBEM_TOKEN: owner } });
    const code = await main(['node', 'provision', '--name', 'nas'], io);
    expect(code, io.stderr.join('\n')).toBe(0);
    const text = io.stdout.join('\n');
    expect(text).toMatch(/curl -fsSL http:\/\/10\.0\.1\.140:3200\/bootstrap\/vbm_prov_[0-9a-f]+ \| sudo sh/);
    expect(text).not.toContain('127.0.0.1');
    expect(text).toContain(
      'note: you reached the master over loopback; this line uses VIBEM_RUN_MASTER_URL (10.0.1.140)',
    );
  });
});
