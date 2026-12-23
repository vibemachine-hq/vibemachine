// VM-2222 (core bug hunt 2026-12-22): a WebSocket through a preview loses the first messages when the app speaks first
// (socket.io's open packet, a dev server's "connected"). TunnelClient.ws() hands the socket out as a promise result;
// messages that arrive with the answer, in the same read of the node channel, come before the caller could set
// `onMessage` and are dropped. Expected: every message of the app reaches the browser, in order (SPEC §17.10: WebSocket
// messages are relayed one by one). Real master, real node agent, real sockets.
import { createServer } from 'node:http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocket, WebSocketServer } from '../../../../packages/master/node_modules/ws/wrapper.mjs';
import { NodeAgent, joinMaster, nodeHello } from '../../../../packages/node/src/index.js';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { FakeGitProvider } from '../../../../packages/master/src/git/index.js';
import { createLogger } from '../../../../packages/master/src/logger.js';
import { TunnelClient } from '../../../../packages/master/src/nodes/tunnel.js';
import { Redactor } from '../../../../packages/master/src/redact.js';
import { memoryDb } from '../../../../packages/master/test/db.js';
import { listenOnTestPort } from '../../../../packages/master/test/ports.js';
import { until } from './node-harness.js';

describe('VM-2222 an app that speaks first over a previewed WebSocket', () => {
  it('the master side: a message that comes right behind the answer is handed over', async () => {
    const sent: { type: string; stream_id?: string }[] = [];
    const tunnel = new TunnelClient((m) => sent.push(m as never));
    const opening = tunnel.ws({ runId: 'r', port: 3000, method: 'GET', path: '/', headers: [] });
    const id = sent.find((m) => m.type === 'tunnel.open')!.stream_id!;
    const data = (text: string) =>
      tunnel.handle({ type: 'tunnel.data', stream_id: id, data: Buffer.from(text).toString('base64'), binary: false });
    // Both frames came in one read: ws emits the two messages without a pause.
    tunnel.handle({ type: 'tunnel.response', stream_id: id, status: 101, headers: [] });
    data('hello from the app');
    const got: string[] = [];
    const socket = await opening;
    socket.onMessage = (d) => got.push(d.toString());
    data('second');
    expect(got).toEqual(['hello from the app', 'second']);
  });

  describe('through a real master and node', () => {
    const cleanups: (() => unknown)[] = [];
    afterEach(async () => {
      for (const c of cleanups.splice(0).reverse()) await c();
    });
    let url: string;
    let owner: string;
    let runId: string;

    beforeEach(async () => {
      const server = createServer();
      const wss = new WebSocketServer({ server });
      wss.on('connection', (ws) => {
        for (const n of [1, 2, 3]) ws.send(`hello ${n}`);
        ws.on('message', (d) => ws.send(`echo ${String(d)}`));
      });
      const target = await listenOnTestPort(
        (p) => new Promise<void>((ok, no) => server.once('error', no).listen(p, '127.0.0.1', () => ok())),
      );
      cleanups.push(() => {
        for (const c of wss.clients) c.terminate();
        server.close();
      });
      const db = memoryDb();
      const tokens = new TokenService({ repos: db.repos });
      owner = tokens.create({ scope: 'owner' }).secret;
      const app = await buildApp({
        env: loadEnv({ VIBEM_ROLE: 'master' }),
        logger: createLogger({ level: 'silent', redactor: new Redactor() }),
        db,
        tokens,
        git: new FakeGitProvider(),
      });
      const port = await listenOnTestPort((p) => app.listen({ port: p, host: '127.0.0.1' }));
      cleanups.push(async () => {
        await app.close();
        db.close();
      });
      url = `http://127.0.0.1:${port}`;
      const invite = app.nodes!.createJoinToken({ name: 'pi' });
      const joined = await joinMaster({ master: url, joinToken: invite.secret, name: 'pi', hello: nodeHello() });
      const agent = new NodeAgent({
        master: url,
        token: joined.token,
        hello: () => nodeHello(),
        heartbeat: () => ({}),
        tunnel: () => Promise.resolve({ host: '127.0.0.1', port: target }),
        initialBackoffMs: 20,
      });
      cleanups.push(() => agent.stop());
      agent.start();
      await until(() => agent.state === 'connected');
      const project = db.repos.projects.create({ slug: 'demo', name: 'Demo' });
      db.repos.projects.update(project.id, { config_overrides: { preview: { ports: [3000] } } });
      runId = db.repos.runs.create({
        project_id: project.id,
        mode: 'dev',
        node_id: joined.node.id,
        provider: 'claude',
        model: 'm',
        effort: 'low',
        status: 'running',
      }).id;
    });

    it('the browser gets the messages the app sends on connect', async () => {
      const tries: string[] = [];
      for (let n = 0; n < 10; n++) {
        const got: string[] = [];
        const ws = new WebSocket(`${url.replace('http', 'ws')}/api/v1/preview/${runId}/3000/`, {
          headers: { authorization: `Bearer ${owner}` },
        });
        ws.on('message', (d) => got.push(String(d)));
        await new Promise((ok, no) => ws.once('open', ok).once('error', no));
        ws.send('x');
        await until(() => got.includes('echo x'), 5000, 'the echo');
        ws.close();
        tries.push(got.join(', '));
      }
      expect(tries).toEqual(Array.from({ length: 10 }, () => 'hello 1, hello 2, hello 3, echo x'));
    });
  });
});
