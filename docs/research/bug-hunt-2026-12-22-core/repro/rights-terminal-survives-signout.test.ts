// VM-2222: an attached terminal (a root/owner shell) outlives its credential. GET /terminals/:id/attach checks the
// owner once, at the WebSocket upgrade; signing out, revoking the API token or its expiry leaves the socket open:
// it goes on streaming the shell and its keystrokes still reach it. The events WebSocket rechecks (VM-2011) and is
// closed at sign-out (VM-2089); the terminal socket next to it does neither.
// Expected: the socket closes and types nothing any more (docs/SPEC.md §12 / docs/DECISIONS.md VM-2011: a revoked,
// expired or signed-out credential ends its open streams).
import { Duplex, PassThrough } from 'node:stream';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { VIBEM_LABELS, type Terminal } from '../../../../packages/shared/src/index.js';
import { pino } from '../../../../packages/master/node_modules/pino/pino.js';
import { WebSocket } from '../../../../packages/master/node_modules/ws/index.js';
import {
  DockerApiError,
  NodeAgent,
  TerminalManager,
  joinMaster,
  nodeHello,
} from '../../../../packages/node/src/index.js';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { FakeGitProvider } from '../../../../packages/master/src/git/index.js';
import { memoryDb } from '../../../../packages/master/test/db.js';
import { listenOnTestPort } from '../../../../packages/master/test/ports.js';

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

/** A fake shell of the managed container `vibem-env-demo-db`: `typed` collects what reaches it. */
function fakeEngine(projectId: string) {
  const typed: string[] = [];
  const engine = {
    json: async (_m: string, path: string) => {
      const name = decodeURIComponent(/\/containers\/([^/]+)\/json/.exec(path)![1]!);
      if (name !== 'vibem-env-demo-db') throw new DockerApiError(404, 'no such container');
      const labels = { [VIBEM_LABELS.managed]: 'true', [VIBEM_LABELS.project]: projectId };
      return { Id: `id-${name}`, Name: `/${name}`, State: { Running: true }, Config: { Labels: labels } };
    },
    execTty: async () => {
      const toShell = new PassThrough();
      const fromShell = new PassThrough();
      toShell.on('data', (c: Buffer) => typed.push(c.toString()));
      return {
        execId: 'exec-1',
        socket: Duplex.from({ readable: fromShell, writable: toShell } as unknown as Duplex),
      };
    },
    resizeExec: async () => undefined,
    exec: async () => '',
  };
  return { engine: engine as never, typed };
}

async function setup() {
  const db = memoryDb(Date.now());
  const tokens = new TokenService({ repos: db.repos });
  const owner = tokens.create({ scope: 'owner' }).secret;
  const app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db,
    tokens,
    git: new FakeGitProvider(),
  });
  const port = await listenOnTestPort((p) => app.listen({ port: p, host: '127.0.0.1' }));
  cleanups.push(async () => {
    await app.close();
    db.close();
  });
  const url = `http://127.0.0.1:${port}`;
  const project = db.repos.projects.create({ slug: 'demo', name: 'Demo' });
  const jt = app.nodes!.createJoinToken({ name: 'pi' });
  const joined = await joinMaster({ master: url, joinToken: jt.secret, name: 'pi', hello: nodeHello() });
  const fake = fakeEngine(project.id);
  const agent = new NodeAgent({
    master: url,
    token: joined.token,
    hello: () => nodeHello(),
    heartbeat: () => ({}),
    terminals: new TerminalManager({ engine: fake.engine, reapEveryMs: 0 }),
    initialBackoffMs: 20,
  });
  cleanups.push(() => agent.stop());
  agent.start();
  await until(() => agent.state === 'connected');
  const api = async <T>(method: string, path: string, body: unknown, headers: Record<string, string>) => {
    const res = await fetch(`${url}/api/v1${path}`, {
      method,
      headers: { ...headers, ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    return { status: res.status, body: (text ? JSON.parse(text) : null) as T };
  };
  const opened = await api<Terminal>(
    'POST',
    '/terminals',
    { kind: 'container', node: 'pi', container: 'vibem-env-demo-db' },
    { authorization: `Bearer ${owner}` },
  );
  expect(opened.status, JSON.stringify(opened.body)).toBeLessThan(300);
  const attach = async (headers: Record<string, string>) => {
    const ws = new WebSocket(`${url.replace('http', 'ws')}${opened.body.attach_path}`, { headers });
    const state = { closed: false };
    ws.on('close', () => (state.closed = true));
    ws.on('error', () => undefined);
    cleanups.push(() => ws.terminate());
    await until(() => ws.readyState === ws.OPEN || state.closed);
    const type = (d: string) => ws.readyState === ws.OPEN && ws.send(JSON.stringify({ t: 'i', d }));
    return { state, type };
  };
  /** Types into the attached terminal once its credential is gone: did it reach the shell or did the socket close? */
  const after = async (t: Awaited<ReturnType<typeof attach>>) => {
    t.type('rm -rf /srv/data\n');
    await until(() => t.state.closed || fake.typed.join('').includes('rm -rf'));
    return { closed: t.state.closed, reachedShell: fake.typed.join('').includes('rm -rf') };
  };
  return { db, tokens, owner, api, attach, after, fake };
}

describe('an attached terminal whose credential ends', () => {
  it('a revoked owner token cannot go on typing into the shell', async () => {
    const t = await setup();
    const laptop = t.tokens.create({ scope: 'owner', name: 'laptop' });
    const term = await t.attach({ authorization: `Bearer ${laptop.secret}` });
    term.type('echo control\n');
    await until(() => t.fake.typed.join('').includes('echo control'));

    const del = await t.api('DELETE', `/tokens/${laptop.token.id}`, undefined, { authorization: `Bearer ${t.owner}` });
    expect(del.status).toBeLessThan(300);
    // The token opens nothing any more …
    expect((await t.api('GET', '/terminals', undefined, { authorization: `Bearer ${laptop.secret}` })).status).toBe(401);
    // … but the shell it opened is still its.
    expect(await t.after(term)).toEqual({ closed: true, reachedShell: false });
  });

  it('a browser that signed out cannot go on typing into the shell', async () => {
    const t = await setup();
    const secret = 'session-secret-of-a-lost-laptop-0123456789'; // secret-scan: allow (fake)
    t.db.repos.sessions.create({
      hash: createHash('sha256').update(secret).digest('hex'),
      expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    } as never);
    const cookie = { cookie: `vibem_session=${secret}` };
    const term = await t.attach(cookie);
    term.type('echo control\n');
    await until(() => t.fake.typed.join('').includes('echo control'));

    const out = await t.api('POST', '/auth/logout', {}, cookie);
    expect(out.status).toBeLessThan(300);
    expect((await t.api('GET', '/terminals', undefined, cookie)).status).toBe(401);
    expect(await t.after(term)).toEqual({ closed: true, reachedShell: false });
  });
});
