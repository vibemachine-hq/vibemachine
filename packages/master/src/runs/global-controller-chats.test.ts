// Chats with the global controller (VM-2120): up to `sessions.global_controller_chats` at once, each its own chain of controller sessions; events nobody
// addressed go to the main chat, a chat's own deliveries go back to it, one more is refused, an idle chat resumes its
// own session, held messages wait per chat.
import { randomBytes } from 'node:crypto';
import { GLOBAL_CONTROLLER_CHATS, type Node, type Project, type Run } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { AccountService } from '../accounts/index.js';
import { ConfirmationService } from '../confirmations/service.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/bus.js';
import { InboxService } from '../inbox/service.js';
import { SecretVault } from '../secrets/vault.js';
import { ChatFollowUps } from './chat-follow-ups.js';
import { ChatRequests } from './chat-requests.js';
import { TaskService } from '../tasks/service.js';
import { sameControllerChat } from './dispatch.js';
import { GlobalController, globalControllerHarness } from './global-controller.js';
import { controllerChatTag } from './summary.js';
import { RunService, type RunDispatcher } from './service.js';

let mdb: MasterDatabase;
let svc: RunService;
let gc: GlobalController;
let events: EventBus;
let internal: Project;
let sent: { kind: 'start' | 'input' | 'resume' | 'stop'; run: string; text: string }[];
let nowMs: number;

beforeEach(() => {
  nowMs = Date.parse('2026-12-17T16:00:00.000Z');
  mdb = memoryDb();
  events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  const vault = new SecretVault({ repos: mdb.repos, key: randomBytes(32) });
  vault.put({ name: 'CLAUDE_A', value: 'sk-ant-oat01-abcdef' }); // secret-scan: allow (fake)
  const accounts = new AccountService({ db: mdb, repos: mdb.repos, vault, events, now: () => nowMs });
  accounts.create({ provider: 'claude', name: 'claude-a', kind: 'subscription', secret: 'CLAUDE_A' }, 'owner');
  const n: Node = mdb.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never);
  mdb.repos.nodes.recordHeartbeat(n.id, { runtimes: ['docker'] });
  mdb.repos.nodes.update(n.id, { status: 'ready' } as never);
  internal = mdb.repos.projects.create({
    slug: 'global-controller',
    name: 'Global controller',
    internal: true,
  } as never) as Project;
  sent = [];
  svc = new RunService({ db: mdb, repos: mdb.repos, accounts, events, now: () => nowMs });
  svc.setDispatcher({
    start: (r: Run, opts?: { message?: string }) => {
      sent.push({ kind: 'start', run: r.id, text: opts?.message ?? '' });
      return Promise.resolve();
    },
    stop: (r: Run) => {
      sent.push({ kind: 'stop', run: r.id, text: '' });
      return Promise.resolve(true);
    },
    input: (r: Run, text: string) => {
      sent.push({ kind: 'input', run: r.id, text });
      return Promise.resolve();
    },
    resume: (r: Run, text: string) => {
      sent.push({ kind: 'resume', run: r.id, text });
      return Promise.resolve();
    },
  } as unknown as RunDispatcher);
  gc = new GlobalController({
    repos: mdb.repos,
    projects: { create: () => Promise.reject(new Error('the internal project exists')) },
    runs: svc,
  });
});
afterEach(() => {
  svc.stopPendingDelivery();
  mdb.close();
});

/** The node confirms the session runs and its first turn ended (what dispatch would do): it takes live input. */
const running = (run: Run) => {
  const out = mdb.repos.runs.update(run.id, { status: 'running', session_ref: 'S1' } as never) as Run;
  svc.onRunEvents(run.id, [{ kind: 'result' }] as never);
  return out;
};
const idle = (run: Run) => mdb.repos.runs.update(run.id, { status: 'idle', session_ref: 'S1' } as never) as Run;
const stored = (run: Run) => mdb.repos.runs.get(run.id) as Run;

