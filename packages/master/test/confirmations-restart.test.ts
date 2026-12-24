// An approved call whose execution a master stop or crash interrupts (task VM-2297): at the next start it ends `failed`
// with the reason on its card, the controller learns it, its approval is used up, and the same call asks the owner anew.
import { afterEach, describe, expect, it } from 'vitest';
import { CONFIRM_HEADER, ExtensionRegistry, type Confirmation, type InboxItem, type Project } from '@vibem/shared';
import { pino } from 'pino';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { ConfirmationService } from '../src/confirmations/service.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider } from '../src/git/index.js';
import { memoryDb } from './db.js';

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
    await first.close(); // a normal stop: it waits a few seconds for the call, not for ever

    // Second master on the same database; the provider answers now.
    const second = await build(false);
    cleanups.push(() => second.close());
    await second.ready();
    // The controller hears of it with the owner's next message, and the card says it.
    const service = (second as unknown as { confirmations: ConfirmationService }).confirmations;
    expect(service.takeNotes('controller:global')).toContain('interrupted by a master restart');
    expect(mdb.repos.inbox.get(id)?.context).toContain('interrupted by a master restart');
    // The old approval cannot run the call a second time.
    const repeat = await second.inject({
      method: 'POST',
      url: `/api/v1/projects/${shop.body.id}/git-provider`,
      headers: { authorization: `Bearer ${ctl}`, [CONFIRM_HEADER]: id },
      payload: { provider: 'mirror' },
    });
    expect([repeat.statusCode, (repeat.json() as Err).error?.code]).toEqual([409, 'confirmation_invalid']);
    const again = await call(second, ...move);
    const item = again.body.error?.details?.inbox_item_id;
    expect(again.body.error?.code, JSON.stringify(again.body)).toBe('confirmation_required');
    const left = (await call<Confirmation>(second, 'GET', `/confirmations/${id}`, ctl)).body;
    // A new card the owner can answer, not the one that was already approved and died with the first master.
    expect({
      sameCard: item === id,
      status: item ? (mdb.repos.inbox.get(item) as InboxItem).status : null,
      ended: left.state !== 'running',
    }).toEqual({ sameCard: false, status: 'open', ended: true });
  });
});
