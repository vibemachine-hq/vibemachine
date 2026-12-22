// VM-2222: an approved call whose execution a master restart interrupts blocks that call for ever. The row stays
// `running`: nothing settles it at startup, and `ConfirmationService.required()` reuses a running row without any
// expiry, so every later repeat of the call answers "the owner already approved this call: the master executes it" —
// it is never executed and the owner is never asked again. A normal stop does not wait for the execution either.
// Expected: after a restart an interrupted execution is settled (failed: interrupted) and the same call asks the
// owner anew (docs/API.md "Executed on approval": a confirmation ends as done/failed/expired; one use, 10 min TTL).
import { afterEach, describe, expect, it } from 'vitest';
import { ExtensionRegistry, type Confirmation, type InboxItem, type Project } from '../../../../packages/shared/src/index.js';
import { pino } from '../../../../packages/master/node_modules/pino/pino.js';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { FakeGitProvider } from '../../../../packages/master/src/git/index.js';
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

/** A git provider that hosts every repo of the other one; while it is `slow`, it never answers. */
class Mirror extends FakeGitProvider {
  override readonly name: string = 'mirror';
  constructor(
    private readonly of: FakeGitProvider,
    private readonly slow = false,
  ) {
    super();
  }
  override getRepo(name: string) {
    return this.slow ? new Promise<never>(() => {}) : this.of.getRepo(name);
  }
}

describe('a master restart while an approved call is being executed', () => {
  it('the same call asks the owner again instead of waiting for an execution that will never come', async () => {
    const mdb = memoryDb();
    cleanups.push(() => mdb.close());
    const tokens = new TokenService({ repos: mdb.repos });
    const owner = tokens.create({ scope: 'owner' }).secret;
    const ctl = tokens.create({ scope: 'controller:global' }).secret;
    const forge = Object.assign(new FakeGitProvider(), { name: 'forge' });
    const build = (slow: boolean) =>
      buildApp({
        env: loadEnv({ VIBEM_ROLE: 'master' }),
        logger: pino({ level: 'silent' }),
        db: mdb,
        tokens,
        extensions: new ExtensionRegistry().register('git', forge).register('git', new Mirror(forge, slow)),
      });

    // First master: the owner approves a move to another git provider, which takes long to answer; the master stops.
    const first = await build(true);
    const grant = { permissions: { global_controller: { repos: { admin: 'allow' } } } }; // the controller manages repos
    const granted = await call(first, 'PATCH', '/config?confirm_danger=1', owner, grant);
    expect(granted.status, JSON.stringify(granted.body)).toBe(200);
    const shop = await call<Project>(first, 'POST', '/projects', owner, { name: 'Shop', git_provider: 'forge' });
    expect(shop.status, JSON.stringify(shop.body)).toBe(201);
    const move = ['POST', `/projects/${shop.body.id}/git-provider`, ctl, { provider: 'mirror' }] as const;
    const asked = await call(first, ...move);
    expect([asked.status, asked.body.error?.code], JSON.stringify(asked.body)).toEqual([409, 'confirmation_required']);
    const id = asked.body.error!.details!.inbox_item_id!;
    void call(first, 'POST', `/inbox/${id}/answer`, owner, { option: 'approve' });
    await until(() => mdb.repos.confirmations.get(id)?.state === 'running');
    await first.close(); // a normal stop: it does not wait for the call

    // Second master on the same database; the provider answers now.
    const second = await build(false);
    cleanups.push(() => second.close());
    await second.ready();
    const again = await call(second, ...move);
    const item = again.body.error?.details?.inbox_item_id;
    expect(again.body.error?.code, JSON.stringify(again.body)).toBe('confirmation_required');
    const left = (await call<Confirmation>(second, 'GET', `/confirmations/${id}`, ctl)).body;
    // A new card the owner can answer, not the one that was already approved and died with the first master.
    expect({
      sameCard: item === id,
      status: (item && (mdb.repos.inbox.get(item) as InboxItem))?.status,
      ended: left.state !== 'running',
    }).toEqual({ sameCard: false, status: 'open', ended: true });
  });
});
