// The node channel (`/nodes/ws`) ends with the token that opened it (VM-2407), like every other socket (`LiveLogins`).
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { pino } from 'pino';
import { PROTOCOL_VERSION } from '@vibem/shared';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { memoryDb } from './db.js';
import { listenOnTestPort } from './ports.js';

type App = Awaited<ReturnType<typeof buildApp>>;

describe('the node channel and its token (VM-2407)', () => {
  let mdb: MasterDatabase;
  let app: App;
  let port: number;
  let owner: string;
  let nodeId: string;
  let token: { id: string; secret: string };
  let ws: WebSocket;
  let closed: number | undefined;
  const got: { type?: string }[] = [];

  beforeEach(async () => {
    mdb = memoryDb(Date.now());
    const tokens = new TokenService({ repos: mdb.repos });
    owner = tokens.create({ scope: 'owner' }).secret;
    nodeId = mdb.repos.nodes.create({ name: 'pi', arch: 'arm64' } as never).id;
    const t = tokens.create({ scope: `node:${nodeId}` });
    token = { id: t.token.id, secret: t.secret };
    app = await buildApp({
      env: loadEnv({ VIBEM_ROLE: 'master' }),
      logger: pino({ level: 'silent' }),
      db: mdb,
      tokens,
    });
    port = await listenOnTestPort((p) => app.listen({ port: p, host: '127.0.0.1' }));
    closed = undefined;
    got.length = 0;
    ws = new WebSocket(`ws://127.0.0.1:${port}/api/v1/nodes/ws`, {
      headers: { authorization: `Bearer ${token.secret}` },
    });
    ws.on('message', (m: unknown) => got.push(JSON.parse(String(m)) as { type?: string }));
    const own = ws;
    // The previous test's socket may report its end only now.
    ws.on('close', (code: number) => {
      if (ws === own) closed = code;
    });
    await new Promise<void>((resolve, reject) => {
      ws.on('open', () => resolve());
      ws.on('error', reject);
    });
    ws.send(JSON.stringify({ type: 'hello', proto: PROTOCOL_VERSION, vibem_version: '0.4.0', arch: 'arm64' }));
    await expect.poll(() => app.nodes!.connected(nodeId)).toBe(true);
  });
  afterEach(async () => {
    ws.terminate();
    await app.close();
    mdb.close();
  });

  const call = (method: string, url: string, bearer: string) =>
    app.inject({ method: method as never, url: `/api/v1${url}`, headers: { authorization: `Bearer ${bearer}` } });
  /** One heartbeat answered by the master, or the channel closed. */
  async function heartbeat(): Promise<string> {
    const before = got.length;
    ws.send(JSON.stringify({ type: 'heartbeat', heartbeat: { at: new Date().toISOString() } }));
    await expect
      .poll(() => closed !== undefined || got.slice(before).some((m) => m.type === 'heartbeat.ack'), { timeout: 5000 })
      .toBe(true);
    return closed !== undefined ? 'closed' : 'answered';
  }

  it('control: the channel answers while the token is valid, and removing the node closes it', async () => {
    expect(await heartbeat()).toBe('answered');
    expect((await call('DELETE', `/nodes/${nodeId}`, owner)).statusCode).toBe(200);
    await expect.poll(() => closed).toBeDefined();
  });

  it('closes with 4401 when the token is deleted', async () => {
    expect((await call('DELETE', `/tokens/${token.id}`, owner)).statusCode).toBe(200);
    // The credential is dead for every other call.
    expect((await call('GET', '/native-bundles', token.secret)).statusCode).toBe(401);
    // At once, not when the node has answered the close; what it still sends is not answered.
    expect(app.nodes!.connected(nodeId)).toBe(false);
    expect(await heartbeat()).toBe('closed');
    expect(closed).toBe(4401);
  });

  it('another token of the node, when deleted, leaves the channel open', async () => {
    const other = new TokenService({ repos: mdb.repos }).create({ scope: `node:${nodeId}` }).token.id;
    expect((await call('DELETE', `/tokens/${other}`, owner)).statusCode).toBe(200);
    expect(await heartbeat()).toBe('answered');
    expect(app.nodes!.connected(nodeId)).toBe(true);
  });

  it('an expired token ends it at the next message', async () => {
    mdb.sqlite.prepare('UPDATE api_tokens SET expires_at = ? WHERE id = ?').run('2020-01-01T00:00:00Z', token.id);
    expect(await heartbeat()).toBe('closed');
    expect([closed, app.nodes!.connected(nodeId)]).toEqual([4401, false]);
  });
});
