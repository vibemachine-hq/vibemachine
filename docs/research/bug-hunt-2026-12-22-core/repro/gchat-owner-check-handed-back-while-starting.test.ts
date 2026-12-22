/**
 * VM-2222: two messages of the master to a project controller in a row, with no session running: the first one starts a
 * session, the second one meets it `queued` or `starting` and is refused (409 controller_starting). VM-2018 holds such
 * messages (`hold_if_unavailable`) for follow-ups and diagnoses, but not for owner checks and design reviews: the second
 * check goes back to the owner, with a push, although the controller could do it a minute later.
 * Expected: SPEC §4.5 "Controller first" (VM-1761): a check goes back "when no controller session can take it"; VM-2018: "a
 * message nobody sends again … is held … and goes in once a controller session runs".
 */
import type { InboxItem, Run, Task, WaitOwnerBody } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ControllerRequests } from '../../../../packages/master/src/inbox/controller-requests.js';
import { InboxService } from '../../../../packages/master/src/inbox/service.js';
import { TaskService, type TaskActor } from '../../../../packages/master/src/tasks/index.js';
import { settle, world } from './gchat-world.js';

let w: ReturnType<typeof world>;
let tasks: TaskService;
let inbox: InboxService;

beforeEach(() => {
  w = world();
  w.svc.startPendingDelivery();
  tasks = new TaskService({ db: w.mdb, events: w.events, now: () => w.clock.now });
  inbox = new InboxService({
    db: w.mdb,
    tasks,
    events: w.events,
    now: () => w.clock.now,
    // As app.ts wires it (:4668).
    discussWith: async (item, message, actor) => {
      const sent = await w.svc.controllerSend(w.shop, message, actor, [], { item_id: item.id });
      return { run_id: sent.run?.id ?? null };
    },
  });
  // As app.ts wires it (:4736).
  w.events.subscribe((e) => {
    if (e.type !== 'inbox.created') return;
    const item = e.data as unknown as InboxItem;
    if (item.type === 'owner_task' && item.handled_by) void inbox.sendToController(item);
  });
});
afterEach(() => w.close());

const testRun = () =>
  w.mdb.repos.runs.create({
    project_id: w.shop.id,
    mode: 'test',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
  }) as Run;

/** `vibem task wait-owner` of a test run: a check any controller can do. */
function ownerCheck(n: number): string {
  const r = testRun();
  const run: TaskActor = { kind: 'run', actor: `run:${r.id}`, runId: r.id, mode: 'test' };
  const task = tasks.create(w.shop.id, { title: `check ${n}` } as never, { kind: 'owner', actor: 'owner' });
  w.mdb.repos.tasks.update(task.id, { status: 'review' } as never);
  const body: WaitOwnerBody = {
    steps: `Read the CI logs of build ${n} and say why it failed.`,
    verified_in: 'docker',
    evidence: 'run log',
    left_for_owner: 'reading the CI logs',
  };
  return tasks.waitOwner(w.mdb.repos.tasks.get(task.id) as Task, body, run).waiting_on!;
}
const item = (id: string) => w.mdb.repos.inbox.get(id)!;
/** The node reports the controller session that the first message started, then its first turn ends. */
async function controllerRuns() {
  const session = w.svc.controllerOf(w.shop)!;
  w.mdb.repos.runs.update(session.id, { status: 'running', session_ref: 'S1' } as never);
  w.events.publish({
    type: 'run.started',
    actor: 'system',
    project_id: w.shop.id,
    run_id: session.id,
    summary: 'started',
    data: { run: w.stored(session.id), image: null },
  } as never);
  await settle();
  w.turnEnds(session.id);
  await settle();
}
const got = (id: string) => w.sent.filter((s) => s.text.includes(id)).length;

describe('messages of the master to a controller whose session is just starting', () => {
  it('control: one owner check starts the session and stays with the controller', async () => {
    const id = ownerCheck(1);
    await settle();
    await controllerRuns();
    expect({ by: item(id).handled_by, sent: got(id) }).toEqual({ by: `controller:${w.shop.id}`, sent: 1 });
  });

  it('two owner checks at once: both are done by the controller, none goes back to the owner', async () => {
    const ids = [ownerCheck(1), ownerCheck(2)];
    await settle();
    await controllerRuns();
    expect(ids.map((id) => ({ by: item(id).handled_by, sent: got(id) }))).toEqual([
      { by: `controller:${w.shop.id}`, sent: 1 },
      { by: `controller:${w.shop.id}`, sent: 1 },
    ]);
  });

  it('an owner check that comes while a sleeping session wakes stays with the controller', async () => {
    const session = (await w.svc.controllerSend(w.shop, 'plan the release', 'owner')).run!;
    w.ready(session.id);
    w.svc.idle(w.stored(session.id), 'idle', 'system');
    await w.svc.controllerSend(w.shop, 'and the changelog', 'owner'); // resumes it: `starting` until the node reports it
    expect(w.stored(session.id).status).toBe('starting');
    const id = ownerCheck(1);
    await settle();
    await controllerRuns();
    expect({ by: item(id).handled_by, sent: got(id) }).toEqual({ by: `controller:${w.shop.id}`, sent: 1 });
  });

  it("a run's request to its controller (vibem request) is not turned into a question to the owner", async () => {
    const requests = new ControllerRequests({
      inbox,
      reload: (id) => w.mdb.repos.inbox.get(id),
      // As app.ts wires it (:4853).
      send: (project, text, actor, itemId) => w.svc.controllerSend(project, text, actor, [], { item_id: itemId }),
    });
    const r = testRun();
    const ask = (summary: string) =>
      requests.request(w.shop, r, { summary } as never, null, {
        kind: 'run',
        actor: `run:${r.id}`,
        runId: r.id,
        mode: 'test',
      });
    const both = [await ask('Raise the memory limit'), await ask('Add the lint secret')];
    expect(both.map((x) => x.routed_to)).not.toContain('owner');
  });
});
