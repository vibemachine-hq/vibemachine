// Controller at its usage limit (task VM-645): messages to a controller whose account is limited — known before
// delivery, or the turn fails on the limit — are persisted and go in after the reset (or at once on another free
// account); request items say so, the chat gets a status event, a restart keeps them.
import { randomBytes } from 'node:crypto';
import { ClaudeCodeAdapter } from '@vibem/agent-adapters';
import type { ActivityEvent, Node, Project, Run } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
async function limitTurn(run: Run, resetsAt = RESET): Promise<void> {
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
  // The move to another account (VM-1418) is tried first; the hold is announced after it.
  await settle();
}

const settle = () => new Promise((r) => setTimeout(r, 20));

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
    await limitTurn(session);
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
    expect(text).toMatch(
      /^_Messages held while you were at your usage limit or not running yet, oldest first; those marked "again"/,
    );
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
    await limitTurn(session);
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
    await limitTurn(session);
    svc.idle(mdb.repos.runs.get(session.id) as Run, 'idle', 'system');
    nowMs = Date.parse('2026-12-03T17:05:00.000Z');
    const out = await svc.controllerSend(shop, 'second', 'owner');
    expect(out.queued).toBeNull();
    expect(sent.at(-1)!.text).toMatch(/1\. from owner at .*\(again\):\nfirst\n\n--- now from owner:\nsecond$/);
    expect(mdb.repos.controllerPending.list()).toEqual([]);
  });

  it('another free account of the provider: the idle session moves to it and the message goes in now', async () => {
    const session = running((await svc.controllerSend(shop, 'hello', 'owner')).run!);
    await limitTurn(session);
    svc.idle(mdb.repos.runs.get(session.id) as Run, 'idle', 'system');
    const b = account('claude-b', 'CLAUDE_B');
    const out = await svc.controllerSend(shop, 'merge it', 'run:R1');
    expect(out.queued).toBeNull();
    expect(out.run!.id).not.toBe(session.id);
    expect(out.run!.account_id).toBe(b.id);
    expect(mdb.repos.runs.get(session.id)?.reason).toMatch(
      /^refreshed \(moved to claude-b: claude-a limited until 17:00 Z\)$/,
    );
    // The message the failed turn got goes in together with the new one.
    expect(sent.at(-1)).toMatchObject({ kind: 'start', run: out.run!.id });
    expect(sent.at(-1)!.text).toContain('hello');
    expect(sent.at(-1)!.text).toContain('merge it');
    expect(mdb.repos.controllerPending.list()).toEqual([]);
  });

  it('no session and every account limited: the message is kept, the chat API answers with the last session', async () => {
    const session = running((await svc.controllerSend(shop, 'hello', 'owner')).run!);
    await limitTurn(session);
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

  it('skip_if_limited drops the message instead of holding it, with or without a session (VM-1939)', async () => {
    const session = running((await svc.controllerSend(shop, 'hello', 'owner')).run!);
    await limitTurn(session);
    const held = mdb.repos.controllerPending.list(shop.id).length;
    const before = sent.length;
    const report = item('Weekly report: Shop');
    const out = await svc.controllerSend(shop, 'summarize the week', 'system', [], {
      item_id: report.id,
      skip_if_limited: true,
    });
    expect(out).toMatchObject({ queued: null, skipped: { until: RESET } });
    expect(sent).toHaveLength(before);
    expect(mdb.repos.controllerPending.list(shop.id)).toHaveLength(held);
    expect(notes.filter((n) => n.item === report.id)).toEqual([]);

    // No session: the start is refused for the limit, the held messages stay held, this one is dropped.
    await svc.stop(mdb.repos.runs.get(session.id) as Run, 'owner', 'test');
    svc.end(mdb.repos.runs.get(session.id) as Run, 'limited', 'usage limit', 'system');
    const none = await svc.controllerSend(shop, 'summarize the week', 'system', [], { skip_if_limited: true });
    expect(none.skipped).toBeTruthy();
    expect(none.queued).toBeNull();
    expect(mdb.repos.controllerPending.list(shop.id)).toHaveLength(held);

    // Not limited: it goes in like any message.
    nowMs = Date.parse('2026-12-03T17:01:00.000Z');
    const ok = await svc.controllerSend(shop, 'summarize the week', 'system', [], { skip_if_limited: true });
    expect(ok.skipped).toBeUndefined();
    expect(ok.run).toBeTruthy();
  });

  it('pending messages survive a master restart (persisted) and go out from the new service', async () => {
    const it1 = item('Run request: x');
    const session = running((await svc.controllerSend(shop, 'x', 'run:R1', [], { item_id: it1.id })).run!);
    await limitTurn(session);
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
    await limitTurn(session, '2026-12-07T09:00:00.000Z');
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
    await limitTurn(session);
    expect(mdb.repos.controllerPending.list()).toEqual([]);
  });
});

