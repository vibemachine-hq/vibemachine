/**
 * VM-3158: the owner's answer to a chat request is its own event — into the working turn, alone, exactly once over a
 * master restart, a usage limit and a lost session, and followed on its request (waiting, delivered, read).
 */
import { randomBytes } from 'node:crypto';
import type { ChatRequest, Node, Project, Run } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AccountService } from '../accounts/index.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/bus.js';
import { HttpError } from '../errors.js';
import { ChatRequests } from './chat-requests.js';
import { RunService, type RunDispatcher } from './service.js';
import { SecretVault } from '../secrets/vault.js';
import { memoryDb } from '../../test/db.js';

const RESET = '2026-12-31T17:00:00.000Z';
interface Sent {
  kind: 'start' | 'input' | 'resume';
  run: string;
  text: string;
  id: string | undefined;
}
let nowMs: number;
let mdb: MasterDatabase;
let accounts: AccountService;
let events: EventBus;
let svc: RunService;
let requests: ChatRequests;
let shop: Project;
let sent: Sent[];
/** What the node says to the next send. */
let refuse: HttpError | null;

/** A master process on the database: a second one is the master after a restart. */
function master(): void {
  svc = new RunService({ db: mdb, repos: mdb.repos, accounts, events, now: () => nowMs });
  const took = (kind: Sent['kind'], r: Run, text: string, id?: string) => {
    if (refuse) {
      const err = refuse;
      refuse = null;
      throw err;
    }
    sent.push({ kind, run: r.id, text, id });
  };
  svc.setDispatcher({
    start: async (r: Run, o?: { message?: string; message_id?: string }) => {
      took('start', r, o?.message ?? '', o?.message_id);
      mdb.repos.runs.update(r.id, { status: 'starting' });
    },
    stop: async () => true,
    input: async (r: Run, text: string, _files: unknown, id?: string) => took('input', r, text, id),
    takeover: async () => true,
    resume: async (r: Run, text: string, _files: unknown, _from: unknown, id?: string) => took('resume', r, text, id),
  } as unknown as RunDispatcher);
  const runs = svc;
  requests = new ChatRequests({
    repos: mdb.repos,
    events,
    now: () => nowMs,
    // As app.ts wires it.
    deliver: (run, project, text, actor, files = [], link, id) =>
      runs.sendAnswer(run, project, text, actor, files, { ...link!, message_id: id! }, null),
  });
  svc.setAnswers(requests.answers);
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
  refuse = null;
  master();
});
afterEach(() => {
  svc.stopPendingDelivery();
  mdb.close();
});

const settle = () => new Promise((r) => setTimeout(r, 20));
const stored = (id: string) => mdb.repos.runs.get(id) as Run;
const request = (id: string) => mdb.repos.chatRequests.get(id)!;
const ev = (run: Run, ...list: object[]) => svc.onRunEvents(run.id, list as never);
const working = { kind: 'text' };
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

const ask = (run: Run, title = 'Which region?'): ChatRequest =>
  requests.create(run.id, { kind: 'text', spec: { title } } as never, undefined, `controller:${shop.id}`);
const answer = (req: ChatRequest, text = 'eu-west') => requests.answer(req.id, { text }, 'owner');

async function limitTurn(run: Run): Promise<void> {
  const limit = { kind: 'limit', scope: 'five_hour', resetAt: RESET, message: "You've hit your session limit" };
  accounts.observe(stored(run.id), limit as never);
  ev(run, limit, { kind: 'result', ok: false });
  await settle();
}