describe('global controller chats (VM-2120)', () => {
  it('two chats hold their own sessions at once; each message goes to its own chat', async () => {
    const main = running(await gc.say('plan the release', 'owner'));
    const chat = await gc.openChat({ text: 'why is node pi slow?' }, 'owner');
    expect(chat).toMatchObject({ main: false, title: 'why is node pi slow?', status: 'queued' });
    const second = running(stored({ id: chat.run_id! } as Run));
    expect(second.id).not.toBe(main.id);
    expect(main.chat_id ?? null).toBeNull();
    expect(second.chat_id).toBe(chat.id);

    // While one works the other takes its message in its own session.
    await gc.say('and the changelog?', 'owner');
    await gc.say('check its swap too', 'owner', [], { chat: chat.id });
    expect(sent.filter((s) => s.kind === 'input')).toEqual([
      { kind: 'input', run: main.id, text: 'and the changelog?' },
      { kind: 'input', run: second.id, text: 'check its swap too' },
    ]);
    expect(gc.current()?.id).toBe(main.id);
    expect(gc.current(chat.id)?.id).toBe(second.id);
    expect(gc.current('main')?.id).toBe(main.id);

    const list = gc.chats();
    expect(list.limit).toBe(10);
    expect(list.items.map((c) => [c.id, c.main, c.run_id, c.status])).toEqual([
      ['main', true, main.id, 'running'],
      [chat.id, false, second.id, 'running'],
    ]);
  });

  it('10 chats by default; the 11th is refused with the count, the limit and where to change it', async () => {
    for (let i = 0; i < 9; i++) await gc.openChat({ title: `topic ${i}` }, 'owner');
    await expect(gc.openChat({ title: 'one more' }, 'owner')).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringMatching(
        /has 10 open chats.*limit is 10\. Close one.*Settings › General › Controller chats at once.*sessions\.global_controller_chats <1-30>/,
      ),
      details: { reason: 'chat_limit', limit: 10, open: 10, setting: 'sessions.global_controller_chats' },
    });
    expect(gc.chats().items).toHaveLength(10);
    // Nothing started for the empty chats: their first message starts them.
    expect(sent).toEqual([]);

    // Closing one makes room again.
    await gc.closeChat(gc.chats().items[1]!.id, 'owner');
    await expect(gc.openChat({ title: 'one more' }, 'owner')).resolves.toMatchObject({ title: 'one more' });
  });

  it('the setting applies at once; lowering it closes no chat, new ones wait for the count (VM-3181)', async () => {
    const limit = (n: number) => mdb.repos.config.put({ sessions: { global_controller_chats: n } } as never);
    limit(30);
    for (let i = 0; i < 29; i++) await gc.openChat({ title: `topic ${i}` }, 'owner');
    await expect(gc.openChat({}, 'owner')).rejects.toMatchObject({ details: { limit: 30, open: 30 } });
    limit(3);
    expect(gc.chats()).toMatchObject({ limit: 3, items: { length: 30 } });
    const open = gc.chats().items.slice(1);
    await expect(gc.say('still here', 'owner', [], { chat: open[28]!.id })).resolves.toMatchObject({
      chat_id: open[28]!.id,
    });
    for (const c of open.slice(0, 27)) await gc.closeChat(c.id, 'owner');
    await expect(gc.openChat({}, 'owner')).rejects.toMatchObject({ details: { limit: 3, open: 3 } });
    await gc.closeChat(open[27]!.id, 'owner');
    await expect(gc.openChat({ title: 'fits' }, 'owner')).resolves.toMatchObject({ title: 'fits' });
  });

  it('the prompt names the configured number', () => {
    expect(globalControllerHarness(30)).toContain('in up to 30 chats at once.');
    expect(globalControllerHarness(1)).toContain('in up to 1 chat at once.');
  });

  describe('a node without room for another session (VM-3181)', () => {
    /** The node's memory; `free` below the placement's needs refuses another session. */
    const ram = (free_mb: number) =>
      mdb.repos.nodes.recordHeartbeat(mdb.repos.nodes.list()[0]!.id, {
        at: new Date(nowMs).toISOString(),
        runtimes: ['docker'],
        ram: { total_mb: 8000, free_mb },
      } as never);

    it('a sleeping chat stays asleep with the reason, and wakes with its message once there is room', async () => {
      ram(7000);
      running(await gc.say('hello', 'owner'));
      const chat = await gc.openChat({ text: 'side topic' }, 'owner');
      const side = idle(stored({ id: chat.run_id! } as Run));
      sent = [];
      ram(1100);
      const out = await gc.say('back to it', 'owner', [], { chat: chat.id });
      expect(out).toMatchObject({ id: side.id, status: 'idle' });
      expect(sent).toEqual([]);
      const item = gc.chats().items[1]!;
      expect(item.status).toBe('idle');
      expect(item.waiting).toMatch(/node pi has no room for another chat session: .*memory/);
      expect(svc.controllerPending(internal, chat.id).items.map((m) => m.text)).toEqual(['back to it']);
      // A retry without room keeps it once.
      await svc.deliverPending();
      expect(svc.controllerPending(internal, chat.id).items).toHaveLength(1);

      ram(7000);
      await svc.deliverPending();
      expect(sent).toMatchObject([{ kind: 'resume', run: side.id, text: expect.stringContaining('back to it') }]);
      expect(gc.chats().items[1]!.waiting).toBeNull();
    });

    it.each(['run.ended', 'run.idle', 'node.updated', 'node.heartbeat'])(
      'a waiting message goes in on %s, not at the next retry (VM-3200)',
      async (type) => {
        svc.startPendingDelivery();
        ram(7000);
        running(await gc.say('hello', 'owner'));
        ram(1100);
        const chat = await gc.openChat({ text: 'side topic' }, 'owner');
        expect(chat.run_id).toBeNull();
        sent = [];
        const event = () => events.publish({ type, actor: 'system', summary: type, data: {} } as never);
        // No room yet: it keeps waiting, once.
        event();
        await svc.deliverPending();
        expect(svc.controllerPending(internal, chat.id).items).toHaveLength(1);
        nowMs += 60_000;
        ram(7000);
        event();
        await vi.waitFor(() =>
          expect(sent).toMatchObject([{ kind: 'start', text: expect.stringContaining('side topic') }]),
        );
        expect(svc.controllerPending(internal, chat.id).items).toEqual([]);
      },
    );

    it('the only chat awake always wakes', async () => {
      ram(7000);
      const main = idle(await gc.say('hello', 'owner'));
      ram(1100);
      await gc.say('are you there?', 'owner');
      expect(sent.at(-1)).toMatchObject({ kind: 'resume', run: main.id });
    });

    it('a new chat opens and its first message waits; one with files is refused and keeps them', async () => {
      ram(7000);
      running(await gc.say('hello', 'owner'));
      for (const free of [1100, 300]) {
        ram(free);
        const chat = await gc.openChat({ text: `topic at ${free}` }, 'owner');
        expect(chat).toMatchObject({
          run_id: null,
          status: null,
          waiting: expect.stringMatching(/pi: .*(memory|RAM)/),
        });
      }
      const side = gc.chats().items[1]!;
      const file = { name: 'a.txt', mime: 'text/plain', data: 'YQ==' } as never;
      await expect(gc.say('see this', 'owner', [file], { chat: side.id })).rejects.toMatchObject({
        details: { reason: 'no_placement' },
      });
      expect(svc.controllerPending(internal, side.id).items).toHaveLength(1);
    });
  });

  it('events without an addressee go to the main chat; a chat’s deliveries go back to that chat', async () => {
    const main = running(await gc.say('hello', 'owner'));
    const chat = await gc.openChat({ text: 'side topic' }, 'owner');
    const side = running(stored({ id: chat.run_id! } as Run));
    sent = [];

    // An inbox card / health item / notice: no chat named.
    await gc.say('[inbox] New card: approve the node update', 'system', [], { hold_if_unavailable: true });
    // A chat request's answer or a fired follow-up of the side chat's session: through its run.
    await svc.controllerInput(side, 'Answer to your questions: a', 'owner');
    expect(sent).toEqual([
      { kind: 'input', run: main.id, text: '[inbox] New card: approve the node update' },
      { kind: 'input', run: side.id, text: 'Answer to your questions: a' },
    ]);

    // The side session ended meanwhile (refreshed): the follow-up starts that chat's next session, not the main one.
    svc.end(side, 'stopped', 'refreshed (by owner)', 'owner');
    const next = await gc.say('Follow-up: the job finished', 'system', [], {
      chat: chat.id,
      orMain: true,
      hold_if_unavailable: true,
    });
    expect(next.id).not.toBe(main.id);
    expect(next.chat_id).toBe(chat.id);
  });

  it('a closed chat ends its session; its late deliveries go to the main chat; the owner gets 404', async () => {
    const main = running(await gc.say('hello', 'owner'));
    const chat = await gc.openChat({ text: 'side topic' }, 'owner');
    const side = running(stored({ id: chat.run_id! } as Run));
    await expect(gc.closeChat('main', 'owner')).rejects.toMatchObject({
      statusCode: 409,
      details: { reason: 'main_chat' },
    });

    const closed = await gc.closeChat(chat.id, 'owner');
    expect(closed).toMatchObject({ id: chat.id, run_id: null });
    expect(stored(side).reason).toMatch(/^refreshed \(by owner\)/);
    expect(gc.chats().items.map((c) => c.id)).toEqual(['main']);

    await expect(gc.say('more', 'owner', [], { chat: chat.id })).rejects.toMatchObject({
      statusCode: 404,
      details: { reason: 'chat_not_found' },
    });
    sent = [];
    const to = await gc.say('Follow-up fired', 'system', [], { chat: chat.id, orMain: true });
    expect(to.id).toBe(main.id);
    expect(sent).toEqual([{ kind: 'input', run: main.id, text: 'Follow-up fired' }]);
  });

  it('an idle chat sleeps and resumes its own session on the next message', async () => {
    running(await gc.say('hello', 'owner'));
    const chat = await gc.openChat({ text: 'side topic' }, 'owner');
    const side = idle(stored({ id: chat.run_id! } as Run));
    sent = [];
    const out = await gc.say('back to it', 'owner', [], { chat: chat.id });
    expect(out.id).toBe(side.id);
    expect(sent).toEqual([{ kind: 'resume', run: side.id, text: 'back to it' }]);
  });

  it('messages held for the usage limit wait per chat and go back to their own chat', async () => {
    const main = running(await gc.say('hello', 'owner'));
    const chat = await gc.openChat({ text: 'side topic' }, 'owner');
    const side = running(stored({ id: chat.run_id! } as Run));
    const a = mdb.repos.accounts.getByName('claude-a')!;
    mdb.repos.accounts.update(a.id, { state: 'limited', limited_until: '2026-12-17T17:00:00.000Z' } as never);

    await gc.say('main question', 'owner');
    await gc.say('side question', 'owner', [], { chat: chat.id });
    expect(svc.controllerPending(internal).items.map((m) => m.text)).toEqual(['main question']);
    expect(svc.controllerPending(internal, chat.id).items.map((m) => m.text)).toEqual(['side question']);

    mdb.repos.accounts.update(a.id, { state: 'ok', limited_until: null } as never);
    sent = [];
    expect(await svc.deliverPending()).toBe(2);
    // Each chat's held message goes into its own session, not the other's.
    const to = (run: Run) =>
      sent
        .filter((m) => m.run === run.id)
        .map((m) => m.text)
        .join('\n');
    expect(to(main)).toMatch(/main question$/);
    expect(to(main)).not.toMatch(/side question/);
    expect(to(side)).toMatch(/side question$/);
    expect(to(side)).not.toMatch(/main question/);
    expect(mdb.repos.controllerPending.list(internal.id)).toEqual([]);
  });

  describe('a new chat whose first message is refused (VM-2397)', () => {
    const nodeIs = (status: string) => mdb.repos.nodes.update(mdb.repos.nodes.list()[0]!.id, { status } as never);
    const tryOpen = () =>
      gc.openChat({ text: 'why is the shop slow?' }, 'owner').then(
        () => 'opened',
        (err: { details?: { reason?: string }; message: string }) => err.details?.reason ?? err.message,
      );

    it('leaves no chat behind: every try gets the real reason, and it opens once the node is back', async () => {
      nodeIs('offline');
      for (let i = 0; i < GLOBAL_CONTROLLER_CHATS.default; i++) expect(await tryOpen()).toBe('no_placement');
      expect(gc.chats().items.map((c) => c.id)).toEqual(['main']);
      nodeIs('ready');
      expect(await tryOpen()).toBe('opened');
      expect(gc.chats().items).toHaveLength(2);
    });

    it('stays when another message was held in it meanwhile', async () => {
      nodeIs('offline');
      const say = gc.say.bind(gc);
      let id = '';
      vi.spyOn(gc, 'say').mockImplementationOnce(async (text, actor, files, opts) => {
        id = opts!.chat!;
        await say('a notice', 'system', [], { chat: id, hold_if_unavailable: true }).catch(() => undefined);
        return say(text, actor, files, opts);
      });
      expect(await tryOpen()).toBe('no_placement');
      expect(gc.chats().items.map((c) => c.id)).toEqual(['main', id]);
    });

    it('opens at the usage limit: the message waits in it and starts one session after the reset', async () => {
      const a = mdb.repos.accounts.getByName('claude-a')!;
      mdb.repos.accounts.update(a.id, { state: 'limited', limited_until: '2026-12-17T17:00:00.000Z' } as never);
      const chat = await gc.openChat({ text: 'why is the shop slow?' }, 'owner');
      expect(chat).toMatchObject({ title: 'why is the shop slow?', run_id: null, status: null });
      expect(svc.controllerPending(internal, chat.id).items.map((m) => m.text)).toEqual(['why is the shop slow?']);
      nowMs = Date.parse('2026-12-17T17:01:00.000Z');
      mdb.repos.accounts.update(a.id, { state: 'ok', limited_until: null } as never);
      await svc.deliverPending();
      expect(sent.filter((s) => s.kind === 'start' && s.text.includes('why is the shop slow?'))).toHaveLength(1);
      expect(gc.current(chat.id)).not.toBeNull();
    });
  });

  it('refresh and compact act on one chat', async () => {
    const main = running(await gc.say('hello', 'owner'));
    const chat = await gc.openChat({ text: 'side topic' }, 'owner');
    const side = running(stored({ id: chat.run_id! } as Run));
    await gc.refresh('owner', chat.id);
    expect(stored(side).reason).toMatch(/^refreshed/);
    expect(stored(main).reason).toBeNull();
    // Its node confirms the stop: the chat has no session until its next message.
    svc.end(stored(side), 'stopped', stored(side).reason!, 'system');
    expect(gc.current(chat.id)).toBeNull();
    expect(gc.chats().items[1]).toMatchObject({ id: chat.id, run_id: null, last_run_id: side.id });
    await expect(gc.compact('owner', undefined, chat.id)).rejects.toMatchObject({ statusCode: 404 });
    await gc.compact('owner');
    expect(sent.at(-1)).toEqual({ kind: 'input', run: main.id, text: '/compact' });
  });
});

