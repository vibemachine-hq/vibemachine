/**
 * VM-2354 (bug hunt VM-2222): what a controller's turn got goes back into the queue when the turn fails on the usage limit
 * (SPEC §16 "Controllers at their usage limit"), whatever way it came in — the controller route, the session itself (live
 * answers, chat requests, follow-ups, wake-ups), an edited message, a fresh session after a lost one — and also when the
 * master restarted during the turn.
 */
import { randomBytes } from 'node:crypto';
import type { Node, Project, Run } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AccountService } from '../accounts/index.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/bus.js';
import { ChatForms } from './chat-forms.js';
import { ChatRequests, sessionOpen } from './chat-requests.js';
import { RunService, type RunDispatcher } from './service.js';
import { SecretVault } from '../secrets/vault.js';
import { memoryDb } from '../../test/db.js';

const RESET = '2026-12-22T17:00:00.000Z';
let nowMs: number;
let mdb: MasterDatabase;
let accounts: AccountService;
let events: EventBus;
let svc: RunService;
let shop: Project;
let sent: { kind: string; run: string; text: string }[];

/** A master process on the database: a second one is the master after a restart. */
function service(): RunService {
  const made = new RunService({ db: mdb, repos: mdb.repos, accounts, events, now: () => nowMs });
  made.setDispatcher({
    start: async (r: Run, opts?: { message?: string }) =>
      void sent.push({ kind: 'start', run: r.id, text: opts?.message ?? '' }),
    stop: async () => true,
    input: async (r: Run, text: string) => void sent.push({ kind: 'input', run: r.id, text }),
    takeover: async () => true,
    resume: async (r: Run, text: string) => void sent.push({ kind: 'resume', run: r.id, text }),
  } as unknown as RunDispatcher);
  return made;
}

beforeEach(() => {
  nowMs = Date.parse('2026-12-22T16:25:00.000Z');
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
  svc = service();
});
afterEach(() => {
  svc.stopPendingDelivery();
  mdb.close();
});

const settle = () => new Promise((r) => setTimeout(r, 20));
const held = () => mdb.repos.controllerPending.list(shop.id).map((m) => m.text);
const stored = (id: string) => mdb.repos.runs.get(id) as Run;

/** A controller session whose first turn ended well: it runs and waits for the next message. */
async function session(): Promise<Run> {
  const out = await svc.controllerSend(shop, 'plan the release', 'owner');
  mdb.repos.runs.update(out.run!.id, { status: 'running', session_ref: 'S1' } as never);
  svc.onRunEvents(out.run!.id, [{ kind: 'text' }, { kind: 'result', ok: true }] as never);
  return stored(out.run!.id);
}

/** The turn is refused on the 5-hour limit: account state first, then the run's events (as transcript ingest does). */
async function limitTurn(run: Run): Promise<void> {
  const evs = [
    { kind: 'limit', scope: 'five_hour', resetAt: RESET, message: "You've hit your session limit" },
    { kind: 'result', ok: false },
  ];
  accounts.observe(stored(run.id), evs[0] as never);
  svc.onRunEvents(run.id, evs as never);
  await settle();
}

