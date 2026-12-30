// Owner checks the controller does (task VM-1761): a run's new owner check is classified; one that needs nothing only
// the owner has is marked for the project controller (no push, not in "Needs you"), sent to it, and answered with
// evidence — the owner gets a notice. Checks needing the owner stay theirs; the controller hands back what it cannot
// do, a failed send and an overdue check go back too. `inbox.owner_checks` = controller_first | owner | off.
// Services on an in-memory database with a fake controller session: no provider, no node.
import { inboxNeedsMe, type InboxItem, type Project, type Task, type WaitOwnerBody } from '@vibem/shared';
import { beforeEach, describe, expect, it } from 'vitest';
import type { MasterDatabase } from '../src/db/index.js';
import { EventBus } from '../src/events/bus.js';
import { HAND_BACK_AFTER_MS } from '../src/inbox/owner-check-router.js';
import { InboxService } from '../src/inbox/service.js';
import { TaskService, type TaskActor } from '../src/tasks/index.js';
import { memoryDb } from './db.js';

let mdb: MasterDatabase;
let project: Project;
let tasks: TaskService;
let inbox: InboxService;
let events: { type: string; data: unknown }[];
let sent: { item: string; message: string }[];
let sendFails: boolean;
let clock: number;

const run: TaskActor = { kind: 'run', actor: 'run:r1', runId: 'r1', mode: 'dev' };
const evidence =
  'Ran: gh run view 123 --log-failed -> e2e/screens-shell.spec.ts timed out (flaky, rerun green: run 124). ' +
  'Not checked: nothing.';

beforeEach(() => {
  mdb = memoryDb();
  project = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
  const r = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
  });
  run.runId = r.id;
  run.actor = `run:${r.id}`;
  events = [];
  sent = [];
  sendFails = false;
  clock = Date.parse('2026-12-13T10:00:00Z');
  const bus = new EventBus({ repos: mdb.repos, transaction: mdb.transaction, now: () => clock });
  bus.subscribe((e) => {
    events.push({ type: e.type, data: e.data });
    // What the master wires (app.ts): a new check marked for the controller is sent to it.
    const item = e.data as InboxItem;
    if (e.type === 'inbox.created' && item?.type === 'owner_task' && item.handled_by) void inbox.sendToController(item);
  });
  tasks = new TaskService({ db: mdb, events: bus, now: () => clock });
  inbox = new InboxService({
    db: mdb,
    tasks,
    events: bus,
    now: () => clock,
    discussWith: async (item, message) => {
      if (sendFails) throw new Error('no node can start the controller');
      sent.push({ item: item.id, message });
      return { run_id: 'ctl-run' };
    },
  });
});

function setRoute(route: 'controller_first' | 'owner' | 'off') {
  mdb.repos.projects.update(project.id, { config_overrides: { inbox: { owner_checks: route } } } as never);
}

async function ownerCheck(steps: string, left: string): Promise<{ task: Task; item: InboxItem }> {
  const created = tasks.create(project.id, { title: `check: ${steps.slice(0, 30)}`, acceptance: ['works'] } as never, {
    kind: 'owner',
    actor: 'owner',
  });
  const task = mdb.repos.tasks.update(created.id, { status: 'review' }) as Task;
  const body: WaitOwnerBody = {
    run_steps: [steps],
    run_cannot: 'no access from a run',
    verified_in: 'docker',
    evidence: 'run log',
    left_for_owner: left,
  };
  const waiting = tasks.waitOwner(task, body, run);
  await Promise.resolve();
  return { task: waiting, item: mdb.repos.inbox.get(waiting.waiting_on!) as InboxItem };
}

const CI = 'Find out why the Nightly gate failed on develop (GitHub Actions run 123).';
const PHONE = 'Install the PWA on your phone and wait for a push.';