describe('an answer to a working session', () => {
  it('goes into the running turn at once and alone; the owner texts still go in together at its end', async () => {
    const run = await session();
    await svc.controllerSend(shop, 'build it', 'owner');
    ev(run, working);
    const [a, b] = [ask(run), ask(run, 'Which name?')];
    await svc.controllerSend(shop, 'and tell me the size', 'owner');
    await svc.controllerSend(shop, 'in megabytes', 'owner');
    expect(sent).toHaveLength(1);
    expect(await answer(a)).toMatchObject({ state: 'answered', delivery: 'delivered', delivered_to: run.id });
    await answer(b, 'shop');
    expect(sent.slice(1).map((s) => [s.kind, s.text.split('\n')[0]])).toEqual([
      ['input', `[chat request ${a.id} answered] Which region? → eu-west`],
      ['input', `[chat request ${b.id} answered] Which name? → shop`],
    ]);
    for (const s of sent.slice(1)) expect(s.text).not.toMatch(/megabytes|\n---\n/);
    ev(run, done);
    await settle();
    expect(sent.slice(3).map((s) => s.text)).toEqual(['and tell me the size\n\n---\n\nin megabytes']);
  });

  it('is read once the session went on after it, not when it only took it', async () => {
    const run = await session();
    await svc.controllerSend(shop, 'build it', 'owner');
    const req = ask(run);
    await answer(req);
    ev(run, working);
    expect(request(req.id).delivery).toBe('delivered');
    ev(run, { kind: 'input_read', id: sent.at(-1)!.id });
    expect(request(req.id).delivery).toBe('delivered');
    ev(run, { kind: 'tool' });
    expect(request(req.id)).toMatchObject({ delivery: 'read', read_at: expect.any(String) });
  });

  it('a session that does not report what it takes: read with the second good turn, or when it sleeps', async () => {
    const run = await session();
    await svc.controllerSend(shop, 'build it', 'owner');
    const [a, b] = [ask(run), ask(run, 'Which name?')];
    await answer(a);
    ev(run, working, done);
    expect(request(a.id).delivery).toBe('delivered');
    ev(run, working, done);
    expect(request(a.id).delivery).toBe('read');
    ev(run, working);
    await answer(b, 'shop');
    svc.idle(stored(run.id), 'idle', 'node:pi');
    expect(request(b.id).delivery).toBe('read');
  });

  it('dismissed: told the same way', async () => {
    const run = await session();
    await svc.controllerSend(shop, 'build it', 'owner');
    const req = ask(run);
    expect(await requests.cancel(req.id, 'not now', undefined, 'owner')).toMatchObject({ delivery: 'delivered' });
    expect(sent.at(-1)!.text).toBe(
      `[chat request ${req.id} dismissed] Which region? — the owner dismissed it: not now`,
    );
  });

  it('refused by the session: the request waits for the owner again', async () => {
    const run = await session();
    const req = ask(run);
    refuse = new HttpError(409, 'conflict', 'the run is stopping');
    await expect(answer(req)).rejects.toThrow('the run is stopping');
    expect(request(req.id)).toMatchObject({ state: 'pending', answer: null, delivery: null });
    expect((await answer(req)).delivery).toBe('delivered');
  });
});

describe('an answer to a session that does not run', () => {
  it('asleep: it wakes it alone, before owner texts that wait', async () => {
    const run = await session();
    svc.idle(run, 'idle', 'node:pi');
    const req = ask(stored(run.id));
    await answer(req);
    expect(sent).toMatchObject([{ kind: 'resume', run: run.id, id: expect.any(String) }]);
    expect(request(req.id).delivery).toBe('delivered');
    runs(run);
    ev(run, working, done);
    expect(request(req.id).delivery).toBe('read');
  });

  it('starting: it waits and goes into the first turn', async () => {
    const out = await svc.controllerSend(shop, 'plan the release', 'owner');
    const req = ask(out.run!);
    expect((await answer(req)).delivery).toBe('waiting');
    expect(sent).toHaveLength(1);
    ev(runs(out.run!), working);
    await settle();
    expect(sent.at(-1)).toMatchObject({ kind: 'input', text: expect.stringContaining('eu-west') });
    expect(request(req.id).delivery).toBe('delivered');
  });

  it('a wake-up that fails on the node: it waits, and wakes the session later', async () => {
    const run = await session();
    svc.idle(run, 'idle', 'node:pi');
    const req = ask(stored(run.id));
    await answer(req);
    svc.idle(stored(run.id), 'no disk', 'node:pi', { wake: 'failed' });
    await settle();
    expect(request(req.id).delivery).toBe('waiting');
    expect(sent).toHaveLength(1);
    nowMs += 6 * 60_000;
    await requests.answers.sweep();
    expect(sent.map((s) => s.kind)).toEqual(['resume', 'resume']);
    expect(request(req.id).delivery).toBe('delivered');
  });

  it.each(['failed', 'interrupted'] as const)(
    'also when the master restarted during the wake-up: %s (VM-3174)',
    async (wake) => {
      const run = await session();
      svc.idle(run, 'idle', 'node:pi');
      const req = ask(stored(run.id));
      await answer(req);
      expect(request(req.id).delivery).toBe('delivered');
      master();
      svc.idle(stored(run.id), 'did not wake', 'node:pi', { wake });
      await settle();
      await requests.answers.sweep();
      expect(request(req.id).delivery).toBe('waiting');
      expect(sent).toHaveLength(1);
      nowMs += 6 * 60_000;
      await requests.answers.sweep();
      expect(sent.map((s) => s.kind)).toEqual(['resume', 'resume']);
      // The same id: the CLI runs it once.
      expect(sent[1]!.id).toBe(sent[0]!.id);
      expect(request(req.id).delivery).toBe('delivered');
      ev(runs(run), { kind: 'input_read', id: sent[1]!.id }, working, done);
      expect(request(req.id).delivery).toBe('read');
      nowMs += 60 * 60_000;
      await requests.answers.sweep();
      expect(sent).toHaveLength(2);
    },
  );
});