describe('a turn that fails on the usage limit', () => {
  it('control: a message sent through the controller route is held for the reset', async () => {
    const run = await session();
    await svc.controllerSend(shop, 'use port 3118', 'owner');
    expect(sent.at(-1)).toMatchObject({ kind: 'input', text: 'use port 3118' });
    await limitTurn(run);
    expect(mdb.repos.controllerPending.list(shop.id).map((m) => m.text)).toEqual(['use port 3118']);
  });

  it('a message sent to the session itself (POST /runs/:id/input, a live answer) is held for the reset too', async () => {
    const run = await session();
    await svc.controllerInput(stored(run.id), 'The owner answered inbox item X: use port 3118', 'system');
    expect(sent.at(-1)).toMatchObject({ kind: 'input', run: run.id });
    await limitTurn(run);
    expect(mdb.repos.accounts.list()[0]).toMatchObject({ state: 'limited' });
    expect(mdb.repos.controllerPending.list(shop.id).map((m) => m.text)).toEqual([
      'The owner answered inbox item X: use port 3118',
    ]);
  });

  it('with another account free, the message goes to the fresh session there instead of vanishing with the old one', async () => {
    const run = await session();
    new SecretVault({ repos: mdb.repos, key: randomBytes(32) }).put({ name: 'CLAUDE_B', value: 'sk-ant-oat01-b' }); // secret-scan: allow (fake)
    accounts.create({ provider: 'claude', name: 'claude-b', kind: 'subscription', secret: 'CLAUDE_B' }, 'owner');
    await svc.controllerInput(stored(run.id), 'deploy it now', 'owner');
    sent.length = 0;
    await limitTurn(run);
    // The old session was ended for the move …
    expect(stored(run.id).reason).toMatch(/^refreshed \(moved to claude-b/);
    // … so the message must have started the fresh one.
    expect(sent.filter((s) => s.kind === 'start').map((s) => s.text.includes('deploy it now'))).toEqual([true]);
  });

  it('an edited message (Stop and edit, VM-1415): the new text is held, not the one the owner took back', async () => {
    const run = await session();
    await svc.controllerSend(shop, 'deploy the shop to production', 'owner');
    const old = svc.inputs(stored(run.id)).items.at(-1)!;
    // The reply in progress is stopped: the node lets the session go, then the edited text resumes it.
    const edited = svc.rerunInput(stored(run.id), old.id, 'deploy the shop to staging', 'owner', true);
    await settle();
    svc.idle(stored(run.id), 'reply stopped by owner', 'system');
    await edited;
    await settle();
    expect(sent.at(-1)).toMatchObject({ kind: 'resume', text: expect.stringContaining('to staging') });
    mdb.repos.runs.update(run.id, { status: 'running' } as never);
    await limitTurn(run);
    const held = mdb.repos.controllerPending.list(shop.id).map((m) => m.text);
    expect({
      staging: held.some((t) => t.includes('to staging')),
      production: held.some((t) => t.includes('to production')),
    }).toEqual({ staging: true, production: false });
  });

  it("the owner's answer to a question window is not lost: it is answered for good, so it cannot be given again", async () => {
    const run = await session();
    const requests = new ChatRequests({
      repos: mdb.repos,
      forms: new ChatForms({ repos: mdb.repos }),
      now: () => nowMs,
      // As app.ts wires it: an open session gets the answer through controllerInput.
      deliver: async (r, project, text, actor, attachments = []) =>
        sessionOpen(r)
          ? svc.controllerInput(r, text, actor, attachments)
          : svc.controllerSay(project, text, actor, attachments),
    });
    const req = requests.create(
      run.id,
      {
        kind: 'questions',
        spec: {
          title: 'Deploy setup',
          questions: [{ id: 'port', question: 'Which port?', options: ['3118', '3117'] }],
        },
      } as never,
      { kind: 'owner' } as never,
      `controller:${shop.id}`,
    );
    const done = await requests.answer(req.id, { answers: { port: { selected: ['3118'] } } }, 'owner');
    expect(done.state).toBe('answered');
    const answer = sent.at(-1)!.text;
    expect(answer).toContain('3118');
    await limitTurn(run);
    expect(mdb.repos.controllerPending.list(shop.id).map((m) => m.text)).toEqual([answer]);
  });

  it('the master restarted during the turn: the message is held all the same, with its inbox item', async () => {
    const run = await session();
    await svc.controllerInput(stored(run.id), 'update the master', 'system', [], { item_id: 'ITEM' });
    svc = service();
    await limitTurn(run);
    expect(mdb.repos.controllerPending.list(shop.id)).toMatchObject([
      { text: 'update the master', actor: 'system', inbox_item_id: 'ITEM', redelivery: true },
    ]);
  });

  it('a turn that ended well is not sent again', async () => {
    const run = await session();
    await svc.controllerInput(stored(run.id), 'done already', 'owner');
    svc.onRunEvents(run.id, [{ kind: 'text' }, { kind: 'result', ok: true }]);
    await svc.controllerInput(stored(run.id), 'this one fails', 'owner');
    await limitTurn(run);
    expect(held()).toEqual(['this one fails']);
  });

  it('messages queued behind a turn: those of the failed turn and those still waiting, each once, as last edited', async () => {
    const run = await session();
    await svc.controllerInput(stored(run.id), 'first', 'owner');
    await svc.controllerSend(shop, 'second', 'owner', [], { item_id: 'ITEM' });
    const second = svc.inputs(stored(run.id)).items.at(-1)!;
    svc.editInput(stored(run.id), second.id, 'second, edited', 'owner', true);
    svc.onRunEvents(run.id, [{ kind: 'text' }, { kind: 'result', ok: true }]);
    await settle();
    expect(sent.at(-1)).toMatchObject({ kind: 'input', text: 'second, edited' });
    await svc.controllerInput(stored(run.id), 'third', 'owner');
    await limitTurn(run);
    expect(mdb.repos.controllerPending.list(shop.id).map((m) => [m.text, m.inbox_item_id])).toEqual([
      ['second, edited', 'ITEM'],
      ['third', null],
    ]);
  });

  it('a message that resumed a sleeping session', async () => {
    const run = await session();
    await svc.controllerInput(stored(run.id), 'first', 'owner');
    await svc.controllerInput(stored(run.id), 'wake up', 'owner');
    svc.idle(stored(run.id), 'idle', 'node:pi');
    await settle();
    expect(sent.at(-1)).toMatchObject({ kind: 'resume', text: 'wake up' });
    mdb.repos.runs.update(run.id, { status: 'running' });
    await limitTurn(run);
    expect(held()).toContain('wake up');
  });

  it('a message carried into a fresh session after the provider lost the old one', async () => {
    const run = await session();
    svc.idle(stored(run.id), 'idle', 'node:pi');
    await svc.controllerInput(stored(run.id), 'deploy it', 'owner');
    svc.onRunEvents(run.id, [{ kind: 'error', reason: 'resume_not_found' }]);
    svc.end(stored(run.id), 'failed', 'No conversation found', 'node:pi');
    await settle();
    const fresh = svc.controllerOf(shop)!;
    expect(fresh.id).not.toBe(run.id);
    mdb.repos.runs.update(fresh.id, { status: 'running', session_ref: 'S2' } as never);
    await limitTurn(fresh);
    expect(held()).toEqual(['deploy it']);
  });
});
