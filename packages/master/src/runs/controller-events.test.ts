/**
 * VM-3159: requests from runs are cards of the controller's chat — one turn each, never in the owner's way, the reply in
 * the card's thread, and the owner is asked only when the controller says so or leaves the item open.
 */
import { randomBytes } from 'node:crypto';
import type { InboxItem, Node, Project, Run } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AccountService } from '../accounts/index.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/bus.js';
import { ControllerEvents } from './controller-events.js';
import { RunService, type RunDispatcher } from './service.js';
import { SecretVault } from '../secrets/vault.js';
import { memoryDb } from '../../test/db.js';

const RESET = '2026-12-31T17:00:00.000Z';
let nowMs: number;
let mdb: MasterDatabase;
let accounts: AccountService;
let events: EventBus;
let svc: RunService;
let cards: ControllerEvents;
let shop: Project;
let sent: { kind: 'start' | 'input' | 'resume'; run: string; text: string }[];
/** Items given or put to the owner: what pushes. */
let asked: string[];
/** Runs while the node is asked to wake the session, before it says yes. */
let waking: ((run: Run) => void) | undefined;

/** A master process on the database: a second one is the master after a restart. */
function master(): void {
  cards?.stop();
  svc = new RunService({ db: mdb, repos: mdb.repos, accounts, events, now: () => nowMs });
  svc.setDispatcher({
    start: async (r: Run, o?: { message?: string }) => {
      sent.push({ kind: 'start', run: r.id, text: o?.message ?? '' });
      mdb.repos.runs.update(r.id, { status: 'starting' });
    },
    stop: async () => true,
    input: async (r: Run, text: string) => void sent.push({ kind: 'input', run: r.id, text }),
    takeover: async () => true,
    resume: async (r: Run, text: string) => {
      sent.push({ kind: 'resume', run: r.id, text });
      waking?.(r);
    },
  } as unknown as RunDispatcher);
  const runs = svc;
  const { inbox } = mdb.repos;
  cards = new ControllerEvents({
    repos: mdb.repos,
    events,
    send: (project, text, meta) => runs.sendEvent(project, text, meta),
    current: (project) => runs.controllerOf(project),
    last: (project) => runs.lastController(project),
    handBack: (item, why) => {
      asked.push(why);
      inbox.update(item.id, { handled_by: null });
    },
    noteItem: (item, text) =>
      void inbox.update(item.id, {
        thread: [...item.thread, { by: 'system', text, at: new Date(nowMs).toISOString() }],
      }),
    closeItem: (item) => void inbox.update(item.id, { status: 'resolved' }),
    askOwner: (event, note) => {
      asked.push(note);
      return inbox.create({
        project_id: shop.id,
        type: 'question',
        title: event.title,
        context: note,
        dedup_key: `controller-event:${event.id}`,
        created_by: `controller:${shop.id}`,
      });
    },
    now: () => nowMs,
  });
  svc.setControllerEvents(cards);
  cards.start();
}

beforeEach(() => {
  nowMs = Date.parse('2026-12-31T16:25:00.000Z');
  mdb = memoryDb();
  events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  const vault = new SecretVault({ repos: mdb.repos, key: randomBytes(32) });
  vault.put({ name: 'CLAUDE_A', value: 'sk-ant-oat01-abcdef' }); // secret-scan: allow (fake)
  accounts = new AccountService({ db: mdb, repos: mdb.repos, vault, events, now: () => nowMs });
  accounts.create({ provider: 'claude', name: 'claude-a', kind: 'subscription', secret: 'CLAUDE_A' }, 'owner');
  const n: Node = mdb.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never);
  mdb.repos.nodes.recordHeartbeat(n.id, { runtimes: ['docker'] });
  mdb.repos.nodes.update(n.id, { status: 'ready' } as never);
  shop = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
  sent = [];
  asked = [];
  waking = undefined;
  master();
});
afterEach(() => {
  cards.stop();
  svc.stopPendingDelivery();
  mdb.close();
});

const settle = () => new Promise((r) => setTimeout(r, 20));
const stored = (id: string) => mdb.repos.runs.get(id) as Run;
const ev = (run: Run, ...list: object[]) => svc.onRunEvents(run.id, list as never);
const working = { kind: 'text', text: 'Raised VM-9 to P0.' };
const done = { kind: 'result', ok: true };

/** The node reports the session of a start or a resume running. */
function runs(run: Run, ref = 'S1'): Run {
  return mdb.repos.runs.update(run.id, { status: 'running', session_ref: ref } as never) as Run;
}

/** A controller session between two turns. */
async function session(): Promise<Run> {
  const out = await svc.controllerSend(shop, 'plan the release', 'owner');
  const run = runs(out.run!);
  ev(run, working, done);
  sent.length = 0;
  return run;
}

