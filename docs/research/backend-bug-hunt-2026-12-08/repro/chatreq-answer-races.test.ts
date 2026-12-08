// VM-1223 backend bug hunt, chat requests: answer/answer, answer/dismiss and apply/dismiss races.
// ChatRequests.answer() and cancel() check `pending`, then await the delivery to the session, and only then resolve
// the request (WHERE state = 'pending'). Two calls that overlap both pass the check and both deliver, so the session
// gets two answers (or an answer and a dismissal) for one request; only the second resolve fails with 409.
// An owner_action being applied is guarded by `applying` only against a second apply: a dismiss (or a reject) during
// the apply wins, the request ends 'cancelled' while the owner's call has run (API.md: "409 not_pending also while it is
// being applied").
import type { Project, Run } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { ChatRequests } from '../../../../packages/master/src/runs/chat-requests.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let mdb: MasterDatabase;
let project: Project;
let delivered: { run: string; text: string }[];
let gate: Promise<void>;
let open: () => void;
let svc: ChatRequests;
let ownerCalls: number;
let applyGate: Promise<void>;
let openApply: () => void;

function session(mode: string, status = 'running'): Run {
  return mdb.repos.runs.create({
    project_id: project.id,
    mode,
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status,
  } as never) as Run;
}

beforeEach(() => {
  mdb = memoryDb();
  project = mdb.repos.projects.create({ name: 'Req', slug: 'req' } as never) as Project;
  delivered = [];
  ownerCalls = 0;
  gate = new Promise((r) => (open = r));
  applyGate = new Promise((r) => (openApply = r));
  svc = new ChatRequests({
    repos: mdb.repos,
    // The real delivery awaits the node (input to a running session, a wake-up of a sleeping one).
    deliver: async (run, _project, text) => {
      await gate;
      delivered.push({ run: run.id, text });
      return run;
    },
    ownerActions: {
      checkSpec: (s) => s,
      apply: async () => {
        ownerCalls++;
        await applyGate;
        return { decision: 'applied', status: 200 };
      },
    },
  });
});
afterEach(() => mdb.close());

const TEXT = { kind: 'text', spec: { title: 'Which region?' } } as const;

describe('chat request races (VM-1223 repro)', () => {
  it('two overlapping answers deliver the answer to the session only once', async () => {
    const ctl = session('controller');
    const req = svc.create(ctl.id, TEXT, undefined, 'owner');
    const a = svc.answer(req.id, { text: 'eu-west' }, 'owner');
    const b = svc.answer(req.id, { text: 'us-east' }, 'owner');
    open();
    const results = await Promise.allSettled([a, b]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    // The session must not get two different answers for one request.
    expect(delivered.map((d) => d.text.split('\n')[0])).toHaveLength(1);
  });

  it('an answer and an overlapping dismiss do not both reach the session', async () => {
    const ctl = session('controller');
    const req = svc.create(ctl.id, TEXT, undefined, 'owner');
    const a = svc.answer(req.id, { text: 'eu-west' }, 'owner');
    const c = svc.cancel(req.id, 'not now', undefined, 'owner');
    open();
    await Promise.allSettled([a, c]);
    // Answered (or dismissed), never both told.
    expect(delivered.map((d) => d.text.split('\n')[0])).toHaveLength(1);
  });

  it('an owner_action being applied cannot be dismissed (the call already runs)', async () => {
    open();
    const ctl = session('controller');
    const req = svc.create(
      ctl.id,
      {
        kind: 'owner_action',
        spec: { title: 'Pause', method: 'POST', path: '/scheduler/pause', what: 'pause the scheduler' },
      } as never,
      undefined,
      'owner',
    );
    const ownerCall = async () => ({ status: 200, body: {} });
    const applying = svc.answer(req.id, { decision: 'apply' }, 'owner', { ownerCall });
    await new Promise((r) => setTimeout(r, 5));
    expect(ownerCalls).toBe(1); // the owner's call is in flight
    // API.md: 409 not_pending also while it is being applied.
    const dismiss = await svc.cancel(req.id, 'never mind', undefined, 'owner').then(
      () => 'cancelled',
      (e: { statusCode?: number }) => e.statusCode,
    );
    openApply();
    const applied = await applying.then(
      (r) => r.state,
      (e: { statusCode?: number }) => e.statusCode,
    );
    // Today: the dismiss wins ('cancelled', the session is told 'dismissed'), the apply that already made the owner's
    // call then fails with 409 and the request says cancelled — no record of the applied call on the request.
    expect.soft(dismiss).toBe(409);
    expect.soft(applied).toBe('answered');
    expect.soft(mdb.repos.chatRequests.get(req.id)!.state).toBe('answered');
  });
});