describe('rename, make main, state and activity (VM-2117)', () => {
  it('renames a chat and the main chat', async () => {
    const chat = await gc.openChat({ title: 'side' }, 'owner');
    expect(gc.patchChat(chat.id, { title: 'Node pi' }, 'owner')).toMatchObject({ id: chat.id, title: 'Node pi' });
    expect(gc.patchChat('main', { title: 'Inbox and releases' }, 'owner')).toMatchObject({
      id: 'main',
      main: true,
      title: 'Inbox and releases',
    });
    // The main chat's title row is not one of the open chats: it takes no slot of the limit.
    expect(gc.chats().items.map((c) => [c.id, c.title])).toEqual([
      ['main', 'Inbox and releases'],
      [chat.id, 'Node pi'],
    ]);
    expect(() => gc.patchChat('01UNKNOWN', { title: 'x' }, 'owner')).toThrow(/no open chat/);
  });

  it('making a chat main swaps its sessions with the main chat; events land in it; the old main can be closed', async () => {
    const main = running(await gc.say('hello', 'owner'));
    const chat = await gc.openChat({ text: 'side topic' }, 'owner');
    const side = running(stored({ id: chat.run_id! } as Run));
    gc.patchChat('main', { title: 'Releases' }, 'owner');

    const now = gc.patchChat(chat.id, { main: true }, 'owner');
    expect(now).toMatchObject({ id: 'main', main: true, title: 'side topic', run_id: side.id });
    expect(gc.chats().items.map((c) => [c.id, c.title, c.run_id])).toEqual([
      ['main', 'side topic', side.id],
      [chat.id, 'Releases', main.id],
    ]);
    expect(stored(side).chat_id ?? null).toBeNull();
    expect(stored(main).chat_id).toBe(chat.id);

    // An inbox card now lands in the new main chat's session.
    sent = [];
    await gc.say('[inbox] New card', 'system', [], { hold_if_unavailable: true });
    expect(sent).toEqual([{ kind: 'input', run: side.id, text: '[inbox] New card' }]);
    // The former main chat is an ordinary chat now: it can be closed.
    await expect(gc.closeChat(chat.id, 'owner')).resolves.toMatchObject({ id: chat.id, title: 'Releases' });
    expect(gc.chats().items.map((c) => c.id)).toEqual(['main']);
    // Making the main chat main is a no-op.
    expect(gc.patchChat('main', { main: true }, 'owner')).toMatchObject({ id: 'main', run_id: side.id });
  });

  it('a summary follows its session when the main chat moves', () => {
    const side = { mode: 'controller' as const, chat_id: 'C1' };
    const main = { mode: 'controller' as const, chat_id: null };
    // R1 was summarised in chat C1, which became the main chat since: its session's chat decides.
    const chatOf = (id: string) => (id === 'R1' ? null : undefined);
    expect(sameControllerChat(main, ['run:r1', 'controller', 'chat:C1'], chatOf)).toBe(true);
    expect(sameControllerChat(side, ['run:r1', 'controller', 'chat:C1'], chatOf)).toBe(false);
    // An unknown session: the tag decides.
    expect(sameControllerChat(side, ['run:r2', 'controller', 'chat:C1'], chatOf)).toBe(true);
  });

  it('lists each chat as working while its session is in a turn, with its latest activity', async () => {
    const main = await gc.say('hello', 'owner');
    expect(gc.chats().items[0]).toMatchObject({ status: 'queued', working: false });
    running(main);
    nowMs += 60_000;
    await gc.say('next question', 'owner');
    const item = gc.chats().items[0]!;
    expect(item).toMatchObject({ status: 'running', working: true });
    expect(item.last_activity_at! >= stored(main).created_at).toBe(true);
    expect(gc.chats().items[0]!.last_activity_at).toBe(mdb.repos.events.list({ run_id: main.id, limit: 1 })[0]!.ts);
  });
});

