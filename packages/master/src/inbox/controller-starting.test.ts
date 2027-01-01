// VM-2355 (found by bug hunt VM-2222): a message of the master to a project controller whose session was queued, starting
// or waking was refused (409 controller_starting), so the owner check or run request behind it went to the owner. SPEC
// §4.5 "Controller first": a check goes back only "when no controller session can take it".
import type { InboxItem, Run, Task, WaitOwnerBody } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ControllerRequests } from './controller-requests.js';
import { InboxService } from './service.js';
import { TaskService, type TaskActor } from '../tasks/index.js';
import { controllerWorld, settle } from '../../test/controller-world.js';

let w: ReturnType<typeof controllerWorld>;
let tasks: TaskService;
let inbox: InboxService;

beforeEach(() => {
  w = controllerWorld();
  w.svc.startPendingDelivery();
  tasks = new TaskService({ db: w.mdb, events: w.events, now: () => w.clock.now });
  inbox = new InboxService({
    db: w.mdb,
    tasks,
    events: w.events,
    now: () => w.clock.now,
    // As app.ts wires it.
    discussWith: async (item, message, actor) => {
      const sent = await w.svc.controllerSend(w.shop, message, actor, [], {
        item_id: item.id,
        hold_if_unavailable: 'starting',
      });
      return { run_id: sent.run?.id ?? null };
    },
  });
  // As app.ts wires it.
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
    run_steps: [`Read the CI logs of build ${n} and say why it failed.`],
    run_cannot: 'no token for the CI',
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
    w.mdb.repos.runs.update(session.id, { status: 'running', session_ref: 'S1' } as never);
    w.turnEnds(session.id);
    w.svc.idle(w.stored(session.id), 'idle', 'system');
    await w.svc.controllerSend(w.shop, 'and the changelog', 'owner'); // resumes it: `starting` until the node reports it
    expect(w.stored(session.id).status).toBe('starting');
    const id = ownerCheck(1);
    await settle();
    await controllerRuns();
    expect({ by: item(id).handled_by, sent: got(id) }).toEqual({ by: `controller:${w.shop.id}`, sent: 1 });
  });

  it('no session and none can start (no node): the check still goes back to the owner at once', async () => {
    for (const n of w.mdb.repos.nodes.list()) w.mdb.repos.nodes.update(n.id, { status: 'cordoned' } as never);
    const id = ownerCheck(1);
    await settle();
    expect(item(id).handled_by).toBeNull();
    expect(item(id).thread.at(-1)!.text).toMatch(/could not take it/);
    expect(w.mdb.repos.controllerPending.list()).toEqual([]);
  });

  it("a run's request to its controller (vibem request) is not turned into a question to the owner", async () => {
    const requests = new ControllerRequests({
      inbox,
      reload: (id) => w.mdb.repos.inbox.get(id),
      send: (project, { text, inbox_item_id }) =>
        w.svc.controllerSend(project, text, 'system', [], {
          item_id: inbox_item_id,
          hold_if_unavailable: 'starting',
        }),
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
