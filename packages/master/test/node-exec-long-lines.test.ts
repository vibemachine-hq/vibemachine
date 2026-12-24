// Long output lines of a command on a node (SPEC §17.41): redacted whole, then split. Real master, node agent and `sh`.
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { joinMaster, NodeAgent, NodeExecutor, nodeHello } from '@vibem/node';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { createLogger } from '../src/logger.js';
import { Redactor } from '../src/redact.js';
import { SecretVault } from '../src/secrets/index.js';
import { memoryDb } from './db.js';
import { listenOnTestPort } from './ports.js';

const SECRET = 'q7Lm2Xv9Rt4Wz8Kp3NfakeVaultValue'; // secret-scan: allow (fake)

let db: MasterDatabase;
let app: FastifyInstance;
let agent: NodeAgent;
let owner: string;

const api = async (method: string, url: string, payload?: object) => {
  const res = await app.inject({
    method: method as never,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${owner}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as Record<string, any> }; // eslint-disable-line
};

beforeEach(async () => {
  db = memoryDb();
  const tokens = new TokenService({ repos: db.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: createLogger({ level: 'silent', redactor: new Redactor() }),
    db,
    tokens,
    vault: new SecretVault({ repos: db.repos, key: Buffer.alloc(32, 9) }),
  } as never);
  const port = await listenOnTestPort((p) => app.listen({ port: p, host: '127.0.0.1' }));
  const master = `http://127.0.0.1:${port}`;
  const stored = await api('POST', '/secrets', { name: 'SHOP_API_KEY', value: SECRET });
  expect(stored.status, JSON.stringify(stored.body)).toBeLessThan(300);
  const joinToken = app.nodes!.createJoinToken({ name: 'pi' }).secret;
  const { token } = await joinMaster({ master, joinToken, name: 'pi', hello: nodeHello() });
  const executor = new NodeExecutor({
    uid: () => 1000,
    self: { name: 'node', home: '/tmp' },
    host: { kind: 'none', why: 'test' },
  });
  agent = new NodeAgent({
    master,
    token,
    hello: () => nodeHello(),
    heartbeat: () => ({}),
    exec: (input, out, signal) => executor.run(input, out, signal),
  });
  agent.start();
  await expect.poll(() => agent.state, { timeout: 5000 }).toBe('connected');
});
afterEach(async () => {
  agent.stop();
  await app.close();
  db.close();
});

/** Prints `before` letters, the secret and `after` letters on one line, as a long JSON or a minified file would. */
async function output(before: number, after: number) {
  const command = `printf '%0${before}d' 0; printf %s '${SECRET.slice(0, 5)}''${SECRET.slice(5)}'; printf '%0${after}d' 0`;
  const res = await api('POST', '/nodes/pi/exec', { command, wait: true });
  expect(res.body.job?.status, JSON.stringify(res.body)).toBe('succeeded');
  const logs = await api('GET', `/jobs/${res.body.job_id}/logs?limit=500`);
  const lines = (logs.body.items as { line: string }[]).map((l) => l.line).filter((l) => l.startsWith('out| '));
  return { log: lines.map((l) => l.slice(5)).join(''), tail: String(res.body.job.result.stdout_tail) };
}
/** The longest part of the secret (from its start or its end) that can be read in `text`. */
const readable = (text: string) => {
  for (let n = SECRET.length; n > 0; n--) {
    if (text.includes(SECRET.slice(0, n)) || text.includes(SECRET.slice(-n))) return n;
  }
  return 0;
};

it.each([
  [1000, 5000],
  [4000 - 16, 100],
  [65_536 - 16, 100],
  [3000, 8192 - 20],
])('a long line is redacted whole (%i + %i characters)', async (before, after) => {
  const { log, tail } = await output(before, after);
  expect(readable(log), 'characters readable in the log').toBeLessThan(4);
  expect(readable(tail), 'characters readable in the tail').toBeLessThan(4);
  expect(log).toBe(`${'0'.repeat(before)}[REDACTED]${'0'.repeat(after)}`);
});
