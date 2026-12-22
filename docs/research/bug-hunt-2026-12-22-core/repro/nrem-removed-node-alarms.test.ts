// VM-2222: a node the owner removed (default: its machine keeps the node process) cannot connect any more, because the
// running master refuses its revoked token. Its watchdog takes that for a dead master and, after 3 minutes, sends the
// owner an urgent "VibeMachine master unreachable" on every channel; again after each restart of that machine.
// Expected (watchdog.ts onState: "a master that answered but refused …: the master is not down"; SPEC §17.37: the alert
// is for the master process, the network or the database): no alarm while the master runs and answers.
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { FakeGitProvider } from '../../../../packages/master/src/git/index.js';
import { createLogger } from '../../../../packages/master/src/logger.js';
import { Redactor } from '../../../../packages/master/src/redact.js';
import { memoryDb } from '../../../../packages/master/test/db.js';
import { putConfig } from '../../../../packages/master/test/notify-rows.js';
import { freeTestPort } from '../../../../packages/master/test/ports.js';
import { nodeMain, type NodeAgent } from '../../../../packages/node/src/index.js';
import type { WatchdogHttp } from '../../../../packages/node/src/watchdog.js';

const cleanups: (() => Promise<unknown> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function waitFor(what: string, cond: () => boolean | Promise<boolean>, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** A real master and a real `vibem-node run` joined to it; ntfy is a recorder, the watchdog's clock can jump. */
async function world() {
  const db = memoryDb();
  const tokens = new TokenService({ repos: db.repos });
  const owner = tokens.create({ scope: 'owner' }).secret;
  putConfig(db.repos, {
    notifications: {
      routes: { node_offline: ['ntfy'], health: ['ntfy'] },
      ntfy: { server: 'https://ntfy.example.com', topic: 'vibem-alerts' },
    },
  });
  const app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: createLogger({ level: 'silent', redactor: new Redactor() }),
    db,
    tokens,
    git: new FakeGitProvider(),
  });
  const port = await freeTestPort(3111);
  await app.listen({ port, host: '127.0.0.1' });
  let open = true;
  const close = async () => {
    if (open) await app.close();
    open = false;
  };
  cleanups.push(() => db.close(), close);
  const url = `http://127.0.0.1:${port}`;
  const dir = await mkdtemp(join(tmpdir(), 'nrem-watchdog-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const auth = { authorization: `Bearer ${owner}` };
  const joinToken = (
    (await fetch(`${url}/api/v1/nodes/tokens`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: '{}',
    }).then((r) => r.json())) as { secret: string }
  ).secret;
  const env = {
    VIBEM_NODE_CONFIG: `${dir}/node.json`,
    VIBEM_JOIN_TOKEN: joinToken,
    VIBEM_NODE_DATA: `${dir}/data`,
    VIBEM_NODE_SPOOL_DIR: `${dir}/spool`,
    VIBEM_NODE_REAP_ORPHANS: '0',
  };
  const log: string[] = [];
  const io = { env, out: () => {}, err: (l: string) => void log.push(l) };
  expect(await nodeMain(['join', '--master', url, '--name', 'old-pi'], io)).toBe(0);
  const pushed: string[] = [];
  const http: WatchdogHttp = (_u, init) => {
    pushed.push(String((JSON.parse(init.body) as { title: string }).title));
    return Promise.resolve({ status: 200, body: '' });
  };
  let skew = 0;
  let agent: NodeAgent | undefined;
  let stop!: () => void;
  const stopSignal = new Promise<void>((r) => (stop = r));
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
  await waitFor('connected', () => agent?.state === 'connected');
  await waitFor('watchdog settings', async () =>
    readFile(`${dir}/data/watchdog/config.json`, 'utf8').then(
      (t) => t.includes('ntfy.example.com'),
      () => false,
    ),
  );
  return { url, auth, close, pushed, log, agent: () => agent!, later: (s: number) => (skew += s * 1000) };
}

it('control: the master is stopped, the node tells the owner', async () => {
  const w = await world();
  await w.close();
  await waitFor('disconnected', () => w.agent().state !== 'connected');
  w.later(181);
  await waitFor('the alert', () => w.pushed.length > 0);
  expect(w.pushed).toEqual(['VibeMachine master unreachable']);
});

it('the owner removed the node and the master runs on: no alarm about the master', async () => {
  const w = await world();
  const id = ((await fetch(`${w.url}/api/v1/nodes`, { headers: w.auth }).then((r) => r.json())) as {
    items: { id: string }[];
  }).items[0]!.id;
  expect((await fetch(`${w.url}/api/v1/nodes/${id}`, { method: 'DELETE', headers: w.auth })).status).toBe(200);
  // It tried to come back and was refused at least once.
  await waitFor('a refused reconnect', () => w.log.some((l) => /connect failed|refused|removed|401/.test(l.replace(/4409 node removed/, ''))));
  w.later(181);
  await new Promise((r) => setTimeout(r, 150)); // six checks of the watchdog (tickMs 25)
  expect((await fetch(`${w.url}/api/v1/health`)).status).toBe(200);
  expect(w.pushed).toEqual([]);
});
