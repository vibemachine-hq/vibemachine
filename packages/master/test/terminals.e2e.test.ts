// Terminals end to end (task 480): a real master, a real node agent whose TerminalManager runs on a fake Docker
// engine (the exec socket is a duplex pair standing in for the shell), the owner's attach WebSocket.
import { Duplex, PassThrough } from 'node:stream';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { VIBEM_LABELS, type Terminal } from '@vibem/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { DockerApiError, NodeAgent, TerminalManager, joinMaster, nodeHello } from '../../node/src/index.js';
import { buildApp } from '../src/app.js';
import { hashSecret } from '../src/auth/service.js';
import { TokenService } from '../src/auth/tokens.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider } from '../src/git/index.js';
import { createLogger } from '../src/logger.js';
import { Redactor } from '../src/redact.js';
import { memoryDb } from './db.js';
import { freeTestPort } from './ports.js';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function until(cond: () => boolean, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function listen(server: Server): Promise<number> {
  for (let port = await freeTestPort(3101); ; port = await freeTestPort(port + 1)) {
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', () => {
          server.off('error', reject);
          resolve();
        });
      });
      return (server.address() as AddressInfo).port;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EADDRINUSE' || port >= 3119) throw err;
    }
  }
}

/** Fake shells: `shells[i].typed` collects input, `print` writes output. */
function fakeEngine(containers: Record<string, Record<string, string>>) {
  const shells: { typed: string[]; print: (s: string | Buffer) => boolean; exit: () => void }[] = [];
  const resizes: unknown[][] = [];
  const engine = {
    json: async (_m: string, path: string) => {
      const name = decodeURIComponent(/\/containers\/([^/]+)\/json/.exec(path)![1]!);
      const labels = containers[name];
      if (!labels) throw new DockerApiError(404, 'no such container');
      return { Id: `id-${name}`, Name: `/${name}`, State: { Running: true }, Config: { Labels: labels } };
    },
    execTty: async () => {
      const toShell = new PassThrough();
      const fromShell = new PassThrough();
      const typed: string[] = [];
      toShell.on('data', (c: Buffer) => typed.push(c.toString()));
      shells.push({ typed, print: (s) => fromShell.write(s), exit: () => fromShell.end() });
      return {
        execId: `exec-${shells.length}`,
        socket: Duplex.from({ readable: fromShell, writable: toShell } as unknown as Duplex),
      };
    },
    resizeExec: async (...args: unknown[]) => void resizes.push(args),
    exec: async () => '',
  };
  return { engine: engine as never, shells, resizes };
}

