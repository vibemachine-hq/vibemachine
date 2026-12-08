// VM-1270 (found by the VM-1223 backend bug hunt): a confirmation that executes on approval (VM-1035) never left
// `pending` unless the owner answered its card with an option. (a) The owner dismisses the card (Resolve, bulk
// resolve, Clear stale): the stored request can never run, so it ends `rejected`, a waiting CLI returns and the
// controller gets the outcome with the owner's next message (takeNotes). (b) The request passes its `expires_at` with
// nobody answering: GET /confirmations/:id reads `expired` and the card is closed.
import type { Confirmation, InboxItem } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { ConfirmationService } from '../src/confirmations/service.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider } from '../src/git/index.js';
import { memoryDb } from './db.js';

let mdb: MasterDatabase;
let app: FastifyInstance;
let owner: string;
let ctl: string;
let projectId: string;

beforeEach(async () => {
  mdb = memoryDb();
  const tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  ctl = tokens.create({ scope: 'controller:global' }).secret;
  projectId = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' }).id;
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens,
    git: new FakeGitProvider(),
  });
});
afterEach(async () => {
  await app.close();
  mdb.close();
});

async function call<T = Record<string, unknown>>(
  method: 'GET' | 'POST',
  url: string,
  payload?: object,
  bearer = owner,
) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${bearer}` },
    ...(payload ? { payload } : {}),
  });
  return {
    status: res.statusCode,
    body: res.json() as T & { error?: { code: string; details?: { inbox_item_id?: string } } },
  };
}

async function askArchive(): Promise<string> {
  const res = await call('POST', `/projects/${projectId}/archive`, undefined, ctl);
  expect([res.status, res.body.error?.code]).toEqual([409, 'confirmation_required']);
  return res.body.error!.details!.inbox_item_id!;
}

const confirmations = () => (app as unknown as { confirmations: ConfirmationService }).confirmations;

it('a dismissed confirmation card ends the confirmation (not pending forever) and the controller learns it', async () => {
  const id = await askArchive();
  expect((await call('POST', `/inbox/${id}/resolve`)).status).toBe(200);
  expect((mdb.repos.inbox.get(id) as InboxItem).status).toBe('resolved');
  await new Promise((r) => setImmediate(r));

  // The controller learns it with the owner's next message (outcomes are delivered once: reading it below would too).
  expect(confirmations().takeNotes('controller:global')).toContain(id);
  const view = (await call<Confirmation>('GET', `/confirmations/${id}`, undefined, ctl)).body;
  // The call can never run any more: the state must be final (rejected), not `pending`.
  expect(view.state).toBe('rejected');
});

it('a confirmation past its expires_at reads as expired, not pending', async () => {
  const id = await askArchive();
  mdb.sqlite
    .prepare(`UPDATE confirmations SET request = json_set(request, '$.expires_at', ?) WHERE inbox_item_id = ?`)
    .run(new Date(Date.now() - 60_000).toISOString(), id);
  const view = (await call<Confirmation>('GET', `/confirmations/${id}`, undefined, ctl)).body;
  expect({ state: view.state, card: (mdb.repos.inbox.get(id) as InboxItem).status }).toEqual({
    state: 'expired',
    card: 'resolved',
  });
});

it('a caller waiting on the confirmation returns as soon as the card is closed', async () => {
  const id = await askArchive();
  const started = Date.now();
  const waiting = call<Confirmation>('GET', `/confirmations/${id}?wait=20`, undefined, ctl);
  await new Promise((r) => setTimeout(r, 50));
  expect((await call('POST', `/inbox/${id}/resolve`)).status).toBe(200);
  const view = (await waiting).body;
  expect(view.state).toBe('rejected');
  expect(view.reason).toMatch(/closed the card without approving/);
  expect(Date.now() - started).toBeLessThan(10_000);
});

it('the expiry sweep closes a confirmation nobody asked about again', async () => {
  const id = await askArchive();
  mdb.sqlite
    .prepare(`UPDATE confirmations SET request = json_set(request, '$.expires_at', ?) WHERE inbox_item_id = ?`)
    .run(new Date(Date.now() - 60_000).toISOString(), id);
  expect(confirmations().expireDue()).toBe(1);
  expect(mdb.repos.confirmations.get(id)?.state).toBe('expired');
  expect((mdb.repos.inbox.get(id) as InboxItem).status).toBe('resolved');
  expect(confirmations().expireDue()).toBe(0);
});

it('an approved card is executed, not turned into a rejection when it closes', async () => {
  const id = await askArchive();
  expect((await call('POST', `/inbox/${id}/answer`, { option: 'approve' })).status).toBe(200);
  for (let i = 0; i < 50 && mdb.repos.confirmations.get(id)?.state === 'pending'; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  const view = (await call<Confirmation>('GET', `/confirmations/${id}?wait=5`, undefined, ctl)).body;
  expect(view.state).toBe('done');
});
