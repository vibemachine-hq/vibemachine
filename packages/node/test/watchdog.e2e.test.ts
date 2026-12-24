// Master-down watchdog end to end (task VM-144 acceptance): a real `vibem-node run` joined to a real master gets the
// ntfy settings over the node channel; the master is stopped → after the threshold the node publishes to ntfy itself
// (no master, no LLM, no provider); the master comes back on the same port → the queued outage becomes the
// `master-down` health item, the node's queue is acknowledged and emptied, and a "reachable again" push goes out.
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../master/src/app.js';
import { TokenService } from '../../master/src/auth/tokens.js';
import type { MasterDatabase } from '../../master/src/db/index.js';
import { loadEnv } from '../../master/src/env.js';
import { FakeGitProvider } from '../../master/src/git/index.js';
import { createLogger } from '../../master/src/logger.js';
import { Redactor } from '../../master/src/redact.js';
import { memoryDb } from '../../master/test/db.js';
import { freeTestPort } from '../../master/test/ports.js';
import { putConfig } from '../../master/test/notify-rows.js';
import { nodeMain, type NodeAgent } from '../src/index.js';
import { masterRefusesToken } from '../src/join.js';
import type { WatchdogHttp } from '../src/watchdog.js';

type App = Awaited<ReturnType<typeof buildApp>>;
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function startMaster(db: MasterDatabase, tokens: TokenService, port: number): Promise<App> {
  const app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: createLogger({ level: 'silent', redactor: new Redactor() }),
    db,
    tokens,
    git: new FakeGitProvider(),
  });
  // The restart must come back on the same port; another vitest worker may hold it for a moment.
  const until = Date.now() + 15_000;
  for (;;) {
    try {
      await app.listen({ port, host: '127.0.0.1' });
      return app;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EADDRINUSE' || Date.now() > until) throw err;
      await new Promise((r) => setTimeout(r, 250));
    }
  }
}

