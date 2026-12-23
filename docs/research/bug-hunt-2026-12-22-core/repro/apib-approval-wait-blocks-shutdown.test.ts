// VM-2222: a caller that waits for the owner's approval (GET /confirmations/:id?wait=, what the CLI does for 120 s in
// every controller session) holds the master's shutdown: app.close() waits for that answer, the 30 s of
// VIBEM_SHUTDOWN_TIMEOUT_MS run out first and the process exits with 1 before the onClose hooks (jobs, outbox,
// schedulers) and db.close() ran. Expected: closing answers the waiting call at once with the state it has.
import { afterEach, beforeEach, expect, it } from 'vitest';
import { pino } from '../../../../packages/master/node_modules/pino/pino.js';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { memoryDb } from '../../../../packages/master/test/db.js';
import { listenOnTestPort } from '../../../../packages/master/test/ports.js';

let mdb: MasterDatabase;
let app: Awaited<ReturnType<typeof buildApp>>;
let base: string;
let ctl: string;
let nodeId: string;
let hooksRan: boolean;

beforeEach(async () => {
  mdb = memoryDb(Date.now());
  const tokens = new TokenService({ repos: mdb.repos });
  nodeId = mdb.repos.nodes.create({ name: 'pi', arch: 'arm64' } as never).id;
  ctl = tokens.create({ scope: 'controller:global' }).secret;
  app = await buildApp({ env: loadEnv({ VIBEM_ROLE: 'master' }), logger: pino({ level: 'silent' }), db: mdb, tokens });
  hooksRan = false;
  app.addHook('onClose', async () => void (hooksRan = true));
  const port = await listenOnTestPort((p) => app.listen({ port: p, host: '127.0.0.1' }));
  base = `http://127.0.0.1:${port}/api/v1`;
});
afterEach(() => mdb.close());

/** Closes the app; whether it was done within 4 s (closing an idle master takes some milliseconds). */
async function closesInTime(): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<boolean>((r) => (timer = setTimeout(() => r(false), 4000)));
  const done = await Promise.race([app.close().then(() => true), late]);
  clearTimeout(timer);
  return done;
}

it('control: closes at once when nobody waits', async () => {
  expect(await closesInTime()).toBe(true);
  expect(hooksRan).toBe(true);
});

it('closes at once while a controller waits for an approval', async () => {
  const headers = { authorization: `Bearer ${ctl}` };
  const asked = await fetch(`${base}/nodes/${nodeId}`, { method: 'DELETE', headers });
  const error = ((await asked.json()) as { error: { details: { item_id?: string } } }).error;
  const item = mdb.repos.inbox.list({ status: 'open' })[0]!;
  expect(asked.status, JSON.stringify(error)).toBe(409);
  const gone = new AbortController();
  const waiting = fetch(`${base}/confirmations/${item.id}?wait=25`, { headers, signal: gone.signal }).catch(() => null);
  // The call has reached the master and waits there.
  const waiters = (app as unknown as { confirmations: { waiters: Map<string, unknown> } }).confirmations.waiters;
  await expect.poll(() => waiters.size, { timeout: 3000 }).toBe(1);
  const inTime = await closesInTime();
  const hooks = hooksRan;
  gone.abort(); // lets the hanging close end
  await waiting;
  await app.close();
  expect({ closedInTime: inTime, onCloseHooksRan: hooks }).toEqual({ closedInTime: true, onCloseHooksRan: true });
});