describe('exactly once', () => {
  it('a master restart: an answer that waited is sent, one that was delivered is not', async () => {
    const run = await session();
    const [a, b] = [ask(run), ask(run, 'Which name?')];
    await answer(a);
    refuse = new HttpError(504, 'unavailable', 'the node did not answer in time', { reason: 'node_timeout' });
    // Not known whether the session has it: it stays answered and goes again with the same id, which the CLI runs once.
    expect((await answer(b, 'shop')).delivery).toBe('waiting');
    const id = mdb.repos.chatRequests.listOnTheirWay().find((r) => r.id === b.id)!.message_id;
    sent.length = 0;
    master();
    await requests.answers.sweep();
    expect(sent.map((s) => [s.kind, s.id])).toEqual([['input', id]]);
    ev(run, { kind: 'input_read', id }, working);
    expect(request(b.id).delivery).toBe('read');
    await requests.answers.sweep();
    expect(sent).toHaveLength(1);
  });

  it('a usage limit before the session read it: sent again after the reset, as a new message', async () => {
    const run = await session();
    const req = ask(run);
    await answer(req);
    const first = sent.at(-1)!.id;
    ev(run, { kind: 'input_read', id: first });
    await limitTurn(run);
    expect(request(req.id).delivery).toBe('waiting');
    await requests.answers.sweep();
    expect(sent).toHaveLength(1);
    expect(mdb.repos.controllerPending.list(shop.id)).toEqual([]);
    nowMs = Date.parse(RESET) + 60_000;
    await requests.answers.sweep();
    expect(sent).toHaveLength(2);
    expect(sent[1]!.text).toContain('Sent again');
    expect(sent[1]!.id).not.toBe(first);
    ev(run, { kind: 'input_read', id: sent[1]!.id }, working, done);
    await requests.answers.sweep();
    expect(sent).toHaveLength(2);
    expect(request(req.id).delivery).toBe('read');
  });

  it('a usage limit after it read it: not sent again, the session is told to go on', async () => {
    const run = await session();
    const req = ask(run);
    await answer(req);
    ev(run, { kind: 'input_read', id: sent.at(-1)!.id }, working);
    await limitTurn(run);
    expect(request(req.id).delivery).toBe('read');
    expect(mdb.repos.controllerPending.list(shop.id).map((m) => m.text)).toEqual([
      expect.stringMatching(/^You read the owner's answer .*Go on with it/s),
    ]);
  });

  it('a lost session: the next one gets it, with what was asked', async () => {
    const run = await session();
    const req = ask(run);
    await answer(req);
    svc.end(stored(run.id), 'lost', 'the node is gone', 'system');
    await settle();
    expect(sent.map((s) => s.kind)).toEqual(['input', 'start']);
    expect(sent[1]!.text).toContain('eu-west');
    expect(sent[1]!.text).toContain('An earlier controller session');
    const fresh = svc.controllerOf(shop)!;
    expect(request(req.id)).toMatchObject({ delivery: 'delivered', delivered_to: fresh.id });
    ev(runs(fresh, 'S2'), { kind: 'input_read', id: sent[1]!.id }, working, done);
    svc.end(stored(fresh.id), 'stopped', 'stopped', 'owner');
    await settle();
    expect(sent).toHaveLength(2);
  });

  it('the provider lost the conversation it woke: the fresh session opens with it, once', async () => {
    const run = await session();
    svc.idle(run, 'idle', 'node:pi');
    const req = ask(stored(run.id));
    await answer(req);
    ev(run, { kind: 'error', reason: 'resume_not_found' });
    svc.end(stored(run.id), 'failed', 'No conversation found', 'node:pi');
    await settle();
    await requests.answers.sweep();
    expect(sent.map((s) => s.kind)).toEqual(['resume', 'start']);
    ev(runs(svc.controllerOf(shop)!, 'S2'), { kind: 'input_read', id: sent[1]!.id }, working);
    expect(request(req.id).delivery).toBe('read');
  });

  it('the session fetched the answer itself: nothing is sent', async () => {
    const out = await svc.controllerSend(shop, 'plan the release', 'owner');
    const req = ask(out.run!);
    await answer(req);
    expect(requests.get(req.id, undefined, out.run!.id)).toMatchObject({ state: 'answered', delivery: 'read' });
    ev(runs(out.run!), working);
    await settle();
    expect(sent).toHaveLength(1);
  });

  it('the session polls for the answer (--wait): it gets time to fetch it before a message goes out', async () => {
    const run = await session();
    const req = ask(run);
    requests.get(req.id, undefined, run.id);
    expect((await answer(req)).delivery).toBe('waiting');
    expect(requests.get(req.id, undefined, run.id).delivery).toBe('read');
    expect(sent).toEqual([]);
  });
});

it('the session reports what came of an answer on its request', async () => {
  const run = await session();
  const req = ask(run);
  await answer(req);
  expect(sent.at(-1)!.text).toContain(`vibem chat result ${req.id} result applied`);
  const out = requests.results(req.id, [{ item: 'result', status: 'applied', note: 'moved' }], undefined, 'run:x');
  expect(out).toMatchObject({ summary: 'eu-west', answer: { text: 'eu-west', results: [{ note: 'moved' }] } });
  expect(() => requests.results(req.id, [{ item: 'x', status: 'applied' }], undefined, 'run:x')).toThrow('one item');
});
