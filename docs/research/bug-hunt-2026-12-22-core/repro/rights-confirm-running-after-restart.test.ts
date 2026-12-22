// VM-2222: an approved call whose execution a master restart interrupts blocks that call for ever. The row stays
// `running`: nothing settles it at startup, and `ConfirmationService.required()` reuses a running row without any
// expiry, so every later repeat of the call answers "the owner already approved this call: the master executes it" —
// it is never executed and the owner is never asked again.
// Expected: after a restart an interrupted execution is settled (failed: interrupted) and the same call asks the
// owner anew (docs/API.md "Executed on approval": a confirmation ends as done/failed/expired; one use, 10 min TTL).
import { afterEach, describe, expect, it } from 'vitest';
import type { InboxItem } from '../../../../packages/shared/src/index.js';
import { pino } from '../../../../packages/master/node_modules/pino/pino.js';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { ConfirmationService } from '../../../../packages/master/src/confirmations/service.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

type App = Awaited<ReturnType<typeof buildApp>>;
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

type Err = { error?: { code: string; message: string; details?: { inbox_item_id?: string; status?: string } } };
async function call<T>(app: App, method: string, url: string, token: string, body?: object) {
  const res = await app.inject({
    method: method as 'GET',
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${token}` },
    ...(body ? { payload: body } : {}),
  });
  return { status: res.statusCode, body: res.json() as T & Err };
}

async function until(cond: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe('a master restart while an approved call is being executed', () => {
  it('the same call asks the owner again instead of waiting for an execution that will never come', async () => {
    const mdb = memoryDb();
    cleanups.push(() => mdb.close());
    const tokens = new TokenService({ repos: mdb.repos });
    const owner = tokens.create({ scope: 'owner' }).secret;
    const ctl = tokens.create({ scope: 'controller:global' }).secret;
    const build = () =>
      buildApp({ env: loadEnv({ VIBEM_ROLE: 'master' }), logger: pino({ level: 'silent' }), db: mdb, tokens });
    const server = { name: 'probe', transport: 'stdio', command: 'true' };

    // First master: the owner approves, the execution starts and the master goes down before it answered.
    const first = await build();
    (first as unknown as { confirmations: ConfirmationService }).confirmations.executor = () => new Promise(() => {});
    const asked = await call(first, 'POST', '/mcp', ctl, server);
    expect([asked.status, asked.body.error?.code]).toEqual([409, 'confirmation_required']);
    const id = asked.body.error!.details!.inbox_item_id!;
    await call(first, 'POST', `/inbox/${id}/answer`, owner, { option: 'approve' });
    await until(() => mdb.repos.confirmations.get(id)?.state === 'running');
    await first.close();

    // Second master on the same database.
    const second = await build();
    cleanups.push(() => second.close());
    await second.ready();
    const again = await call(second, 'POST', '/mcp', ctl, server);
    const item = again.body.error?.details?.inbox_item_id;
    expect(again.body.error?.code).toBe('confirmation_required');
    // A new card the owner can answer, not the one that was already approved and died with the first master.
    expect({ sameCard: item === id, status: (item && (mdb.repos.inbox.get(item) as InboxItem))?.status }).toEqual({
      sameCard: false,
      status: 'open',
    });
  });
});
