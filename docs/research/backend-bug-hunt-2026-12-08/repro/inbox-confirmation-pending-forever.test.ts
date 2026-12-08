// VM-1223 repro: a confirmation that executes on approval (VM-1035) never leaves `pending` unless the owner answers
// its card with an option. (a) The owner dismisses the card (Resolve, bulk resolve, Clear stale): the stored request
// can never run, but GET /confirmations/:id keeps saying `pending`, a waiting CLI waits to its timeout and the
// controller never gets the outcome with the owner's next message (takeNotes). (b) The request passes its
// `expires_at` with nobody answering: GET /confirmations/:id keeps saying `pending` (expire() runs only lazily when the
// same call is asked again or the owner approves) and the card stays open with an Approve button that can no longer work.
import type { Confirmation, InboxItem } from '@vibem/shared';
import type { FastifyInstance } from '../../../../packages/master/node_modules/fastify/fastify.js';
import { pino } from '../../../../packages/master/node_modules/pino/pino.js';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { ConfirmationService } from '../../../../packages/master/src/confirmations/service.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { FakeGitProvider } from '../../../../packages/master/src/git/index.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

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

async function call<T = Record<string, unknown>>(method: 'GET' | 'POST', url: string, payload?: object, bearer = owner) {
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

  const view = (await call<Confirmation>('GET', `/confirmations/${id}`, undefined, ctl)).body;
  // The call can never run any more: the state must be final (rejected), not `pending`.
  expect(view.state).not.toBe('pending');
  expect(confirmations().takeNotes('controller:global')).toContain(id);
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