async function limitTurn(run: Run): Promise<void> {
  const limit = { kind: 'limit', scope: 'five_hour', resetAt: RESET, message: "You've hit your session limit" };
  accounts.observe(stored(run.id), limit as never);
  ev(run, limit, { kind: 'result', ok: false });
  await settle();
}

const card = (id: string) => mdb.repos.controllerEvents.get(id)!;
const all = () => mdb.repos.controllerEvents.listByProject(shop.id);

/** A run's request with its inbox item, as `ControllerRequests` files it. */
async function request(title: string, urgent = false): Promise<{ item: InboxItem; id: string }> {
  const item = mdb.repos.inbox.create({
    project_id: shop.id,
    type: 'question',
    title,
    options: [
      { key: 'done', label: 'Done' },
      { key: 'declined', label: 'Declined' },
    ],
    handled_by: `controller:${shop.id}`,
    created_by: 'run:R',
  });
  await cards.open(shop, {
    kind: 'run_request',
    source: 'dev run ABCDEF',
    title,
    text: title,
    urgent,
    inbox_item_id: item.id,
  });
  return { item, id: mdb.repos.controllerEvents.byItem(item.id)!.id };
}

function answered(item: InboxItem, option: string, by = `controller:${shop.id}`): void {
  const answer = { option, text: 'ok', by, at: new Date(nowMs).toISOString() };
  const data = mdb.repos.inbox.update(item.id, { status: 'answered', answer });
  events.publish({ type: 'inbox.answered', actor: by, project_id: shop.id, summary: 'answered', data: data as never });
}