describe('owner checks routed to the controller (VM-1761)', () => {
  it('a controller-doable check goes to the controller, which answers Done with evidence; the owner gets a notice', async () => {
    const { task, item } = await ownerCheck(CI, 'reading the CI logs');
    expect(item.handled_by).toBe(`controller:${project.id}`);
    expect(item.handled_at).toBe(new Date(clock).toISOString());
    expect(item.thread[0]!.text).toMatch(/^Sent to the Controller .*needs no owner device/);
    // Not the owner's: not in "Needs you"; the event that announced it carried the mark (the push service skips it).
    expect(inboxNeedsMe(item)).toBe(false);
    const created = events.find((e) => e.type === 'inbox.created' && (e.data as InboxItem).id === item.id);
    expect((created!.data as InboxItem).handled_by).toBe(`controller:${project.id}`);
    // Sent to the controller with the check and how to answer.
    expect(sent).toHaveLength(1);
    expect(sent[0]!.message).toContain(`Owner check for you: ${item.id}`);
    expect(sent[0]!.message).toContain('owner-checks');
    expect(sent[0]!.message).toContain(`vibem inbox say ${item.id} "needs the owner: <why>"`);
    expect(sent[0]!.message).toContain(CI);

    // An answer without evidence is refused; with it the task is done.
    const ctl: TaskActor = { kind: 'controller', actor: `controller:${project.id}` };
    expect(() => inbox.answer(item, { option: 'done', text: 'ok' }, ctl)).toThrow(/only with its evidence/);
    inbox.answer(mdb.repos.inbox.get(item.id)!, { option: 'done', text: evidence }, ctl);
    expect(mdb.repos.tasks.get(task.id)!.status).toBe('done');
    const notices = mdb.repos.inbox.list({ project_id: project.id, type: 'notice' });
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ status: 'open', task_ids: [task.id] });
    expect(notices[0]!.title).toBe(`Controller did the owner check: ${task.key} ${task.title} — Done`);
    expect(notices[0]!.context).toContain(evidence);
  });

  it('Failed by the controller sends the task back to ready and the notice says so', async () => {
    const { task, item } = await ownerCheck(CI, 'reading the CI logs');
    inbox.answer(
      item,
      { option: 'failed', text: `${evidence} Filed VM-99.` },
      {
        kind: 'controller',
        actor: `controller:${project.id}`,
      },
    );
    expect(mdb.repos.tasks.get(task.id)!.status).toBe('ready');
    const [notice] = mdb.repos.inbox.list({ project_id: project.id, type: 'notice' });
    expect(notice!.title).toMatch(/— Failed$/);
    expect(notice!.context).toContain('the task went back to ready');
  });

  it('a check that needs the owner stays theirs; the owner answering a routed check gets no notice', async () => {
    const phone = await ownerCheck(PHONE, 'the phone');
    expect(phone.item.handled_by).toBeNull();
    expect(phone.item.thread[0]!.text).toMatch(/^Kept for the owner: needs the owner's device/);
    expect(inboxNeedsMe(phone.item)).toBe(true);
    expect(sent).toHaveLength(0);

    const ci = await ownerCheck(CI, 'reading the CI logs');
    inbox.answer(ci.item, { option: 'done' }, { kind: 'owner', actor: 'owner' });
    expect(mdb.repos.tasks.get(ci.task.id)!.status).toBe('done');
    expect(mdb.repos.inbox.list({ project_id: project.id, type: 'notice' })).toHaveLength(0);
  });

  it('the controller hands back what it cannot do: the owner gets it like any owner check', async () => {
    const { item } = await ownerCheck(CI, 'reading the CI logs');
    events.length = 0;
    // Other messages keep it with the controller.
    await inbox.say(item, 'Looking at the logs now.', `controller:${project.id}`);
    expect(mdb.repos.inbox.get(item.id)!.handled_by).toBe(`controller:${project.id}`);
    const back = await inbox.say(
      mdb.repos.inbox.get(item.id)!,
      'needs the owner: the logs are on a self-hosted runner only you reach',
      `controller:${project.id}`,
    );
    expect(back).toMatchObject({ status: 'open', handled_by: null, handled_at: null });
    expect(back.thread.at(-1)!.text).toBe(
      'Handed back to you by the Controller: the logs are on a self-hosted runner only you reach',
    );
    expect(inboxNeedsMe(back)).toBe(true);
    // Announced again, now without the mark: the push service pushes it.
    const again = events.filter((e) => e.type === 'inbox.created');
    expect(again).toHaveLength(1);
    expect((again[0]!.data as InboxItem).handled_by).toBeNull();
    // Sent once only (the re-announcement is not routed again).
    expect(sent).toHaveLength(1);
  });

  it('no controller session: the check goes back to the owner at once', async () => {
    sendFails = true;
    const { item } = await ownerCheck(CI, 'reading the CI logs');
    await new Promise((r) => setImmediate(r));
    const now = mdb.repos.inbox.get(item.id)!;
    expect(now.handled_by).toBeNull();
    expect(now.thread.at(-1)!.text).toMatch(/could not take it \(no node can start the controller\)/);
  });

  it('a check the controller leaves unanswered goes back after the deadline', async () => {
    const { item } = await ownerCheck(CI, 'reading the CI logs');
    clock += HAND_BACK_AFTER_MS - 60_000;
    expect(inbox.handBackOverdue()).toBe(0);
    clock += 120_000;
    expect(inbox.handBackOverdue()).toBe(1);
    expect(mdb.repos.inbox.get(item.id)).toMatchObject({ handled_by: null, status: 'open' });
    expect(mdb.repos.inbox.get(item.id)!.thread.at(-1)!.text).toMatch(/no answer within 24 h/);
  });

  it('owner and off route nothing; owner also refuses "Take this check"', async () => {
    setRoute('off');
    const off = await ownerCheck(CI, 'reading the CI logs');
    expect(off.item).toMatchObject({ handled_by: null, thread: [] });
    setRoute('owner');
    const own = await ownerCheck(CI, 'reading the CI logs');
    expect(own.item).toMatchObject({ handled_by: null, thread: [] });
    expect(sent).toHaveLength(0);
    await expect(inbox.take(own.item, 'owner')).rejects.toThrow(/inbox.owner_checks: owner/);
  });

  it('checks the owner or a controller raises themselves are not routed', async () => {
    const created = tasks.create(project.id, { title: 'owner check by hand', acceptance: ['works'] } as never, {
      kind: 'owner',
      actor: 'owner',
    });
    const task = mdb.repos.tasks.update(created.id, { status: 'review' }) as Task;
    const w = tasks.waitOwner(
      task,
      { run_steps: [CI], run_cannot: 'no token', verified_in: 'none', reason: 'by hand', left_for_owner: 'CI' },
      { kind: 'controller', actor: `controller:${project.id}` },
    );
    expect(mdb.repos.inbox.get(w.waiting_on!)).toMatchObject({ handled_by: null, thread: [] });
  });
});