describe('a limited controller moves to a free account at once (VM-1418)', () => {
  const reason = (run: Run) => mdb.repos.runs.get(run.id)?.reason;
  const accountOf = (run: Run) => mdb.repos.accounts.get(run.account_id!)?.name;
  const limit = (name: string, until: string | null = RESET) => {
    const a = mdb.repos.accounts.getByName(name)!;
    mdb.repos.accounts.update(
      a.id,
      (until ? { state: 'limited', limited_until: until } : { state: 'exhausted' }) as never,
    );
  };

  it('asleep (idle) session: moves to the free account with a chat line naming both', async () => {
    const session = running((await svc.controllerSend(shop, 'hello', 'owner')).run!);
    svc.idle(mdb.repos.runs.get(session.id) as Run, 'idle after its turn', 'system');
    account('claude-b', 'CLAUDE_B');
    limit('claude-a');
    const out = await svc.controllerSend(shop, 'status?', 'owner');
    expect(out.queued).toBeNull();
    expect(accountOf(out.run!)).toBe('claude-b');
    expect(reason(session)).toBe('refreshed (moved to claude-b: claude-a limited until 17:00 Z)');
    expect(sent.at(-1)).toEqual({ kind: 'start', run: out.run!.id, text: 'status?' });
    expect(mdb.repos.controllerPending.list()).toEqual([]);
    expect(published).toEqual([]);
  });

  it('active (running) session: refreshed mid-turn, the message starts the fresh session on the free account', async () => {
    const session = running((await svc.controllerSend(shop, 'long job', 'owner')).run!);
    account('claude-b', 'CLAUDE_B');
    limit('claude-a');
    const out = await svc.controllerSend(shop, 'and this', 'owner');
    expect(out.queued).toBeNull();
    expect(out.run!.id).not.toBe(session.id);
    expect(accountOf(out.run!)).toBe('claude-b');
    expect(reason(session)).toBe('refreshed (moved to claude-b: claude-a limited until 17:00 Z)');
    expect(sent.at(-1)).toEqual({ kind: 'start', run: out.run!.id, text: 'and this' });
    // The next message goes to the fresh session, not to the one being stopped.
    running(out.run!);
    const next = await svc.controllerSend(shop, 'one more', 'owner');
    expect(next.run!.id).toBe(out.run!.id);
    // (queued behind its running turn: no third session is started)
    expect(sent.filter((m) => m.kind === 'start')).toHaveLength(2);
  });

  it('a turn that hits the limit mid-run redelivers its messages on the free account without waiting', async () => {
    const asked = item('Run request: merge it');
    const session = running((await svc.controllerSend(shop, 'merge it', 'run:R1', [], { item_id: asked.id })).run!);
    account('claude-b', 'CLAUDE_B');
    await limitTurn(session);
    expect(reason(session)).toBe('refreshed (moved to claude-b: claude-a limited until 17:00 Z)');
    const fresh = svc.controllerOf(shop)!;
    expect(fresh.id).not.toBe(session.id);
    expect(accountOf(fresh)).toBe('claude-b');
    expect(sent.at(-1)).toMatchObject({ kind: 'start', run: fresh.id });
    expect(sent.at(-1)!.text).toContain('--- 1. from run:R1 at 2026-12-03 16:25 Z (again):\nmerge it');
    expect(mdb.repos.controllerPending.list()).toEqual([]);
    // No "queued, after the reset" note: only the delivery.
    expect(notes).toEqual([
      { item: asked.id, text: `Delivered to the controller after its usage limit (session ${fresh.id}).` },
    ]);
    expect(published.map((e) => e.data)).toEqual([{ count: 0, limited_until: null, delivered: 1 }]);
  });

  it('every account limited: held until the reset as before, the session is not refreshed', async () => {
    account('claude-b', 'CLAUDE_B');
    const session = running((await svc.controllerSend(shop, 'hello', 'owner')).run!);
    limit('claude-b', '2026-12-03T18:00:00.000Z');
    await limitTurn(session);
    expect(mdb.repos.runs.get(session.id)).toMatchObject({ status: 'running', reason: null });
    expect(mdb.repos.controllerPending.list(shop.id).map((m) => [m.text, m.redelivery])).toEqual([['hello', true]]);
    expect(published.at(-1)?.data).toMatchObject({ count: 1, limited_until: RESET });
    const out = await svc.controllerSend(shop, 'still there?', 'owner');
    expect(out.queued).toMatchObject({ until: RESET, count: 2 });
    expect(mdb.repos.runs.get(session.id)?.reason).toBeNull();
    expect(sent).toHaveLength(1);
  });

  it('held messages go out as soon as another account becomes usable, before the original reset', async () => {
    svc.startPendingDelivery();
    account('claude-b', 'CLAUDE_B');
    limit('claude-b', '2026-12-03T16:40:00.000Z');
    const session = running((await svc.controllerSend(shop, 'hello', 'owner')).run!);
    await limitTurn(session);
    svc.idle(mdb.repos.runs.get(session.id) as Run, 'idle', 'system');
    expect(mdb.repos.controllerPending.list(shop.id)).toHaveLength(1);
    // claude-b is set back to ok (its limit cleared early): delivered now, claude-a is still limited until 17:00.
    accounts.update(mdb.repos.accounts.getByName('claude-b')!, { state: 'ok' } as never, 'owner');
    await settle();
    expect(mdb.repos.controllerPending.list()).toEqual([]);
    const fresh = svc.controllerOf(shop)!;
    expect(accountOf(fresh)).toBe('claude-b');
    expect(sent.at(-1)).toMatchObject({ kind: 'start', run: fresh.id });
    expect(reason(session)).toBe('refreshed (moved to claude-b: claude-a limited until 17:00 Z)');
  });

  it('a new account added while messages are held: they go out on it at once', async () => {
    svc.startPendingDelivery();
    const session = running((await svc.controllerSend(shop, 'hello', 'owner')).run!);
    await limitTurn(session);
    expect(mdb.repos.controllerPending.list(shop.id)).toHaveLength(1);
    account('claude-b', 'CLAUDE_B');
    await settle();
    expect(mdb.repos.controllerPending.list()).toEqual([]);
    expect(accountOf(svc.controllerOf(shop)!)).toBe('claude-b');
  });

  it('never picks an account the project or mode may not use: switched off, other projects, out of credits', async () => {
    const session = running((await svc.controllerSend(shop, 'hello', 'owner')).run!);
    const b = account('claude-b', 'CLAUDE_B');
    limit('claude-a');
    // Switched off by the owner.
    mdb.repos.accounts.update(b.id, { enabled: false } as never);
    expect((await svc.controllerSend(shop, 'one', 'owner')).queued).toMatchObject({ until: RESET });
    expect((await svc.controllerSend(shop, 'two', 'owner')).queued).toMatchObject({ count: 2 });
    // Allowed for another project only.
    mdb.repos.accounts.update(b.id, { enabled: true, allowed_projects: ['other'] } as never);
    expect((await svc.controllerSend(shop, 'three', 'owner')).queued).toMatchObject({ count: 3 });
    // Out of credits is not usable either.
    mdb.repos.accounts.update(b.id, { allowed_projects: [], state: 'exhausted' } as never);
    expect((await svc.controllerSend(shop, 'four', 'owner')).queued).toMatchObject({ count: 4 });
    expect(mdb.repos.runs.get(session.id)?.reason).toBeNull();
    // Usable again: all four go to it in one turn.
    mdb.repos.accounts.update(b.id, { state: 'ok' } as never);
    const out = await svc.controllerSend(shop, 'five', 'owner');
    expect(out.queued).toBeNull();
    expect(accountOf(out.run!)).toBe('claude-b');
    expect(sent.at(-1)!.text).toMatch(/one[\s\S]*two[\s\S]*three[\s\S]*four[\s\S]*--- now from owner:\nfive$/);
  });

  it('the global controller moves too', async () => {
    const internal = mdb.repos.projects.create({ slug: '_global', name: 'Global', internal: true } as never) as Project;
    const session = running((await svc.controllerSend(internal, 'hello', 'owner')).run!);
    account('claude-b', 'CLAUDE_B');
    limit('claude-a');
    const out = await svc.controllerSend(internal, 'status?', 'owner');
    expect(out.queued).toBeNull();
    expect(accountOf(out.run!)).toBe('claude-b');
    expect(reason(session)).toBe('refreshed (moved to claude-b: claude-a limited until 17:00 Z)');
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

describe('controller that cannot take a message now (VM-2018)', () => {
  const queuedSession = () =>
    mdb.repos.runs.create({
      project_id: shop.id,
      mode: 'controller',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'queued',
    } as never) as Run;

  it('a starting session refuses the message (409) unless it may be held; a held one goes in once it runs', async () => {
    svc.startPendingDelivery();
    const session = queuedSession();
    await expect(svc.controllerSend(shop, 'owner text', 'owner')).rejects.toMatchObject({
      statusCode: 409,
      details: { reason: 'controller_starting' },
    });
    expect(mdb.repos.controllerPending.list(shop.id)).toEqual([]);

    const out = await svc.controllerSend(shop, 'follow-up fired: do it now', 'system', [], {
      hold_if_unavailable: true,
    });
    expect(out.run?.id).toBe(session.id);
    expect(out.queued).toMatchObject({ until: null, count: 1 });
    expect(mdb.repos.controllerPending.list(shop.id)).toMatchObject([
      { text: 'follow-up fired: do it now', actor: 'system', limited_until: null, redelivery: false },
    ]);
    expect(sent).toEqual([]);

    // The node reports the session running (dispatch publishes run.started): the held message goes in, once.
    running(session);
    const now = mdb.repos.runs.update(session.id, { node_id: mdb.repos.nodes.list()[0]!.id } as never) as Run;
    events.publish({
      type: 'run.started',
      actor: 'node:pi',
      project_id: shop.id,
      run_id: now.id,
      summary: 'controller run started',
      data: { run: now } as never,
    });
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ kind: 'input', run: session.id });
    expect(sent[0]!.text).toContain('follow-up fired: do it now');
    expect(mdb.repos.controllerPending.list(shop.id)).toEqual([]);
    await settle();
    expect(sent).toHaveLength(1);
  });

  it('a refused fresh session (no node) holds the message; delivering what is held keeps it', async () => {
    mdb.repos.nodes.update(mdb.repos.nodes.list()[0]!.id, { status: 'offline' } as never);
    const out = await svc.controllerSend(shop, 'deploy finished', 'system', [], { hold_if_unavailable: true });
    expect(out.queued).not.toBeNull();
    expect(mdb.repos.controllerPending.list(shop.id)).toHaveLength(1);
    // The retry while the node is still away: nothing thrown, nothing lost.
    expect(await svc.deliverPending()).toBe(0);
    expect(mdb.repos.controllerPending.list(shop.id)).toHaveLength(1);
    expect(sent).toEqual([]);
  });

  it('a sleeping session whose node is away: a held message goes in once when the node connects (VM-2226)', async () => {
    svc.startPendingDelivery();
    const session = running((await svc.controllerSend(shop, 'hello', 'owner')).run!);
    const node = mdb.repos.nodes.list()[0]!;
    mdb.repos.runs.update(session.id, { node_id: node.id } as never);
    svc.idle(mdb.repos.runs.get(session.id) as Run, 'idle for 30 min', 'system');
    sent = [];
    mdb.repos.nodes.update(node.id, { status: 'unreachable' });
    const asleep = () => mdb.repos.runs.get(session.id) as Run;

    // The owner is told to send again; the master's own message is held.
    await expect(svc.controllerInput(asleep(), 'status?', 'owner')).rejects.toMatchObject({
      details: { reason: 'resume_blocked' },
    });
    expect(mdb.repos.controllerPending.list(shop.id)).toEqual([]);
    const out = await svc.controllerInput(asleep(), 'follow-up fired', 'system', [], { hold_if_unavailable: true });
    expect(out).toMatchObject({ id: session.id, status: 'idle' });
    expect(mdb.repos.controllerPending.list(shop.id)).toMatchObject([
      { text: 'follow-up fired', limited_until: null, reason: expect.stringContaining('unreachable') as string },
    ]);

    mdb.repos.nodes.update(node.id, { status: 'ready' });
    svc.nodeConnected();
    await vi.waitFor(() => expect(mdb.repos.controllerPending.list(shop.id)).toEqual([]));
    svc.nodeConnected();
    await settle();
    expect(sent).toEqual([
      { kind: 'resume', run: session.id, text: expect.stringContaining('follow-up fired') as string },
    ]);
  });

  it('delivery passes that overlap send a held message once (VM-2226)', async () => {
    mdb.repos.nodes.update(mdb.repos.nodes.list()[0]!.id, { status: 'offline' } as never);
    await svc.controllerSend(shop, 'deploy finished', 'system', [], { hold_if_unavailable: true });
    mdb.repos.nodes.update(mdb.repos.nodes.list()[0]!.id, { status: 'ready' });
    expect(await Promise.all([svc.deliverPending(), svc.deliverPending()])).toEqual([1, 0]);
    expect(sent).toHaveLength(1);
  });

  describe('a delivery on its way to the node (VM-2361)', () => {
    /** Holds what goes to the node until `open()`; `fail` refuses the first of it. */
    const slowNode = (fail = false) => {
      let open!: () => void;
      const gate = new Promise<void>((resolve) => (open = resolve));
      let first = true;
      svc.setDispatcher({
        start: () => Promise.resolve(),
        stop: () => Promise.resolve(true),
        resume: () => Promise.resolve(),
        input: async (r: Run, text: string) => {
          const refuse = fail && first;
          first = false;
          await gate;
          if (refuse) throw new Error('the node went away');
          sent.push({ kind: 'input', run: r.id, text });
        },
      } as unknown as RunDispatcher);
      return open;
    };
    const turnEnds = (run: Run) => svc.onRunEvents(run.id, [{ kind: 'text' }, { kind: 'result', ok: true }] as never);
    const withHeld = async (text: string): Promise<Run> => {
      const session = running((await svc.controllerSend(shop, 'plan the release', 'owner')).run!);
      turnEnds(session);
      mdb.repos.controllerPending.create({
        project_id: shop.id,
        text,
        actor: 'system',
        reason: 'claude-a limited until 16:00 Z',
        limited_until: '2026-12-03T16:00:00.000Z',
      });
      sent = [];
      return session;
    };
    const all = () => sent.map((s) => s.text).join('\n---\n');

    it('a message of the owner meanwhile: the held one goes in once, before it', async () => {
      const session = await withHeld('use port 3118');
      const open = slowNode();
      const both = [svc.deliverPending(), svc.controllerSend(shop, 'are you there?', 'owner')];
      await settle();
      open();
      await Promise.all(both);
      turnEnds(session);
      await settle();
      expect(all().split('use port 3118')).toHaveLength(2);
      expect(all().split('are you there?')).toHaveLength(2);
      expect(all().indexOf('use port 3118')).toBeLessThan(all().indexOf('are you there?'));
      expect(mdb.repos.controllerPending.list(shop.id)).toEqual([]);
    });

    it('two messages at once with one held: it goes in once', async () => {
      const session = await withHeld('use port 3118');
      const open = slowNode();
      const both = ['one', 'two'].map((t) => svc.controllerSend(shop, `message ${t}`, 'owner'));
      await settle();
      open();
      await Promise.all(both);
      turnEnds(session);
      await settle();
      expect(all().split('use port 3118')).toHaveLength(2);
      for (const t of ['message one', 'message two']) expect(all().split(t)).toHaveLength(2);
    });

    it('the delivery fails: the message that waited takes the held one along', async () => {
      const session = await withHeld('use port 3118');
      const open = slowNode(true);
      const delivery = svc.deliverPending();
      await settle(); // on its way before the owner writes
      const message = svc.controllerSend(shop, 'are you there?', 'owner');
      await settle();
      open();
      await Promise.all([delivery, message]);
      turnEnds(session);
      await settle();
      expect(sent).toHaveLength(1);
      expect(sent[0]!.text).toMatch(/use port 3118[^]*are you there\?/);
      expect(mdb.repos.controllerPending.list(shop.id)).toEqual([]);
    });
  });
});

describe('messages at the same moment start one controller session (VM-2373)', () => {
  /** The controller sleeps after a turn, with `tokens` of its 200k window used. */
  const asleep = async (tokens: number): Promise<Run> => {
    const session = running((await svc.controllerSend(shop, 'plan the release', 'owner')).run!);
    svc.onRunEvents(session.id, [{ kind: 'text' }, { kind: 'result', ok: true }] as never);
    svc.idle(mdb.repos.runs.get(session.id) as Run, 'asleep', 'system');
    mdb.repos.runs.update(session.id, { context_tokens: tokens, context_window: 200_000 } as never);
    sent = [];
    return session;
  };
  const followUps = (...texts: string[]) =>
    Promise.all(texts.map((t) => svc.controllerSend(shop, t, 'system', [], { hold_if_unavailable: true })));
  const live = () =>
    (mdb.repos.runs.list({ project_id: shop.id }) as Run[]).filter(
      (r) => r.mode === 'controller' && ['queued', 'starting', 'running', 'idle'].includes(r.status),
    );

  it('past the context warning: the first starts the fresh session, the others are held for it', async () => {
    const old = await asleep(170_000);
    await followUps('step 1', 'step 2', 'step 3');
    expect(mdb.repos.runs.get(old.id)).toMatchObject({ status: 'stopped' });
    expect(live()).toHaveLength(1);
    expect(sent).toEqual([{ kind: 'start', run: live()[0]!.id, text: 'step 1' }]);
    expect(mdb.repos.controllerPending.list(shop.id).map((m) => m.text)).toEqual(['step 2', 'step 3']);

    // Once the session runs they go in, once.
    const fresh = running(live()[0]!);
    svc.onRunEvents(fresh.id, [{ kind: 'text' }, { kind: 'result', ok: true }] as never);
    await svc.deliverPending();
    expect(sent.slice(1)).toEqual([
      { kind: 'input', run: fresh.id, text: expect.stringMatching(/step 2[^]*step 3/) as string },
    ]);
  });

  it('control: below the warning they wake the one session', async () => {
    const old = await asleep(50_000);
    await followUps('step 1', 'step 2');
    expect(live().map((r) => r.id)).toEqual([old.id]);
    expect(sent.filter((s) => s.kind === 'start')).toEqual([]);
  });

  it('the first message has a file: a second one during its check does not start another session', async () => {
    const log = { name: 'cart.log', mime: 'text/plain', data: Buffer.from('total is wrong').toString('base64') };
    await Promise.all([svc.controllerSend(shop, 'look at this log', 'owner', [log]), followUps('follow-up fired')]);
    expect(live()).toHaveLength(1);
    expect(sent.filter((s) => s.kind === 'start')).toHaveLength(1);
    expect(mdb.repos.controllerPending.list(shop.id).map((m) => m.text)).toEqual(['follow-up fired']);
  });

  it('a refused start does not block the next message', async () => {
    const node = mdb.repos.nodes.list()[0]!.id;
    mdb.repos.nodes.update(node, { status: 'offline' } as never);
    const both = await Promise.allSettled(['one', 'two'].map((t) => svc.controllerSend(shop, t, 'owner')));
    expect(both.map((r) => r.status)).toEqual(['rejected', 'rejected']);
    mdb.repos.nodes.update(node, { status: 'ready' });
    await svc.controllerSend(shop, 'three', 'owner');
    expect(live()).toHaveLength(1);
  });
});