async function setup(opts: { sessions?: ConstructorParameters<typeof TerminalManager>[0]['runSessions'] } = {}) {
  const db = memoryDb(Date.now()); // logins expire by the real clock, at most 30 days after a row's created_at
  const tokens = new TokenService({ repos: db.repos });
  const owner = tokens.create({ scope: 'owner' }).secret;
  const app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: createLogger({ level: 'silent', redactor: new Redactor() }),
    db,
    tokens,
    git: new FakeGitProvider(),
  });
  const port = await listen(app.server);
  await app.ready();
  cleanups.push(async () => {
    await app.close();
    db.close();
  });
  const url = `http://127.0.0.1:${port}`;
  const project = db.repos.projects.create({ slug: 'demo', name: 'Demo' });
  const jt = app.nodes!.createJoinToken({ name: 'pi' });
  const joined = await joinMaster({ master: url, joinToken: jt.secret, name: 'pi', hello: nodeHello() });
  const run = db.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    node_id: joined.node.id,
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
  });
  // A container VibeMachine made has a kind of its own (VM-3088).
  const managed = {
    [VIBEM_LABELS.managed]: 'true',
    [VIBEM_LABELS.kind]: 'run',
    [VIBEM_LABELS.project]: project.id,
  };
  const fake = fakeEngine({
    [`vibem-run-${run.id.toLowerCase()}`]: { ...managed, [VIBEM_LABELS.run]: run.id.toLowerCase() },
    'vibem-env-demo-db': managed,
    'vibem-run-session': { ...managed, [VIBEM_LABELS.kind]: 'terminal' },
    postgres: {},
  });
  const terminals = new TerminalManager({
    engine: fake.engine,
    reapEveryMs: 0,
    ...(opts.sessions ? { runSessions: opts.sessions } : {}),
  });
  const agent = new NodeAgent({
    master: url,
    token: joined.token,
    hello: () => nodeHello(),
    heartbeat: () => ({}),
    terminals,
    initialBackoffMs: 20,
  });
  cleanups.push(() => agent.stop());
  agent.start();
  await until(() => agent.state === 'connected');
  const api = async <T>(method: string, path: string, body?: unknown, token = owner) => {
    const res = await fetch(`${url}/api/v1${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: (await res.json()) as T };
  };
  /** Attaches like the UI; `out` collects the output text, `closed` the close code. */
  const attach = async (t: Pick<Terminal, 'attach_path'>, token = owner, headers?: Record<string, string>) => {
    const ws = new WebSocket(`${url.replace('http', 'ws')}${t.attach_path}`, {
      headers: headers ?? { authorization: `Bearer ${token}` },
    });
    const state = { out: '', bytes: 0, closed: null as number | null, error: null as string | null };
    ws.on('message', (data: Buffer, binary) => {
      if (!binary) return;
      state.bytes += data.length;
      state.out += data.toString();
    });
    ws.on('close', (code) => (state.closed = code));
    ws.on('unexpected-response', (_req, res) => {
      state.error = String(res.statusCode);
      state.closed = -1;
    });
    ws.on('error', () => undefined);
    await until(() => ws.readyState === ws.OPEN || state.closed !== null);
    cleanups.push(() => ws.terminate());
    const send = (frame: object) => ws.send(JSON.stringify(frame));
    return { ws, state, send };
  };
  return { app, db, tokens, owner, url, run, project, nodeId: joined.node.id, fake, terminals, api, attach };
}

describe('terminals (task 480)', () => {
  it("a taken-over run's terminal opens in a session shell (the agent's container is gone) and closes when the run is released (task 490)", async () => {
    let closes = 0;
    const started: string[] = [];
    const t = await setup({
      sessions: {
        has: () => true,
        shell: async (runId) => {
          started.push(runId);
          let done: Promise<{ pushed: never[]; errors: never[] }> | null = null;
          return {
            container: 'vibem-run-session',
            user: '1000:1000',
            dir: '/s/ws',
            close: () =>
              (done ??= (async () => {
                closes++;
                return { pushed: [], errors: [] };
              })()),
          };
        },
      },
    });
    // The takeover stopped the agent: the run is idle, taken over, and its container is gone.
    t.db.repos.runs.update(t.run.id, { status: 'idle', takeover: true } as never);
    const opened = await t.api<Terminal>('POST', '/terminals', { kind: 'run', run: t.run.id });
    expect(opened.status, JSON.stringify(opened.body)).toBe(200);
    expect(opened.body).toMatchObject({ run_id: t.run.id, container: 'vibem-run-session', writable: true });
    expect(started).toEqual([t.run.id]);
    const a = await t.attach(opened.body);
    a.send({ t: 'i', d: 'git status\r' });
    await until(() => t.fake.shells[0]!.typed.length === 1);
    // Release ends the run: its terminals close with it.
    expect((await t.api('POST', `/runs/${t.run.id}/release`)).status).toBe(200);
    await until(() => a.state.closed !== null);
    expect(a.state.closed).toBe(1000);
    expect(closes).toBe(1);
    expect((await t.api('GET', `/terminals/${opened.body.id}`)).status).toBe(404);
  });

  it("a run's terminal: scrollback on attach, read-only until takeover, resize, re-attach after a drop, close", async () => {
    const t = await setup();
    const opened = await t.api<Terminal>('POST', '/terminals', { kind: 'run', run: t.run.id, cols: 100, rows: 30 });
    expect(opened.status, JSON.stringify(opened.body)).toBe(200);
    const term = opened.body;
    expect(term).toMatchObject({
      kind: 'run',
      run_id: t.run.id,
      project_id: t.project.id,
      node_name: 'pi',
      container: `vibem-run-${t.run.id.toLowerCase()}`,
      cols: 100,
      rows: 30,
      writable: false,
      attach_path: `/api/v1/terminals/${term.id}/attach`,
    });
    const shell = t.fake.shells[0]!;
    shell.print('agent@run:~$ ');

    const a = await t.attach(term);
    await until(() => a.state.out === 'agent@run:~$ ');
    // Not taken over: keystrokes are dropped, resizes go through.
    a.send({ t: 'i', d: 'rm -rf .\r' });
    a.send({ t: 'r', cols: 120, rows: 40 });
    await until(() => t.fake.resizes.length === 1);
    expect(t.fake.resizes[0]).toEqual(['exec-1', 120, 40]);
    expect(shell.typed).toEqual([]);
    // Takeover (§6.6): the same attachment becomes writable at once.
    t.db.repos.runs.update(t.run.id, { takeover: true } as never);
    expect((await t.api<Terminal>('GET', `/terminals/${term.id}`)).body.writable).toBe(true);
    a.send({ t: 'i', d: 'ls\r' });
    await until(() => shell.typed.length === 1);
    expect(shell.typed).toEqual(['ls\r']);
    shell.print('a.txt\r\n');
    await until(() => a.state.out.endsWith('a.txt\r\n'));
    // The shell's history (task 497): read on the node (the fake engine has none).
    expect((await t.api<{ lines: string[] }>('GET', `/terminals/${term.id}/history`)).body).toEqual({ lines: [] });
    // Malformed frames are ignored.
    a.ws.send('not json');
    a.ws.send(JSON.stringify({ t: 'x' }));

    // The connection drops; a new attach gets the whole screen back.
    a.ws.terminate();
    await new Promise((r) => setTimeout(r, 50));
    const b = await t.attach(term);
    await until(() => b.state.out === 'agent@run:~$ a.txt\r\n');
    const listed = await t.api<{ items: Terminal[] }>('GET', `/terminals?filter[run_id]=${t.run.id}`);
    expect(listed.body.items.map((x) => [x.id, x.clients])).toEqual([[term.id, 1]]);

    // Close: the attached client sees the end; the audit trail has both events.
    expect((await t.api('DELETE', `/terminals/${term.id}`)).status).toBe(200);
    await until(() => b.state.closed !== null);
    expect(b.state.closed).toBe(1000);
    expect((await t.api('GET', `/terminals/${term.id}`)).status).toBe(404);
    const events = t.db.repos.events
      .list({ type: 'terminal.opened' })
      .concat(t.db.repos.events.list({ type: 'terminal.closed' }));
    expect(events.map((e) => [e.type, e.actor])).toEqual([
      ['terminal.opened', 'owner'],
      ['terminal.closed', 'owner'],
    ]);
  });

  it.each(['deleted token', 'logout', 'sign-out of the others'])(
    'an attached terminal ends with its login (VM-2229): %s',
    async (how) => {
      const t = await setup();
      const opened = await t.api<Terminal>('POST', '/terminals', {
        kind: 'container',
        node: 'pi',
        container: 'vibem-env-demo-db',
      });
      const bySession = how !== 'deleted token';
      const expires_at = new Date(Date.now() + 3_600_000).toISOString();
      const login = t.tokens.create({ scope: 'owner', expires_at });
      const cookie = { cookie: `vibem_session=${login.secret}` };
      if (bySession) t.db.repos.sessions.create({ hash: hashSecret(login.secret), expires_at });
      const lost = await t.attach(opened.body, login.secret, bySession ? cookie : undefined);
      const other = await t.attach(opened.body);
      const typed = () => t.fake.shells[0]!.typed.join('');
      lost.send({ t: 'i', d: 'before\r' });
      await until(() => typed().includes('before'));

      if (how === 'deleted token') {
        expect((await t.api('DELETE', `/tokens/${login.token.id}`)).status).toBe(200);
      } else if (how === 'logout') {
        expect((await fetch(`${t.url}/api/v1/auth/logout`, { method: 'POST', headers: cookie })).status).toBe(200);
      } else {
        expect((await t.api('POST', '/auth/sessions/sign-out-others')).status).toBe(200);
      }
      // A sign-out closes an idle socket at once; a deleted token at its next frame.
      if (!bySession) lost.send({ t: 'i', d: 'after\r' });
      await until(() => lost.state.closed !== null);
      expect(lost.state.closed).toBe(4401);
      // The shell and the other login's socket stay; nothing of the ended login arrives.
      t.fake.shells[0]!.print('still here');
      other.send({ t: 'i', d: 'mine\r' });
      await until(() => typed().includes('mine') && other.state.out.includes('still here'));
      expect(typed()).not.toContain('after');
      expect(lost.state.out).not.toContain('still here');
    },
  );

  it('container terminals: managed ones writable, unmanaged refused; owner only; unknown ids; shell exit ends the stream', async () => {
    const t = await setup();
    const res = await t.api<Terminal>('POST', '/terminals', {
      kind: 'container',
      container: 'vibem-env-demo-db',
      node: 'pi',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ kind: 'container', run_id: null, writable: true, container: 'vibem-env-demo-db' });
    expect((await t.api('POST', '/terminals', { kind: 'container', container: 'postgres', node: 'pi' })).status).toBe(
      403,
    );
    expect((await t.api('POST', '/terminals', { kind: 'container', container: 'gone', node: 'pi' })).status).toBe(404);
    expect((await t.api('POST', '/terminals', { kind: 'container', container: 'x', node: 'nope' })).status).toBe(404);
    expect((await t.api('POST', '/terminals', { kind: 'container', container: 'x' })).status).toBe(400);
    // Only the owner: a project controller's token is refused by the API and by the attach WebSocket.
    const runToken = t.tokens.create({ scope: `controller:${t.project.id}` }).secret;
    // Ended runs have no environment.
    t.db.repos.runs.update(t.run.id, { status: 'succeeded' } as never);
    expect((await t.api('POST', '/terminals', { kind: 'run', run: t.run.id })).status).toBe(409);

    expect((await t.api('GET', '/terminals', undefined, runToken)).status).toBe(403);
    const denied = await t.attach(res.body, runToken);
    expect(denied.state.error).toBe('403');
    const unknown = await t.attach({ attach_path: '/api/v1/terminals/01HXXXXXXXXXXXXXXXXXXXXXXX/attach' });
    await until(() => unknown.state.closed !== null);
    expect(unknown.state.closed).toBe(4404);

    // Typing works; a lot of output arrives completely (credit flows back to the node); exit ends the stream.
    const a = await t.attach(res.body);
    a.send({ t: 'i', d: 'psql\r' });
    const shell = t.fake.shells[0]!;
    await until(() => shell.typed.length === 1);
    const big = Buffer.alloc(1024 * 1024, 'x');
    shell.print(big);
    await until(() => a.state.bytes >= big.length, 15_000);
    shell.exit();
    await until(() => a.state.closed !== null);
    expect((await t.api<{ items: Terminal[] }>('GET', '/terminals')).body.items).toEqual([]);
  });
});