describe('a chat starts from its own refresh summary (VM-2120)', () => {
  it('matches the chat tag; the main chat takes only summaries without one', () => {
    const side = { mode: 'controller' as const, chat_id: 'C1' };
    const main = { mode: 'controller' as const, chat_id: null };
    expect(controllerChatTag('C1')).toBe('chat:C1');
    expect(sameControllerChat(side, ['run:R1', 'controller', 'chat:C1'])).toBe(true);
    expect(sameControllerChat(side, ['run:R1', 'controller', 'chat:C2'])).toBe(false);
    expect(sameControllerChat(side, ['run:R1', 'controller'])).toBe(false);
    expect(sameControllerChat(main, ['run:R1', 'controller'])).toBe(true);
    expect(sameControllerChat(main, ['run:R1', 'controller', 'chat:C1'])).toBe(false);
    expect(sameControllerChat({ mode: 'dev', chat_id: null }, ['chat:C1'])).toBe(true);
  });
});

describe('the outcome of a call the owner approved, with two chats open (VM-2362)', () => {
  let confirmations: ConfirmationService;
  let main: Run;
  let other: Run;
  let chat: string;
  beforeEach(async () => {
    const inbox = new InboxService({ db: mdb, tasks: new TaskService({ db: mdb }), now: () => nowMs });
    confirmations = new ConfirmationService({ repos: mdb.repos, inbox, now: () => nowMs });
    svc.setControllerNotes((actor, c) => confirmations.takeNotes(actor, c));
    main = running(await gc.say('archive the shop project', 'owner'));
    const opened = await gc.openChat({ text: 'why is node pi slow?' }, 'owner');
    chat = opened.id;
    other = running(stored({ id: opened.run_id! } as Run));
  });

  /** A destructive call of the session `run`, approved by the owner and executed by the master (VM-1035). */
  const approvedCall = (run: Run): string => {
    const item = mdb.repos.inbox.create({
      type: 'approval',
      title: 'Confirm: archive project shop',
      project_id: null,
      created_by: 'controller:global',
      gate: 'confirm',
      options: [],
    } as never);
    mdb.repos.confirmations.create({
      inbox_item_id: item.id,
      operation_id: 'archiveProject',
      fingerprint: `call-of-${run.id}`,
      actor: 'controller:global',
      request: { method: 'POST', url: '/api/v1/projects/shop/archive', run_id: run.id } as never,
    });
    mdb.repos.confirmations.update(item.id, { state: 'done', result: { status: 200, body: { ok: true } } } as never);
    sent = [];
    return item.id;
  };
  const told = () => {
    const of = (run: Run) => sent.filter((s) => s.run === run.id && s.text.includes('Outcomes of your calls')).length;
    return { main: of(main), other: of(other) };
  };

  it('goes to the chat that made the call, whichever chat the owner writes in first', async () => {
    approvedCall(main);
    await gc.say('check its swap too', 'owner', [], { chat });
    expect(told()).toEqual({ main: 0, other: 0 });
    await gc.say('and now the changelog', 'owner');
    expect(told()).toEqual({ main: 1, other: 0 });

    // Both turns ended: they take live input again.
    running(main);
    running(other);
    approvedCall(other);
    await gc.say('anything else?', 'owner');
    expect(told()).toEqual({ main: 0, other: 0 });
    await gc.say('done?', 'owner', [], { chat });
    expect(told()).toEqual({ main: 0, other: 1 });
  });

  it('of a closed chat goes to the main chat', async () => {
    approvedCall(other);
    await gc.closeChat(chat, 'owner');
    await gc.say('and now the changelog', 'owner');
    expect(told()).toEqual({ main: 1, other: 0 });
  });

  it('read by another chat it is still delivered to its own; read by its own session it is not repeated', async () => {
    const grant = { kind: 'controller' as const, project: null };
    const first = approvedCall(main);
    expect(await confirmations.view(first, grant, 0, other.id)).toMatchObject({ state: 'done' });
    await gc.say('and now the changelog', 'owner');
    expect(told()).toEqual({ main: 1, other: 0 });

    await confirmations.view(approvedCall(main), grant, 0, main.id);
    await gc.say('thanks', 'owner');
    expect(told()).toEqual({ main: 0, other: 0 });
  });
});

