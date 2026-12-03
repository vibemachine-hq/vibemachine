// Controller at its usage limit (task VM-645): messages to a controller whose account is limited — known before
// delivery, or the turn fails on the limit — are persisted and go in after the reset (or at once on another free
// account); request items say so, the chat gets a status event, a restart keeps them.
import { randomBytes } from 'node:crypto';
import { ClaudeCodeAdapter } from '@vibem/agent-adapters';
import type { ActivityEvent, Node, Project, Run } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { AccountService } from '../accounts/index.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/bus.js';
import { SecretVault } from '../secrets/vault.js';
import { LiveAnswers } from '../inbox/live-answers.js';
import { limitClock, nextCheckIn, pendingMessage, queuedNote } from './controller-queue.js';
import { RunService, type RunDispatcher } from './service.js';

let mdb: MasterDatabase;
let accounts: AccountService;
let events: EventBus;
let shop: Project;
let nowMs: number;
let sent: { kind: 'start' | 'input' | 'resume'; run: string; text: string }[];
let notes: { item: string; text: string }[];
let published: { data: unknown }[];

const RESET = '2026-12-03T17:00:00.000Z';

function service(): RunService {
  const svc = new RunService({ db: mdb, repos: mdb.repos, accounts, events, now: () => nowMs });
  svc.setDispatcher({
    start: (r: Run, opts?: { message?: string }) => {
      sent.push({ kind: 'start', run: r.id, text: opts?.message ?? '' });
      return Promise.resolve();
    },
    stop: () => Promise.resolve(true),
    input: (r: Run, text: string) => {
      sent.push({ kind: 'input', run: r.id, text });
      return Promise.resolve();
    },
    resume: (r: Run, text: string) => {
      sent.push({ kind: 'resume', run: r.id, text });
      return Promise.resolve();
    },
  } as unknown as RunDispatcher);
  svc.setItemNotes((item, text) => notes.push({ item, text }));
  return svc;
}

const account = (name: string, secret: string) => {
  new SecretVault({ repos: mdb.repos, key: randomBytes(32) }).put({ name: secret, value: 'sk-ant-oat01-abcdef' });
  return accounts.create({ provider: 'claude', name, kind: 'subscription', secret }, 'owner');
};

let svc: RunService;
beforeEach(() => {
  nowMs = Date.parse('2026-12-03T16:25:00.000Z');
  mdb = memoryDb();
  events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  published = [];
  // Activity events reach subscribers as `activity` with the stored row as data.
  events.subscribe((e) => {
    const row = e.data as ActivityEvent;
    if (e.type === 'activity' && row.type === 'controller.pending') published.push(row);
  });
  const vault = new SecretVault({ repos: mdb.repos, key: randomBytes(32) });
  vault.put({ name: 'CLAUDE_A', value: 'sk-ant-oat01-abcdef' });
  accounts = new AccountService({ db: mdb, repos: mdb.repos, vault, events, now: () => nowMs });
  accounts.create({ provider: 'claude', name: 'claude-a', kind: 'subscription', secret: 'CLAUDE_A' }, 'owner');
  const n: Node = mdb.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never);
  mdb.repos.nodes.recordHeartbeat(n.id, { runtimes: ['docker'] });
  mdb.repos.nodes.update(n.id, { status: 'ready' } as never);
  shop = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
  sent = [];
  notes = [];
  svc = service();
});
afterEach(() => {
  svc.stopPendingDelivery();
  mdb.close();
});

/** The node confirms the session runs (what dispatch would do). */
const running = (run: Run) => mdb.repos.runs.update(run.id, { status: 'running', session_ref: 'S1' } as never) as Run;

/**
 * The Claude CLI's lines for a turn refused on the 5-hour limit (the fake provider's `limit` step), parsed by the real
 * adapter and fed the way transcript ingest does: account state first, then the run's events.
 */
function limitTurn(run: Run, resetsAt = RESET): void {
  const adapter = new ClaudeCodeAdapter({ now: () => new Date(nowMs) } as never);
  const reset = Date.parse(resetsAt) / 1000;
  const lines = [
    {
      type: 'rate_limit_event',
      rate_limit_info: { status: 'rejected', resetsAt: reset, rateLimitType: 'five_hour' },
    },
    {
      type: 'result',
      subtype: 'success',
      is_error: true,
      result: "You've hit your session limit · resets 5pm (UTC)",
    },
  ];
  const evs = lines.flatMap((l) => adapter.parse(JSON.stringify(l)));
  const stored = mdb.repos.runs.get(run.id) as Run;
  for (const ev of evs) if (ev.kind === 'limit' || ev.kind === 'result') accounts.observe(stored, ev);
  svc.onRunEvents(run.id, evs as never);
}