describe('requests from runs (VM-3159)', () => {
  it('ten requests are ten turns with the replies in their threads; nothing is asked of the owner', async () => {
    const run = await session();
    const reqs = [];
    for (let i = 0; i < 10; i++) reqs.push(await request(`Request ${i}`));
    expect(sent).toHaveLength(1);
    for (const r of reqs) {
      expect(card(r.id).state).toBe('in_work');
      answered(r.item, 'done');
      ev(run, working, done);
      await settle();
    }
    expect(sent.map((s) => /Request \d/.exec(s.text)![0])).toEqual(reqs.map((_, i) => `Request ${i}`));
    expect(all().map((c) => c.state)).toEqual(Array(10).fill('done'));
    expect(all().every((c) => c.thread.at(-1)?.text === 'Raised VM-9 to P0.')).toBe(true);
    expect(asked).toEqual([]);
  });

  it("does not interrupt or join the owner's messages; urgent ones go first", async () => {
    const run = await session();
    await svc.controllerSend(shop, 'how is the release?', 'owner');
    await request('Reprioritise');
    const urgent = await request('Leaked token', true);
    await svc.controllerSend(shop, 'and the docs?', 'owner');
    expect(sent.map((s) => s.text)).toEqual(['how is the release?']);
    ev(run, working, done);
    await settle();
    expect(sent.at(-1)!.text).toBe('and the docs?');
    ev(run, working, done);
    await settle();
    expect(sent).toHaveLength(3);
    expect(card(urgent.id).state).toBe('in_work');
  });

  it('a request left open goes to the owner once, with what the controller said', async () => {
    const run = await session();
    const r = await request('Change max_tasks');
    ev(run, { kind: 'text', text: 'Only you can change max_tasks; I would say yes.' }, done);
    expect(card(r.id)).toMatchObject({ state: 'needs_you', note: 'Only you can change max_tasks; I would say yes.' });
    expect(asked).toEqual(['Only you can change max_tasks; I would say yes.']);
    answered(mdb.repos.inbox.get(r.item.id)!, 'declined', 'owner');
    expect(card(r.id).state).toBe('declined');
  });

  it("the owner's message in a thread goes to the controller about that card and the answer comes back there", async () => {
    const run = await session();
    const r = await request('Cancel VM-4');
    answered(r.item, 'done');
    ev(run, working, done);
    cards.say(r.id, { text: 'Why was it cancelled?' }, undefined, 'owner');
    await settle();
    expect(sent.at(-1)!.text).toContain('Why was it cancelled?');
    expect(sent.at(-1)!.text).toContain('Cancel VM-4');
    ev(run, { kind: 'text', text: 'VM-5 covers it.' }, done);
    expect(card(r.id).thread.map((m) => m.text)).toEqual([
      'Raised VM-9 to P0.',
      'Why was it cancelled?',
      'VM-5 covers it.',
    ]);
    expect(card(r.id).state).toBe('done');
    expect(asked).toEqual([]);
  });

  it('a diagnosis the owner must decide asks them; done with a line for the owner closes that question', async () => {
    const run = await session();
    await cards.open(shop, { kind: 'diagnosis', source: 'Failure', title: 'dev run failed', text: 'facts' }, true);
    const { id } = all()[0]!;
    cards.update(id, { state: 'needs_you', note: 'Raise the memory limit?' }, undefined, `controller:${shop.id}`);
    ev(run, working, done);
    expect(card(id).state).toBe('needs_you');
    expect(asked).toEqual(['Raise the memory limit?']);
    cards.update(id, { state: 'done', note: 'Limit raised.', tell_owner: true }, undefined, `controller:${shop.id}`);
    expect(card(id)).toMatchObject({ state: 'done', tell_owner: true, note: 'Limit raised.' });
    expect(mdb.repos.inbox.get(card(id).inbox_item_id!)!.status).toBe('resolved');
    expect(() => cards.update(id, { state: 'needs_you' }, undefined, 'owner')).toThrow(/note is required/);
  });

  it.each(['done', 'declined'] as const)(
    'a card marked %s while it waits is not delivered, unless the owner wrote in its thread (VM-3168)',
    async (state) => {
      const run = await session();
      const open = async (title: string) => {
        await cards.open(shop, { kind: 'follow_up', source: 'Follow-up', title, text: title });
        return all().find((c) => c.title === title)!.id;
      };
      await open('First');
      const closed = await open('Second');
      const discussed = await open('Third');
      cards.say(discussed, { text: 'Is it still needed?' }, undefined, 'owner');
      for (const id of [closed, discussed]) cards.update(id, { state }, undefined, `controller:${shop.id}`);
      expect(card(closed)).toMatchObject({ state, queued: false });
      ev(run, working, done);
      await settle();
      expect(sent).toHaveLength(2);
      expect(sent[1]!.text).toContain('Is it still needed?');
      ev(run, working, done);
      await settle();
      expect(sent).toHaveLength(2);
      expect(card(closed)).toMatchObject({ state, started_at: null });
      expect(card(discussed)).toMatchObject({ state, queued: false });
    },
  );

  describe.each(['before', 'after'] as const)('a wake-up that fails %s the node took the message (VM-3170)', (when) => {
    const close = {
      answered: (r: { item: InboxItem }) => answered(r.item, 'declined', 'owner'),
      marked: (r: { item: InboxItem; id: string }) => {
        mdb.repos.inbox.update(r.item.id, { status: 'resolved' });
        cards.update(r.id, { state: 'declined' }, undefined, 'owner');
      },
      open: () => undefined,
    };
    it.each(['answered', 'marked', 'open'] as const)('card %s meanwhile', async (how) => {
      const run = await session();
      svc.idle(stored(run.id), 'waiting', 'node');
      const fail = () => {
        const { id, inbox_item_id } = all()[0]!;
        close[how]({ item: mdb.repos.inbox.get(inbox_item_id!)!, id });
        svc.idle(stored(run.id), 'the session did not wake', 'node', { wake: 'failed' });
      };
      if (when === 'before') waking = fail;
      const r = await request('Merge it');
      if (when === 'after') fail();
      waking = undefined;
      await settle();
      const expected = how === 'open' ? { state: 'new', queued: true } : { state: 'declined', queued: false };
      expect(card(r.id)).toMatchObject({ ...expected, turn_run: null });
      nowMs += 10 * 60_000;
      await cards.sweep();
      await settle();
      expect(sent.filter((s) => s.text.includes('Merge it'))).toHaveLength(how === 'open' ? 2 : 1);
    });
  });

  describe("the owner's message in a turn that fails is sent again (VM-3171)", () => {
    const wrote = () => sent.filter((s) => s.text.includes('Is it safe?'));
    const retry = async () => {
      nowMs = Date.parse(RESET) + 60_000;
      await cards.sweep();
      await settle();
    };
    /** A card after its first turn, `declined` or left to the owner. */
    async function handled(run: Run, state: 'declined' | 'needs_you') {
      const r = await request('Merge it');
      if (state === 'declined') answered(r.item, 'declined');
      ev(run, working, done);
      await settle();
      expect(card(r.id).state).toBe(state);
      return r;
    }
    const notWoken = (run: Run) => svc.idle(stored(run.id), 'did not wake', 'node', { wake: 'failed' });

    it.each([
      ['declined', 'wake'],
      ['needs_you', 'wake'],
      ['declined', 'limit'],
      ['needs_you', 'limit'],
      ['needs_you', 'ended'],
    ] as const)('%s card, %s', async (state, how) => {
      const run = await session();
      const r = await handled(run, state);
      if (how === 'wake') svc.idle(stored(run.id), 'waiting', 'node');
      cards.say(r.id, { text: 'Is it safe?' }, undefined, 'owner');
      await settle();
      expect(wrote()).toHaveLength(1);
      expect(card(r.id).state).toBe('in_work');
      expect(cards.get(r.id, undefined).thread.at(-1)).not.toHaveProperty('in_turn');
      if (how === 'wake') notWoken(run);
      else if (how === 'limit') await limitTurn(run);
      else {
        mdb.repos.runs.update(run.id, { status: 'failed' } as never);
        cards.over(run.id);
      }
      expect(card(r.id)).toMatchObject({ state, queued: true });
      expect(card(r.id).thread.at(-1)).toMatchObject({ text: 'Is it safe?', waiting: true });
      await retry();
      expect(wrote()).toHaveLength(2);
      expect(wrote()[1]!.text).toContain('The owner wrote in the thread of "Merge it"');
      const now = runs(stored(card(r.id).turn_run!));
      ev(now, { kind: 'text', text: 'Yes.' }, done);
      await settle();
      expect(card(r.id)).toMatchObject({ state, queued: false });
      expect(card(r.id).thread.at(-1)!.text).toBe('Yes.');
      expect(card(r.id).thread.some((m) => m.waiting || m.in_turn)).toBe(false);
      await retry();
      expect(wrote()).toHaveLength(2);
    });

    it('also on a card closed before the wake-up failed, and with what the owner wrote after it', async () => {
      const run = await session();
      const r = await handled(run, 'needs_you');
      svc.idle(stored(run.id), 'waiting', 'node');
      cards.say(r.id, { text: 'Is it safe?' }, undefined, 'owner');
      await settle();
      cards.say(r.id, { text: 'And fast?' }, undefined, 'owner');
      answered(mdb.repos.inbox.get(r.item.id)!, 'declined', 'owner');
      notWoken(run);
      expect(card(r.id)).toMatchObject({ state: 'declined', queued: true, turn_run: null });
      await retry();
      expect(wrote()).toHaveLength(2);
      expect(wrote()[1]!.text).toContain('And fast?');
      expect(card(r.id).back_to).toBe('declined');
    });

    it.each([
      ['a message', 'failed'],
      ['a message', 'interrupted'],
      ['a first request', 'failed'],
      ['a first request', 'interrupted'],
    ] as const)('also when the master restarted during the wake-up: %s, %s (VM-3173)', async (what, wake) => {
      const run = await session();
      const first = what === 'a first request';
      const before = first ? null : await handled(run, 'needs_you');
      svc.idle(stored(run.id), 'waiting', 'node');
      const r = before ?? (await request('Is it safe?'));
      if (!first) cards.say(r.id, { text: 'Is it safe?' }, undefined, 'owner');
      await settle();
      expect(wrote()).toHaveLength(1);
      expect(card(r.id)).toMatchObject({ state: 'in_work', turn_run: run.id });
      master();
      await settle();
      svc.idle(stored(run.id), 'did not wake', 'node', { wake });
      await cards.sweep();
      await settle();
      expect(card(r.id)).toMatchObject({ state: first ? 'new' : 'needs_you', queued: true, turn_run: null });
      expect(wrote()).toHaveLength(1);
      await retry();
      expect(wrote()).toHaveLength(2);
      ev(runs(stored(card(r.id).turn_run!)), { kind: 'text', text: 'Yes.' }, done);
      await settle();
      expect(card(r.id)).toMatchObject({ state: 'needs_you', queued: false });
      await retry();
      expect(wrote()).toHaveLength(2);
    });

    it('with the request when its first turn failed', async () => {
      const run = await session();
      const r = await request('Merge it');
      await limitTurn(run);
      cards.say(r.id, { text: 'Is it safe?' }, undefined, 'owner');
      await retry();
      expect(wrote().at(-1)!.text).toContain('The owner adds: Is it safe?');
      expect(wrote().at(-1)!.text).toMatch(/^\[Request from a run · card \w+\] Merge it/);
    });
  });

  it('a usage limit gives it back; after the reset it goes again, once', async () => {
    const run = await session();
    const r = await request('Merge it');
    await limitTurn(run);
    expect(card(r.id)).toMatchObject({ state: 'new', queued: true });
    nowMs = Date.parse(RESET) + 60_000;
    await cards.sweep();
    await settle();
    expect(sent.filter((s) => s.text.includes('Merge it'))).toHaveLength(2);
    expect(card(r.id)).toMatchObject({ state: 'in_work', queued: false });
  });

  it('a restart keeps what waits and the turn that runs', async () => {
    const run = await session();
    const first = await request('First');
    const second = await request('Second');
    master();
    await settle();
    expect(sent).toHaveLength(1);
    answered(first.item, 'done');
    ev(run, working, done);
    await settle();
    expect(card(first.id).state).toBe('done');
    expect(card(second.id).state).toBe('in_work');
  });

  it('the newest session lists its cards and the ones that wait', async () => {
    const run = await session();
    await request('First');
    await request('Second');
    expect(cards.listOf(stored(run.id)).map((c) => [c.title, c.state])).toEqual([
      ['First', 'in_work'],
      ['Second', 'new'],
    ]);
  });
});