// Found by the core bug hunt VM-2222: the list went by project, so each chat showed the other chats' requests too.
describe('the requests a chat lists (VM-2374)', () => {
  const OWNER = { kind: 'owner' } as never;
  let requests: ChatRequests;
  beforeEach(() => {
    requests = new ChatRequests({
      repos: mdb.repos,
      followUps: new ChatFollowUps({ repos: mdb.repos, now: () => nowMs }),
      now: () => nowMs,
      deliver: (r: Run) => Promise.resolve(r),
    } as never);
  });

  const followUp = (run: Run, title: string) =>
    requests.create(
      run.id,
      {
        kind: 'follow_up',
        spec: { title, instruction: title, when: { on: 'time', at: '2026-12-18T18:00:00.000Z' } },
      } as never,
      OWNER,
      'controller:global',
    );
  const ask = (run: Run, title: string) =>
    requests.create(run.id, { kind: 'text', spec: { title } } as never, OWNER, 'controller:global');
  const titles = (run: Run) => requests.list(run.id, OWNER).items.map((r) => (r.spec as { title: string }).title);
  const followUps = (run: Run) => requests.listFollowUps(run.id, OWNER).items.map((r) => r.title);
  const twoChats = async () => {
    const main = running(await gc.say('plan the release', 'owner'));
    const chat = await gc.openChat({ text: 'why is node pi slow?' }, 'owner');
    return { main, chat, side: running(stored({ id: chat.run_id! } as Run)) };
  };
  /** The chat's session is refreshed; its next one. */
  const refreshed = async (run: Run, chat?: string) => {
    svc.end(stored(run), 'stopped', 'refreshed (by owner)', 'owner');
    return running(await gc.say('go on', 'owner', [], chat ? { chat } : {}));
  };

  it('a chat does not list the follow-ups of another chat', async () => {
    const { main, side } = await twoChats();
    followUp(main, 'check the release');
    followUp(side, 'look at the swap again');
    expect([titles(main), titles(side)]).toEqual([['check the release'], ['look at the swap again']]);
    expect([followUps(main), followUps(side)]).toEqual([['check the release'], ['look at the swap again']]);
    // `--all` still shows every chat's.
    expect(requests.listFollowUps(main.id, OWNER, true).items.map((r) => r.title)).toEqual([
      'check the release',
      'look at the swap again',
    ]);
  });

  it('the waiting requests of an ended session are listed by the next session of its chat only', async () => {
    const { main, chat, side } = await twoChats();
    followUp(main, 'check the release');
    ask(main, 'which version?');
    followUp(side, 'look at the swap again');
    ask(side, 'restart node pi?');
    const nextMain = await refreshed(main);
    const nextSide = await refreshed(side, chat.id);
    expect([nextMain.id, nextSide.id]).not.toEqual([main.id, side.id]);
    expect(titles(nextMain).sort()).toEqual(['check the release', 'which version?']);
    expect(titles(nextSide).sort()).toEqual(['look at the swap again', 'restart node pi?']);
  });

  it('the main chat lists the waiting requests of a closed chat, whose answers go there; other chats do not', async () => {
    const { main, chat, side } = await twoChats();
    const third = running(stored({ id: (await gc.openChat({ text: 'third topic' }, 'owner')).run_id! } as Run));
    followUp(side, 'look at the swap again');
    ask(side, 'restart node pi?');
    await gc.closeChat(chat.id, 'owner');
    svc.end(stored(side), 'stopped', stored(side).reason!, 'system');
    expect(titles(main).sort()).toEqual(['look at the swap again', 'restart node pi?']);
    expect(titles(third)).toEqual([]);
  });
});