const item = (title: string) =>
  mdb.repos.inbox.create({ project_id: shop.id, type: 'question', title, context: '', options: [] } as never);

describe('controller queue at a usage limit (VM-645)', () => {
  it('a turn failing on the limit queues the request; later ones queue at once; all go in together after the reset', async () => {
    const first = item('Run request: merge the lost branch');
    const out = await svc.controllerSend(shop, 'merge the lost branch', 'run:R1', [], { item_id: first.id });
    expect(out.queued).toBeNull();
    const session = running(out.run!);
    expect(sent).toEqual([{ kind: 'start', run: session.id, text: 'merge the lost branch' }]);

    // The turn fails on the 5-hour limit: the request goes back into the queue, not into the chat as an answer.
    limitTurn(session);
    expect(mdb.repos.accounts.list()[0]).toMatchObject({ state: 'limited', limited_until: RESET });
    expect(mdb.repos.controllerPending.list(shop.id)).toMatchObject([
      {
        text: 'merge the lost branch',
        actor: 'run:R1',
        inbox_item_id: first.id,
        redelivery: true,
        limited_until: RESET,
      },
    ]);
    expect(notes).toEqual([
      {
        item: first.id,
        text: "Controller's turn failed on its usage limit until 17:00 Z; queued again, it goes to the controller after the reset.",
      },
    ]);
    svc.idle(mdb.repos.runs.get(session.id) as Run, 'idle for 30 min', 'system');

    // A second request while limited: known before delivery, queued at once, nothing reaches the session.
    const second = item('Run request: move VM-564 to review');
    nowMs = Date.parse('2026-12-03T16:30:00.000Z');
    const queued = await svc.controllerSend(shop, 'move VM-564 to review', 'run:R2', [], { item_id: second.id });
    expect(queued.queued).toMatchObject({
      until: RESET,
      note: 'Controller is at its usage limit until 17:00 Z; queued.',
      count: 2,
    });
    expect(queued.run?.id).toBe(session.id);
    expect(sent).toHaveLength(1);
    expect(notes.at(-1)).toEqual({ item: second.id, text: 'Controller is at its usage limit until 17:00 Z; queued.' });
    expect(published.at(-1)?.data).toMatchObject({ count: 2, limited_until: RESET });
    expect(svc.controllerPending(shop)).toMatchObject({
      limited_until: RESET,
      items: [{ actor: 'run:R1' }, { actor: 'run:R2' }],
    });

    // Before the reset nothing goes out.
    expect(await svc.deliverPending()).toBe(0);
    expect(sent).toHaveLength(1);

    // After the reset (fake clock): one resumed turn, oldest first, the failed one marked as sent again.
    nowMs = Date.parse('2026-12-03T17:01:00.000Z');
    expect(await svc.deliverPending()).toBe(2);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({ kind: 'resume', run: session.id });
    const text = sent[1]!.text;
    expect(text).toMatch(/^_Messages held while you were at your usage limit, oldest first; those marked "again"/);
    expect(text.indexOf('merge the lost branch')).toBeLessThan(text.indexOf('move VM-564 to review'));
    expect(text).toContain('--- 1. from run:R1 at 2026-12-03 16:25 Z (again):');
    expect(text).toContain('--- 2. from run:R2 at 2026-12-03 16:30 Z:');
    expect(mdb.repos.controllerPending.list()).toEqual([]);
    expect(notes.slice(-2).map((n) => n.item)).toEqual([first.id, second.id]);
    expect(notes.at(-1)?.text).toBe(`Delivered to the controller after its usage limit (session ${session.id}).`);
    expect(published.at(-1)?.data).toMatchObject({ count: 0, delivered: 2 });
  });

  it('a live answer and direct input to a limited controller are held and delivered after the reset (VM-659)', async () => {
    const session = running((await svc.controllerSend(shop, 'ask the owner about the port', 'owner')).run!);
    limitTurn(session);
    svc.idle(mdb.repos.runs.get(session.id) as Run, 'idle for 30 min', 'system');
    const asked = item('Which port?');
    const answer = {
      ...asked,
      created_by: `controller:${shop.id}`,
      status: 'answered',
      answer: { option: null, text: 'use 3118', by: 'owner', at: '2026-12-03T16:31:00.000Z' },
    } as never;
    const live = new LiveAnswers({
      repos: mdb.repos,
      steer: () => Promise.resolve(),
      input: (run, text, itemId) => svc.controllerInput(run, text, 'system', [], { item_id: itemId }),
    });
    nowMs = Date.parse('2026-12-03T16:31:00.000Z');
    const before = sent.length;
    expect(await live.onAnswered(answer)).toEqual({ steered: [], told: session.id });
    // Not sent into a turn that would fail on the limit: held, with the item noted.
    expect(sent).toHaveLength(before);
    expect(mdb.repos.controllerPending.list(shop.id).map((m) => [m.inbox_item_id, m.actor])).toEqual([
      [null, 'owner'],
      [asked.id, 'system'],
    ]);
    expect(notes.at(-1)).toEqual({ item: asked.id, text: 'Controller is at its usage limit until 17:00 Z; queued.' });
    // POST /runs/:id/input on the limited controller: held too, the session returned.
    const direct = await svc.controllerInput(mdb.repos.runs.get(session.id) as Run, 'and restart it', 'owner');
    expect(direct.id).toBe(session.id);
    expect(sent).toHaveLength(before);
    expect(mdb.repos.controllerPending.list(shop.id)).toHaveLength(3);
    // After the reset: one resumed turn with all three, the answer among them.
    nowMs = Date.parse('2026-12-03T17:01:00.000Z');
    expect(await svc.deliverPending()).toBe(3);
    expect(sent.at(-1)).toMatchObject({ kind: 'resume', run: session.id });
    expect(sent.at(-1)!.text).toContain('The owner answered inbox item');
    expect(sent.at(-1)!.text).toContain('use 3118');
    expect(sent.at(-1)!.text).toContain('and restart it');
    expect(mdb.repos.controllerPending.list()).toEqual([]);
    // Not limited any more: input goes straight to the session as before.
    running(mdb.repos.runs.get(session.id) as Run);
    await svc.controllerInput(mdb.repos.runs.get(session.id) as Run, 'thanks', 'owner');
    expect(mdb.repos.controllerPending.list()).toEqual([]);
  });

  it('a held message waits in front of a new one: the next message after the reset carries both, in order', async () => {
    const session = running((await svc.controllerSend(shop, 'first', 'owner')).run!);
    limitTurn(session);
    svc.idle(mdb.repos.runs.get(session.id) as Run, 'idle', 'system');
    nowMs = Date.parse('2026-12-03T17:05:00.000Z');
    const out = await svc.controllerSend(shop, 'second', 'owner');
    expect(out.queued).toBeNull();
    expect(sent.at(-1)!.text).toMatch(/1\. from owner at .*\(again\):\nfirst\n\n--- now from owner:\nsecond$/);
    expect(mdb.repos.controllerPending.list()).toEqual([]);
  });

  it('another free account of the provider: the idle session moves to it and the message goes in now', async () => {
    const session = running((await svc.controllerSend(shop, 'hello', 'owner')).run!);
    limitTurn(session);
    svc.idle(mdb.repos.runs.get(session.id) as Run, 'idle', 'system');
    const b = account('claude-b', 'CLAUDE_B');
    const out = await svc.controllerSend(shop, 'merge it', 'run:R1');
    expect(out.queued).toBeNull();
    expect(out.run!.id).not.toBe(session.id);
    expect(out.run!.account_id).toBe(b.id);
    expect(mdb.repos.runs.get(session.id)?.reason).toMatch(/at its usage limit until .*; moved to another account/);
    // The message the failed turn got goes in together with the new one.
    expect(sent.at(-1)).toMatchObject({ kind: 'start', run: out.run!.id });
    expect(sent.at(-1)!.text).toContain('hello');
    expect(sent.at(-1)!.text).toContain('merge it');
    expect(mdb.repos.controllerPending.list()).toEqual([]);
  });

  it('no session and every account limited: the message is kept, the chat API answers with the last session', async () => {
    const session = running((await svc.controllerSend(shop, 'hello', 'owner')).run!);
    limitTurn(session);
    await svc.stop(mdb.repos.runs.get(session.id) as Run, 'owner', 'test');
    svc.end(mdb.repos.runs.get(session.id) as Run, 'limited', 'usage limit', 'system');
    expect(svc.controllerOf(shop)).toBeNull();
    const run = await svc.controllerSay(shop, 'are you there?', 'owner');
    expect(run.id).toBe(session.id);
    expect(mdb.repos.controllerPending.list(shop.id).map((m) => m.text)).toEqual(['hello', 'are you there?']);
    // Fresh start after the reset.
    nowMs = Date.parse('2026-12-03T17:01:00.000Z');
    expect(await svc.deliverPending()).toBe(2);
    const fresh = svc.controllerOf(shop)!;
    expect(fresh.id).not.toBe(session.id);
    expect(sent.at(-1)).toMatchObject({ kind: 'start', run: fresh.id });
  });

  it('pending messages survive a master restart (persisted) and go out from the new service', async () => {
    const it1 = item('Run request: x');
    const session = running((await svc.controllerSend(shop, 'x', 'run:R1', [], { item_id: it1.id })).run!);
    limitTurn(session);
    svc.idle(mdb.repos.runs.get(session.id) as Run, 'idle', 'system');
    // "Restart": a new service over the same database; nothing in memory survives.
    svc.stopPendingDelivery();
    svc = service();
    expect(svc.controllerPending(shop).items.map((m) => m.text)).toEqual(['x']);
    nowMs = Date.parse('2026-12-03T17:01:00.000Z');
    expect(await svc.deliverPending()).toBe(1);
    expect(sent.at(-1)).toMatchObject({ kind: 'resume', run: session.id });
    expect(notes.at(-1)).toMatchObject({ item: it1.id, text: expect.stringMatching(/^Delivered to the controller/) });
  });

  it('a long limit (weekly) sends the item to the owner with a note, once', async () => {
    const it1 = item('Run request: y');
    const session = running((await svc.controllerSend(shop, 'y', 'run:R1', [], { item_id: it1.id })).run!);
    limitTurn(session, '2026-12-07T09:00:00.000Z');
    const owner = notes.filter((n) => /Owner: please decide/.test(n.text));
    expect(owner).toHaveLength(1);
    expect(owner[0]!.text).toMatch(/lasts until 2026-12-07T09:00:00.000Z — longer than 2 h/);
    svc.idle(mdb.repos.runs.get(session.id) as Run, 'idle', 'system');
    await svc.controllerSend(shop, 'z', 'owner');
    expect(notes.filter((n) => /Owner: please decide/.test(n.text))).toHaveLength(1);
  });

  it('a turn that ends well forgets what it got: a later limit does not send it again', async () => {
    const session = running((await svc.controllerSend(shop, 'done already', 'owner')).run!);
    svc.onRunEvents(session.id, [
      { kind: 'text', text: 'ok' },
      { kind: 'result', ok: true },
    ]);
    limitTurn(session);
    expect(mdb.repos.controllerPending.list()).toEqual([]);
  });
});

describe('controller queue helpers (VM-645)', () => {
  const now = Date.parse('2026-12-03T16:25:00.000Z');
  it('formats the limit time, the note and the joined message', () => {
    expect(limitClock(RESET, now)).toBe('17:00 Z');
    expect(limitClock('2026-12-05T08:00:00.000Z', now)).toBe('2026-12-05 08:00 Z');
    expect(queuedNote({ until: null, reason: 'x' }, now)).toBe(
      'Controller is at its usage limit (reset unknown); queued.',
    );
    expect(pendingMessage([], { text: 'only', actor: 'owner' })).toBe('only');
  });
  it('checks again just after the earliest reset, at most every 15 min', () => {
    expect(nextCheckIn([{ limited_until: RESET }], now)).toBe(15 * 60_000);
    expect(nextCheckIn([{ limited_until: '2026-12-03T16:30:00.000Z' }], now)).toBe(5 * 60_000 + 30_000);
    expect(nextCheckIn([{ limited_until: '2026-12-03T16:00:00.000Z' }], now)).toBe(30_000);
  });
});
