/**
 * VM-2222 (apix-automation-webhook-redirect): an automation's webhook follows redirects. On a 301/302 (http to https, a
 * login page) the POST becomes a GET without the body; the 200 of the page behind it is logged as `succeeded`: the event
 * is lost and the log says that it was delivered.
 * Expected: the execution fails (API.md "Automations", webhook: "non-2xx fails").
 */
import { createServer, type Server } from 'node:http';
import type { ActivityEvent } from '@vibem/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { AutomationService } from '../../../../packages/master/src/automations/index.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { memoryDb } from '../../../../packages/master/test/db.js';
import { freeTestPort } from '../../../../packages/master/test/ports.js';

let db: MasterDatabase;
let server: Server;
let seen: string[];

beforeEach(async () => {
  db = memoryDb();
  seen = [];
  // /hook takes the event; /moved and /private send the caller to a page that answers every GET with 200.
  server = createServer((req, res) => {
    // No kept connection: the next test's server may get the same port.
    res.setHeader('connection', 'close');
    seen.push(`${req.method} ${req.url}`);
    if (req.url === '/moved') return void res.writeHead(301, { location: '/hook' }).end();
    if (req.url === '/private') return void res.writeHead(302, { location: '/login' }).end();
    if (req.url === '/refused') return void res.writeHead(403).end('no');
    res.writeHead(200).end('ok');
  });
  const port = await freeTestPort();
  await new Promise<void>((done) => server.listen(port, '127.0.0.1', done));
});
afterEach(async () => {
  await new Promise((done) => server.close(done));
  db.close();
});

/** Fires a rule whose webhook is `path`; what the log says and what the receiver saw. */
async function fire(path: string): Promise<{ status: string; seen: string[] }> {
  const service = new AutomationService({
    repos: db.repos,
    actions: {
      createTask: () => ({ id: 'task', key: 'T-1' }),
      createInbox: () => ({ id: 'item' }),
      startRun: () => Promise.resolve({ id: 'run' }),
    },
  });
  const { port } = server.address() as { port: number };
  const rule = service.create(
    { name: 'hook', when: { events: ['run.ended'] }, then: { kind: 'webhook', url: `http://127.0.0.1:${port}${path}` } },
    'owner',
  );
  await service.onEvent({
    seq: 1,
    type: 'run.ended',
    actor: 'system',
    project_id: null,
    data: {},
  } as never as ActivityEvent);
  return { status: db.repos.automations.executions(rule.id)[0]!.status, seen };
}

it('control: a receiver that takes the event succeeds, one that refuses it fails', async () => {
  expect(await fire('/hook')).toEqual({ status: 'succeeded', seen: ['POST /hook'] });
  db.close();
  db = memoryDb();
  seen = [];
  expect((await fire('/refused')).status).toBe('failed');
});

it.each(['/moved', '/private'])('an event that never reached its receiver (%s) is not logged as delivered', async (p) => {
  const r = await fire(p);
  expect(r.seen).not.toContain('POST /hook');
  expect(r).toMatchObject({ status: 'failed' });
});