async function waitFor(cond: () => boolean | Promise<boolean>, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** A real `vibem-node run` joined to the master at `url`; ntfy is a recorder, the watchdog's clock can jump ahead. */
async function joinNode(url: string, owner: string, name: string) {
  const dir = await mkdtemp(join(tmpdir(), 'vibem-node-watchdog-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const joinToken = await fetch(`${url}/api/v1/nodes/tokens`, {
    method: 'POST',
    headers: { authorization: `Bearer ${owner}`, 'content-type': 'application/json' },
    body: '{}',
  }).then(async (r) => ((await r.json()) as { secret: string }).secret);
  const env = {
    VIBEM_NODE_CONFIG: `${dir}/node.json`,
    VIBEM_JOIN_TOKEN: joinToken,
    VIBEM_NODE_DATA: `${dir}/data`,
    VIBEM_NODE_SPOOL_DIR: `${dir}/spool`,
    VIBEM_NODE_REAP_ORPHANS: '0',
  };
  const log: string[] = [];
  const io = { env, out: () => {}, err: (l: string) => log.push(l) };
  expect(await nodeMain(['join', '--master', url, '--name', name], io)).toBe(0);

  // ntfy is a recorder; the watchdog's clock can jump ahead so the 3 min threshold passes at once.
  const published: { url: string; body: Record<string, unknown> }[] = [];
  const http: WatchdogHttp = async (u, init) => {
    published.push({ url: u, body: JSON.parse(init.body) as Record<string, unknown> });
    return { status: 200, body: '' };
  };
  let skew = 0;
  let stop!: () => void;
  const stopSignal = new Promise<void>((r) => (stop = r));
  let agent: NodeAgent | undefined;
  const running = nodeMain(['run'], {
    ...io,
    stopSignal,
    onAgent: (a) => (agent = a),
    watchdog: { http, tickMs: 25, now: () => Date.now() + skew },
  });
  cleanups.push(async () => {
    stop();
    await running;
  });
  return { published, log, dir, agent: () => agent, later: (ms: number) => (skew += ms) };
}

describe('master-down watchdog (task VM-144)', () => {
  it('pushes directly while the master is stopped; the outage becomes a health item when it is back', async () => {
    const db = memoryDb();
    const tokens = new TokenService({ repos: db.repos });
    const owner = tokens.create({ scope: 'owner' }).secret;
    // The ntfy channel's own settings live on its integration (VM-1693); it is on where the notification table names
    // it (VM-1734).
    putConfig(db.repos, {
      notifications: {
        routes: { node_offline: ['ntfy'], health: ['ntfy'] },
        ntfy: { server: 'https://ntfy.example.com', topic: 'vibem-alerts' },
        ui_url: 'http://10.0.1.5:3100',
      },
    });
    const port = await freeTestPort(3111);
    const url = `http://127.0.0.1:${port}`;
    let app: App | undefined = await startMaster(db, tokens, port);
    cleanups.push(async () => {
      await app?.close();
      db.close();
    });

    const { published, dir, agent, later } = await joinNode(url, owner, 'pi-watch');
    const wdDir = `${dir}/data/watchdog`;
    const readJson = async (f: string): Promise<unknown> => JSON.parse(await readFile(join(wdDir, f), 'utf8'));
    await waitFor(() => agent()?.state === 'connected');
    // Loopback is a secure channel: the node got the ntfy settings and keeps them on disk.
    await waitFor(async () => !!(await readJson('config.json').catch(() => null)));
    expect(await readJson('config.json')).toMatchObject({
      enabled: true,
      after_s: 180,
      channels: { ntfy: { server: 'https://ntfy.example.com', topic: 'vibem-alerts', token: null } },
      withheld: null,
    });

    // The master stops: nothing is pushed before the threshold, then the node publishes to ntfy itself.
    await app.close();
    app = undefined;
    await waitFor(() => agent()?.state !== 'connected');
    await new Promise((r) => setTimeout(r, 200));
    expect(published).toEqual([]);
    later(181_000);
    await waitFor(() => published.length > 0);
    expect(published[0]).toMatchObject({
      url: 'https://ntfy.example.com',
      body: {
        topic: 'vibem-alerts',
        title: 'VibeMachine master unreachable',
        priority: 5,
        click: 'http://10.0.1.5:3100',
      },
    });
    expect(String(published[0]!.body.message)).toContain(`Node pi-watch cannot reach the master (${url})`);
    // The alert's outcome is recorded with the queued outage (and the local alert log) once all channels answered.
    await waitFor(async () =>
      JSON.stringify(await readJson('queue.json').catch(() => null)).includes('"pushed":["ntfy"]'),
    );
    expect(await readFile(join(wdDir, 'alerts.log'), 'utf8')).toContain('VibeMachine master unreachable');
    expect(await readJson('queue.json')).toEqual([
      expect.objectContaining({ kind: 'master_unreachable', ended_at: null, pushed: ['ntfy'] }),
    ]);
    // No health item could exist yet: the master was down.
    expect(db.repos.inbox.list({ type: 'health' })).toEqual([]);

    // The master is back on the same port: the queued outage becomes the health item, the queue is acknowledged.
    app = await startMaster(db, tokens, port);
    await waitFor(() => db.repos.inbox.list({ type: 'health' }).length > 0, 40_000);
    const [item] = db.repos.inbox.list({ type: 'health' });
    expect(item).toMatchObject({
      dedup_key: 'master-down',
      status: 'open',
      urgency: 'low', // ntfy already announced it
      created_by: 'system',
    });
    expect(item!.title).toMatch(/^The master was unreachable for \d+ min$/);
    expect(item!.context).toContain('- Node pi-watch: no master from');
    expect(item!.context).toContain('alerted via ntfy');
    await waitFor(async () => JSON.stringify(await readJson('queue.json').catch(() => null)) === '[]');
    expect(published.map((p) => p.body.title)).toEqual([
      'VibeMachine master unreachable',
      'VibeMachine master reachable again',
    ]);
    // The scripted path needs no session: no run was started for any of it.
    expect(db.repos.runs.list({})).toEqual([]);
  }, 90_000);

  it('stays silent when the master runs and removed the node; its push settings are deleted (VM-2457)', async () => {
    const db = memoryDb();
    const tokens = new TokenService({ repos: db.repos });
    const owner = tokens.create({ scope: 'owner' }).secret;
    putConfig(db.repos, {
      notifications: {
        routes: { node_offline: ['ntfy'], health: ['ntfy'] },
        ntfy: { server: 'https://ntfy.example.com', topic: 'vibem-alerts' },
      },
    });
    const port = await freeTestPort(3111);
    const url = `http://127.0.0.1:${port}`;
    const app = await startMaster(db, tokens, port);
    cleanups.push(async () => {
      await app.close();
      db.close();
    });
    const { published, log, dir, agent, later } = await joinNode(url, owner, 'old-pi');
    const settings = () => readFile(join(dir, 'data/watchdog/config.json'), 'utf8').catch(() => null);
    await waitFor(async () => !!(await settings()));

    const { token } = JSON.parse(await readFile(join(dir, 'node.json'), 'utf8')) as { token: string };
    expect(await masterRefusesToken({ master: url, token })).toBe(false);
    const node = db.repos.nodes.list().find((n) => n.name === 'old-pi')!;
    const removed = await fetch(`${url}/api/v1/nodes/${node.id}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${owner}` },
    });
    expect(removed.status).toBe(200);
    await waitFor(() => agent()?.state !== 'connected');
    later(181_000);
    await waitFor(() => log.some((l) => l.includes("refuses this node's token")));
    await waitFor(async () => (await settings()) === null);
    expect(published).toEqual([]);
    expect(await readFile(join(dir, 'data/watchdog/alerts.log'), 'utf8').catch(() => '')).toBe('');
  }, 60_000);
});
