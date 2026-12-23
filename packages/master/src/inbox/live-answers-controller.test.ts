// VM-2353 (found by bug hunt VM-2222): the owner answered two cards of a sleeping controller in a row: the first answer
// woke the session, the second found it `starting` and was dropped, as was one for a session just starting. SPEC §4.5
// "Live answers": the answer goes into the controller's open session; one that cannot take it yet gets it once it runs.
import { randomBytes } from 'node:crypto';
import type { InboxItem, Project, Run } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { AccountService } from '../accounts/index.js';
import { EventBus } from '../events/bus.js';
import { RunService, type RunDispatcher } from '../runs/service.js';
import { SecretVault } from '../secrets/vault.js';
import { TaskService } from '../tasks/index.js';
import { LiveAnswers } from './live-answers.js';
import { InboxService } from './service.js';

/** A real RunService with one account, one node and the project `shop`; what would go to the node is recorded. */
function world() {
  const clock = { now: Date.parse('2026-12-22T10:00:00.000Z') };
  const mdb = memoryDb();
  const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  const vault = new SecretVault({ repos: mdb.repos, key: randomBytes(32) });
  vault.put({ name: 'CLAUDE_A', value: 'sk-ant-oat01-abcdef' }); // secret-scan: allow (fake)
  const accounts = new AccountService({ db: mdb, repos: mdb.repos, vault, events, now: () => clock.now });
  accounts.create({ provider: 'claude', name: 'claude-a', kind: 'subscription', secret: 'CLAUDE_A' }, 'owner');
  const node = mdb.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never);
  mdb.repos.nodes.recordHeartbeat(node.id, { runtimes: ['docker'] });
  mdb.repos.nodes.update(node.id, { status: 'ready' } as never);
  const shop = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' }) as Project;
  const sent: { run: string; text: string }[] = [];
  const push = (r: Run, text: string) => {
    sent.push({ run: r.id, text });
    return Promise.resolve();
  };
  const svc = new RunService({ db: mdb, repos: mdb.repos, accounts, events, now: () => clock.now });
  svc.setDispatcher({
    start: (r: Run, opts?: { message?: string }) => push(r, opts?.message ?? ''),
    stop: () => Promise.resolve(true),
    input: push,
    resume: push,
  } as unknown as RunDispatcher);
  return {
    clock,
    mdb,
    events,
    shop,
    sent,
    svc,
    stored: (id: string) => mdb.repos.runs.get(id) as Run,
    turnEnds: (id: string) => svc.onRunEvents(id, [{ kind: 'text' }, { kind: 'result', ok: true }] as never),
    close() {
      svc.stopPendingDelivery();
      mdb.close();
    },
  };
}
/** Lets the deliveries the last event started run to their end. */
const settle = async () => {
  for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
};

let w: ReturnType<typeof world>;
let inbox: InboxService;
beforeEach(() => {
  w = world();
  w.svc.startPendingDelivery();
  inbox = new InboxService({
    db: w.mdb,
    tasks: new TaskService({ db: w.mdb }),
    events: w.events,
    now: () => w.clock.now,
  });
  // As app.ts wires it.
  const live = new LiveAnswers({
    repos: w.mdb.repos,
    steer: async () => undefined,
    input: (run, text, itemId) =>
      w.svc.controllerInput(run, text, 'system', [], { item_id: itemId, hold_if_unavailable: true }),
  });
  w.events.subscribe((e) => {
    if (e.type === 'inbox.answered') void live.onAnswered(e.data as unknown as InboxItem);
  });
});
afterEach(() => w.close());

const card = (title = 'Which region?') =>
  inbox.create(
    {
      type: 'question',
      title,
      project_id: w.shop.id,
      options: [
        { key: 'eu', label: 'Frankfurt' },
        { key: 'us', label: 'Virginia' },
      ],
    } as never,
    null,
    { kind: 'controller', actor: `controller:${w.shop.id}` } as never,
  );
const answer = (item: InboxItem) =>
  inbox.answer(w.mdb.repos.inbox.get(item.id)!, { option: 'eu' }, { kind: 'owner', actor: 'owner' } as never);
/** The node reports the session, then its first turn ends. */
async function runs(id: string) {
  w.mdb.repos.runs.update(id, { status: 'running', session_ref: 'S1' } as never);
  w.events.publish({
    type: 'run.started',
    actor: 'system',
    project_id: w.shop.id,
    run_id: id,
    summary: 'started',
    data: { run: w.stored(id), image: null },
  } as never);
  await settle();
  w.turnEnds(id);
  await settle();
}
const told = () => w.sent.filter((s) => s.text.includes('Frankfurt')).length;

describe("the owner's answer to a card of the project controller", () => {
  it('control: reaches the session while it runs', async () => {
    const first = (await w.svc.controllerSend(w.shop, 'plan the release', 'owner')).run!.id;
    await runs(first);
    answer(card());
    await settle();
    expect(told()).toBe(1);
  });

  it('two answers in a row to a sleeping controller: it gets both', async () => {
    const id = (await w.svc.controllerSend(w.shop, 'plan the release', 'owner')).run!.id;
    await runs(id);
    const cards = [card('Which region?'), card('Which domain?')];
    w.svc.idle(w.stored(id), 'idle', 'system');
    for (const item of cards) {
      answer(item);
      await settle();
    }
    await runs(id);
    const got = (title: string) => w.sent.filter((s) => s.text.includes(title)).length;
    expect({ region: got('Which region?'), domain: got('Which domain?') }).toEqual({ region: 1, domain: 1 });
  });

  it('reaches a session that is just starting (the owner wrote in the chat, then answered the card)', async () => {
    const first = (await w.svc.controllerSend(w.shop, 'plan the release', 'owner')).run!.id;
    await runs(first);
    const item = card();
    w.svc.end(w.stored(first), 'stopped', 'refreshed (by owner)', 'owner');
    const next = (await w.svc.controllerSend(w.shop, 'go on with the release', 'owner')).run!.id;
    expect(w.stored(next).status).toBe('queued');
    answer(item);
    await settle();
    await runs(next);
    expect(told()).toBe(1);
  });
});
