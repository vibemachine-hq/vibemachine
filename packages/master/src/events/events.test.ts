import type { EventEnvelope } from '@vibem/shared';
import websocket from '@fastify/websocket';
import Fastify, { type FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { listenOnTestPort } from '../../test/ports.js';
import { fakeClock, memoryDb } from '../../test/db.js';
import { buildApp } from '../app.js';
import { SESSION_COOKIE } from '../auth/routes.js';
import { hashSecret } from '../auth/service.js';
import { TokenService } from '../auth/tokens.js';
import type { MasterDatabase } from '../db/index.js';
import { loadEnv } from '../env.js';
import { EventBus, matches } from './bus.js';
import { registerEventsWs, WS_CLOSE } from './ws.js';

let mdb: MasterDatabase;
let bus: EventBus;

beforeEach(() => {
  mdb = memoryDb();
  bus = new EventBus({ repos: mdb.repos, now: fakeClock() });
});
afterEach(() => mdb.close());

describe('EventBus', () => {
  it('persists durable events with increasing seq and delivers them to subscribers', () => {
    const got: EventEnvelope[] = [];
    const off = bus.subscribe((e) => got.push(e));
    const a = bus.publish({ type: 'task.created', actor: 'owner', data: { key: 'A-1' } });
    const b = bus.publish({ type: 'task.updated', actor: 'owner', project_id: 'P1', data: { key: 'A-1' } });
    expect(b.seq).toBe(a.seq + 1);
    expect(got.map((e) => e.type)).toEqual(['task.created', 'task.updated']);
    expect(b).toMatchObject({ type: 'task.updated', project_id: 'P1', data: { key: 'A-1' } });
    expect(a).not.toHaveProperty('project_id');
    expect(mdb.repos.events.list()).toHaveLength(2);
    off();
    bus.publish({ type: 'task.deleted', actor: 'owner' });
    expect(got).toHaveLength(2);
  });

  it('keeps ephemeral events out of the log and gives them the last durable seq', () => {
    const d = bus.publish({ type: 'run.started', actor: 'system' });
    const e = bus.publish({ type: 'run.event', actor: 'node:n', data: { chunk: 'hi' } });
    expect(e.seq).toBe(d.seq);
    expect(mdb.repos.events.list()).toHaveLength(1);
    expect(bus.replay(0).map((x) => x.type)).toEqual(['run.started']);
  });

  it('sends free-form activity types as `activity` with the whole row', () => {
    const e = bus.publish({ type: 'milestone.done', actor: 'system', summary: 'M1 done', project_id: 'P1' });
    expect(e.type).toBe('activity');
    expect(e.data).toMatchObject({ type: 'milestone.done', summary: 'M1 done', actor: 'system' });
  });

  it('resumes lastSeq from the database and replays in pages with filters', () => {
    for (let i = 0; i < 1203; i++) {
      bus.publish({ type: i % 2 ? 'task.updated' : 'inbox.created', actor: 'owner', project_id: i % 3 ? 'P1' : 'P2' });
    }
    const fresh = new EventBus({ repos: mdb.repos });
    expect(fresh.lastSeq()).toBe(1203);
    const all = fresh.replay(0);
    expect(all).toHaveLength(1203);
    expect(all.every((e, i) => e.seq === i + 1)).toBe(true);
    const tasksP1 = fresh.replay(600, { topics: ['task'], projects: ['P1'] });
    expect(tasksP1.every((e) => e.type === 'task.updated' && e.project_id === 'P1' && e.seq > 600)).toBe(true);
    expect(tasksP1.length).toBeGreaterThan(100);
    expect(fresh.replay(0, {}, 10)).toHaveLength(10);
  });

  it('a throwing subscriber does not break others', () => {
    const got: string[] = [];
    bus.subscribe(() => {
      throw new Error('boom');
    });
    bus.subscribe((e) => got.push(e.type));
    bus.publish({ type: 'inbox.created', actor: 'owner' });
    expect(got).toEqual(['inbox.created']);
  });

  it('matches topics by type or prefix and projects strictly', () => {
    const e = { seq: 1, ts: '', type: 'task.updated', project_id: 'P1', data: {} } as EventEnvelope;
    expect(matches(e, {})).toBe(true);
    expect(matches(e, { topics: ['task'] })).toBe(true);
    expect(matches(e, { topics: ['task.updated'] })).toBe(true);
    expect(matches(e, { topics: ['ta'] })).toBe(false);
    expect(matches(e, { topics: ['inbox'] })).toBe(false);
    expect(matches(e, { projects: ['P2'] })).toBe(false);
    expect(matches({ ...e, project_id: undefined } as unknown as EventEnvelope, { projects: ['P1'] })).toBe(false);
  });
});

describe('WebSocket /events', () => {
  let app: FastifyInstance;
  let tokens: TokenService;
  let now: number;
  let base: string;
  const open: WebSocket[] = [];

  beforeEach(async () => {
    now = Date.parse('2026-11-24T10:01:00Z');
    tokens = new TokenService({ repos: mdb.repos, now: () => now });
    const env = loadEnv({ VIBEM_ROLE: 'master' });
    app = await buildApp({ env, logger: pino({ level: 'silent' }), db: mdb, events: bus, tokens, now: () => now });
    // Another worker may take the probed port before the bind: retry with the next one (VM-648).
    const port = await listenOnTestPort((p) => app.listen({ port: p, host: '127.0.0.1' }));
    base = `ws://127.0.0.1:${port}/api/v1/events`;
  });
  afterEach(async () => {
    // A socket still connecting (a test that timed out in connect()) errors on terminate(): swallow it (VM-648).
    for (const ws of open.splice(0)) ws.on('error', () => undefined).terminate();
    await app.close();
  });

  /** Opens a socket and collects its messages. */
  async function connect(query: string, secret: string, via: 'token' | 'session' = 'token') {
    const messages: EventEnvelope[] = [];
    const waiters: Array<() => void> = [];
    const ws = new WebSocket(base + query, {
      headers: via === 'session' ? { cookie: `${SESSION_COOKIE}=${secret}` } : { authorization: `Bearer ${secret}` },
    });
    open.push(ws);
    ws.on('message', (raw) => {
      messages.push(JSON.parse(String(raw)) as EventEnvelope);
      for (const w of waiters.splice(0)) w();
    });
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    const until = async (n: number) => {
      const deadline = Date.now() + 2000;
      while (messages.length < n) {
        if (Date.now() > deadline) throw new Error(`timed out: ${messages.length}/${n} messages`);
        await new Promise<void>((r) => {
          waiters.push(r);
          setTimeout(r, 50);
        });
      }
      return messages;
    };
    return { ws, messages, until };
  }

  const project = (slug: string) => mdb.repos.projects.create({ slug, name: slug });
  const owner = () => tokens.create({ scope: 'owner' }).secret;

  it.each(['revoked token', 'ended run', 'expired token', 'signed-out session', 'expired session'])(
    'stops live delivery after a %s (VM-2011)',
    async (reason) => {
      const p = project('alpha');
      const run = mdb.repos.runs.create({
        project_id: p.id,
        mode: 'dev',
        provider: 'claude',
        model: 'm',
        effort: 'low',
        status: 'running',
      });
      const expires_at = new Date(now + 60000).toISOString();
      const session = reason.endsWith('session');
      const credential = tokens.create({ scope: reason === 'ended run' ? `run:${run.id}` : 'owner', expires_at });
      const login = session
        ? mdb.repos.sessions.create({ hash: hashSecret(credential.secret), expires_at })
        : undefined;
      const c = await connect('?topics=task', credential.secret, session ? 'session' : 'token');
      const publish = () => bus.publish({ type: 'task.created', project_id: p.id, actor: 'owner' });
      publish();
      await c.until(1);
      const closed = new Promise<number>((resolve) => c.ws.once('close', resolve));
      if (reason === 'ended run') mdb.repos.runs.update(run.id, { status: 'succeeded' });
      else if (reason.startsWith('expired')) now += 60000;
      else {
        const res = await app.inject({
          method: 'DELETE',
          url: login ? `/api/v1/auth/sessions/${login.id}` : `/api/v1/tokens/${credential.token.id}`,
          headers: { authorization: `Bearer ${owner()}` },
        });
        expect(res.statusCode).toBe(200);
      }
      publish();
      expect(await closed).toBe(WS_CLOSE.unauthorized);
      expect(c.messages.map((m) => m.type)).toEqual(['task.created']);
    },
  );

  it.each(['one session revoked', 'the other sessions revoked'])(
    'closes a signed-out session at once, without waiting for an event (VM-2089): %s',
    async (how) => {
      const expires_at = new Date(now + 60000).toISOString();
      const credential = tokens.create({ scope: 'owner', expires_at });
      const login = mdb.repos.sessions.create({ hash: hashSecret(credential.secret), expires_at });
      const c = await connect('?topics=task', credential.secret, 'session');
      const closed = new Promise<number>((resolve) => c.ws.once('close', resolve));
      const one = how === 'one session revoked';
      const res = await app.inject({
        method: one ? 'DELETE' : 'POST',
        url: one ? `/api/v1/auth/sessions/${login.id}` : '/api/v1/auth/sessions/sign-out-others',
        headers: { authorization: `Bearer ${owner()}` },
      });
      expect(res.statusCode).toBe(200);
      expect(await closed).toBe(WS_CLOSE.unauthorized);
    },
  );

  it('a client receives task.updated in order and resumes after reconnect', async () => {
    const p = project('alpha');
    const secret = owner();
    const c1 = await connect('?topics=task', secret);
    for (let i = 1; i <= 5; i++)
      bus.publish({ type: 'task.updated', actor: 'owner', project_id: p.id, data: { n: i } });
    bus.publish({ type: 'inbox.created', actor: 'owner', project_id: p.id }); // filtered out by topic
    const first = await c1.until(5);
    expect(first.map((e) => (e.data as { n: number }).n)).toEqual([1, 2, 3, 4, 5]);
    expect(first.every((e) => e.type === 'task.updated')).toBe(true);
    const lastSeq = first[4]!.seq;
    c1.ws.terminate();

    // Missed while disconnected.
    for (let i = 6; i <= 8; i++)
      bus.publish({ type: 'task.updated', actor: 'owner', project_id: p.id, data: { n: i } });

    const c2 = await connect(`?topics=task&since_seq=${lastSeq}`, secret);
    bus.publish({ type: 'task.updated', actor: 'owner', project_id: p.id, data: { n: 9 } });
    const resumed = await c2.until(4);
    expect(resumed.map((e) => (e.data as { n: number }).n)).toEqual([6, 7, 8, 9]);
    const seqs = resumed.map((e) => e.seq);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    expect(seqs[0]).toBeGreaterThan(lastSeq);
  });

  it('says it is alive at the start and with every ping, only when asked (VM-2728)', async () => {
    const pinged = Fastify();
    await pinged.register(websocket);
    pinged.addHook('onRequest', async (request) => {
      request.principal = { grant: { kind: 'owner' } } as never;
    });
    registerEventsWs(pinged, {
      bus,
      repos: mdb.repos,
      logins: { watch: () => () => true } as never,
      pingIntervalMs: 20,
    });
    const port = await listenOnTestPort((p) => pinged.listen({ port: p, host: '127.0.0.1' }));
    base = `ws://127.0.0.1:${port}/events`;
    try {
      const asked = await connect('?alive=1&topics=task', '');
      const plain = await connect('?topics=task', '');
      expect((await asked.until(3)).slice(0, 3)).toEqual([{ type: 'alive' }, { type: 'alive' }, { type: 'alive' }]);
      bus.publish({ type: 'task.created', actor: 'owner' });
      expect((await plain.until(1)).map((e) => e.type)).toEqual(['task.created']);
    } finally {
      for (const ws of open.splice(0)) ws.terminate();
      await pinged.close();
    }
  });

  it('confines run and project-controller tokens to their project', async () => {
    const a = project('alpha');
    const b = project('beta');
    const run = mdb.repos.runs.create({
      project_id: a.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
    });
    const runSecret = tokens.create({ scope: `run:${run.id}` }).secret;
    const c = await connect('', runSecret);
    bus.publish({ type: 'task.updated', actor: 'owner', project_id: b.id });
    bus.publish({ type: 'config.changed', actor: 'owner' }); // global
    bus.publish({ type: 'task.updated', actor: 'owner', project_id: a.id, data: { mine: true } });
    const got = await c.until(1);
    await new Promise((r) => setTimeout(r, 50));
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({ project_id: a.id, data: { mine: true } });

    const forbidden = await app.inject({
      method: 'GET',
      url: '/api/v1/events?project=beta',
      headers: { authorization: `Bearer ${tokens.create({ scope: 'controller:alpha' }).secret}` },
    });
    expect(forbidden.statusCode).toBe(403);
  });

  it('streams run transcripts and logs to a run token only for runs it may read (VM-1284, VM-1773)', async () => {
    const p = project('alpha');
    const task = (title: string) => mdb.repos.tasks.create({ project_id: p.id, title, created_by: 'owner' } as never);
    const [mine, theirs] = [task('mine'), task('theirs')];
    const run = (mode: 'dev' | 'test' | 'research', taskIds: string[]) =>
      mdb.repos.runs.create({
        project_id: p.id,
        mode,
        provider: 'claude',
        model: 'm',
        effort: 'low',
        status: 'running',
        task_ids: taskIds,
      } as never);
    const dev = run('dev', [mine.id]);
    const related = run('test', [mine.id]);
    const unrelated = run('dev', [theirs.id]);
    const research = run('research', []);
    const publishAll = () => {
      for (const r of [dev, related, unrelated]) {
        bus.publish({ type: 'run.event', actor: 'node:n', project_id: p.id, run_id: r.id, data: { run_id: r.id } });
        bus.publish({ type: 'run.log', actor: 'system', project_id: p.id, run_id: r.id, data: { run_id: r.id } });
      }
      bus.publish({ type: 'task.updated', actor: 'owner', project_id: p.id, data: { end: true } });
    };
    const runsSeen = async (secret: string) => {
      const c = await connect('?topics=run.event,run.log,task.updated', secret);
      publishAll();
      const got = await c.until(1);
      while (got.at(-1)?.type !== 'task.updated') await c.until(got.length + 1);
      c.ws.terminate();
      return got
        .filter((e) => e.type !== 'task.updated')
        .map((e) => `${e.type}:${(e.data as { run_id: string }).run_id}`);
    };
    const both = (...ids: string[]) => ids.flatMap((id) => [`run.event:${id}`, `run.log:${id}`]);
    const all = both(dev.id, related.id, unrelated.id);

    // Owner, controllers and every run of the project read the whole project (VM-1773: dev runs too).
    const devSecret = tokens.create({ scope: `run:${dev.id}` }).secret;
    expect(await runsSeen(devSecret)).toEqual(all);
    expect(await runsSeen(owner())).toEqual(all);
    expect(await runsSeen(tokens.create({ scope: 'controller:alpha' }).secret)).toEqual(all);
    expect(await runsSeen(tokens.create({ scope: `run:${research.id}` }).secret)).toEqual(all);
    // An explicit deny of runs.read leaves a run only its own transcript and log, as the direct reads do.
    mdb.repos.projects.update(p.id, {
      config_overrides: { permissions: { dev: { runs: { read: 'deny' } } } },
    } as never);
    expect(await runsSeen(devSecret)).toEqual(both(dev.id));
    // A run recorded as research has the dev role (VM-1890): the deny closes the others' streams to it too.
    expect(await runsSeen(tokens.create({ scope: `run:${research.id}` }).secret)).toEqual([]);
    // Other roles keep reading the project.
    expect(await runsSeen(tokens.create({ scope: `run:${related.id}` }).secret)).toEqual(all);
  });

  it('rejects anonymous, node and malformed subscriptions before the upgrade', async () => {
    const get = (url: string, secret?: string) =>
      app.inject({ method: 'GET', url, headers: secret ? { authorization: `Bearer ${secret}` } : {} });
    expect((await get('/api/v1/events')).statusCode).toBe(401);
    expect((await get('/api/v1/events', 'vbm_bogus')).json().error.message).toMatch(/invalid or expired/);
    const node = mdb.repos.nodes.create({ name: 'pi', arch: 'arm64' });
    expect((await get('/api/v1/events', tokens.create({ scope: `node:${node.id}` }).secret)).statusCode).toBe(403);
    const o = owner();
    const badTopic = await get('/api/v1/events?topics=task,bogus', o);
    expect(badTopic.statusCode).toBe(400);
    expect(badTopic.json().error.details).toEqual({ topics: ['bogus'] });
    expect((await get('/api/v1/events?since_seq=-1', o)).statusCode).toBe(400);
    expect((await get('/api/v1/events?project=ghost', o)).statusCode).toBe(404);
  });

  it('asks a client that is too far behind to resync', async () => {
    const secret = owner();
    // One prepared statement instead of 10 001 repository appends: the query builder cost ~0.4 ms per row (4 s here,
    // past the 15 s timeout under a parallel full suite, VM-627); the replay itself takes ~0.3 s.
    const insert = mdb.sqlite.prepare(
      `INSERT INTO events (id, ts, type, actor, data) VALUES (?, '2026-11-24T10:00:00.000Z', 'task.updated', 'owner', '{}')`,
    );
    mdb.transaction(() => {
      for (let i = 0; i <= 10_000; i++) insert.run(`bulk-${i}`);
    });
    const ws = new WebSocket(`${base}?since_seq=0`, {
      headers: { authorization: `Bearer ${secret}` },
    });
    open.push(ws);
    const code = await new Promise<number>((resolve) => ws.on('close', (c) => resolve(c)));
    expect(code).toBe(WS_CLOSE.resyncRequired);
  }, 15_000);

  it('asks a client to resync whose since_seq lies behind the activity log retention (VM-1505)', async () => {
    const secret = owner();
    const insert = mdb.sqlite.prepare(
      `INSERT INTO events (id, ts, type, actor, data) VALUES (?, '2026-11-24T10:00:00.000Z', 'task.updated', 'owner', '{}')`,
    );
    for (let i = 0; i < 4; i++) insert.run(`pruned-${i}`);
    const seqs = mdb.repos.events.list({ order: 'asc' }).map((e) => e.seq);
    // Retention deleted the first two: a client that saw only the first one missed the second.
    mdb.sqlite.prepare('DELETE FROM events WHERE seq <= ?').run(seqs[1]);
    const ws = new WebSocket(`${base}?since_seq=${seqs[0]}`, {
      headers: { authorization: `Bearer ${secret}` },
    });
    open.push(ws);
    const code = await new Promise<number>((resolve) => ws.on('close', (c) => resolve(c)));
    expect(code).toBe(WS_CLOSE.resyncRequired);
  });

  it('unsubscribes when the socket closes', async () => {
    // The outbox dispatcher (task 151) holds one subscription of its own.
    const base = bus.subscriberCount;
    const c = await connect('', owner());
    expect(bus.subscriberCount).toBe(base + 1);
    c.ws.close();
    const deadline = Date.now() + 2000;
    while (bus.subscriberCount > base && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
    expect(bus.subscriberCount).toBe(base);
  });
});
