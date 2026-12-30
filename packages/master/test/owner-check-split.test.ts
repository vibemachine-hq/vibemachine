// Split owner checks (task VM-3124): the test run does the steps a run can do, its verify files the owner's card with
// only the steps that need a person; checks of one place share a session; without a person's step the owner sees
// nothing, unless no run could do it — then the card says why. Services on an in-memory database.
import { inboxNeedsMe, type InboxItem, type Project, type Run, type Task, type WaitOwnerBody } from '@vibem/shared';
import { beforeEach, describe, expect, it } from 'vitest';
import type { MasterDatabase } from '../src/db/index.js';
import { EventBus } from '../src/events/bus.js';
import { InboxService } from '../src/inbox/service.js';
import { TaskService, type TaskActor } from '../src/tasks/index.js';
import { checkRunStepsReported } from '../src/tasks/verification-gate.js';
import { memoryDb } from './db.js';

let mdb: MasterDatabase;
let project: Project;
let tasks: TaskService;
let inbox: InboxService;
let testRuns: boolean;

const EV = { verified_in: 'docker', evidence: 'run log' } as const;
const SOUND = { do: 'Play a song', look_for: 'clean sound from both speakers', minutes: 3 };
const POWER = { do: 'Press the power button', look_for: 'the screen goes dark', minutes: 1 };
const INSTALL = 'Install the new package over SSH and restart the player';
const owner: TaskActor = { kind: 'owner', actor: 'owner' };

beforeEach(() => {
  mdb = memoryDb();
  project = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
  testRuns = true;
  const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  tasks = new TaskService({ db: mdb, events, requireTestVerification: () => testRuns });
  inbox = new InboxService({ db: mdb, tasks, events });
});

function runner(mode: 'dev' | 'test'): Extract<TaskActor, { kind: 'run' }> {
  const run = mdb.repos.runs.create({
    project_id: project.id,
    mode,
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
  }) as Run;
  return { kind: 'run', actor: `run:${run.id}`, runId: run.id, mode };
}
function started(dev: TaskActor, title = 'Player on the device', p = project): Task {
  const t = tasks.create(p.id, { title, acceptance: ['plays'] } as never, owner);
  return tasks.act(mdb.repos.tasks.get(t.id)!, 'start', dev);
}
const fresh = (t: Task) => mdb.repos.tasks.get(t.id) as Task;
const cards = () => mdb.repos.inbox.list({ type: 'owner_task' });
const cardOf = (t: Task) => mdb.repos.inbox.get(fresh(t).waiting_on!) as InboxItem;

/** A dev run files `body` and hands the task over. */
function filed(body: WaitOwnerBody, title?: string): Task {
  const dev = runner('dev');
  const t = started(dev, title);
  tasks.waitOwner(t, body, dev);
  return tasks.act(fresh(t), 'review', dev);
}

describe('split owner checks (VM-3124)', () => {
  it('a mixed check: the test run does its part, then the card holds only the human steps', () => {
    const t = filed({ run_steps: [INSTALL], owner_steps: [SOUND, POWER], place: 'Living-room box', ...EV });
    expect(fresh(t)).toMatchObject({ status: 'review', waiting_on: null });
    expect(cards()).toHaveLength(0);

    const test = runner('test');
    const done = tasks.act(fresh(t), 'verify', test, `${INSTALL}: done, player 2.1 runs`);
    expect(done).toMatchObject({ status: 'waiting', owner_check: null });
    const card = cardOf(t);
    expect(card.owner_check).toEqual({
      place: 'Living-room box',
      session: `${project.id}:livingroombox`,
      minutes: 4,
      cannot: null,
    });
    const steps = card.context.split('\n\n')[0];
    expect(steps).toBe(
      '## Steps for the owner\n1. Play a song\n   Look for: clean sound from both speakers\n   Time: about 3 min\n' +
        '2. Press the power button\n   Look for: the screen goes dark\n   Time: about 1 min',
    );
    expect(card.context).toContain('player 2.1 runs');
    expect(inboxNeedsMe(card)).toBe(true);
    // The verify repeated after a lost answer changes nothing.
    expect(tasks.act(fresh(t), 'verify', test, 'again').waiting_on).toBe(card.id);
    expect(cards()).toHaveLength(1);

    inbox.answer(card, { option: 'done' }, owner);
    expect(fresh(t).status).toBe('done');
  });

  it('only run steps: the verify finishes the task and the owner never sees a card', () => {
    const t = filed({ run_steps: [INSTALL], ...EV });
    tasks.act(fresh(t), 'verify', runner('test'), `${INSTALL}: done`);
    expect(fresh(t)).toMatchObject({ status: 'done', owner_check: null });
    expect(cards()).toHaveLength(0);
  });

  it('what the test run cannot do goes on the card with the reason and the human steps it carried', () => {
    const t = filed({ run_steps: [INSTALL], owner_steps: [SOUND], place: 'Box', ...EV });
    tasks.waitOwner(fresh(t), { run_cannot: 'SSH is refused: the box is switched off' }, runner('test'));
    const card = cardOf(t);
    expect(card.owner_check).toMatchObject({ place: 'Box', cannot: 'SSH is refused: the box is switched off' });
    expect(card.context).toContain(`1. ${INSTALL}\n2. Play a song`);
    expect(card.context).toContain('## Why a run could not do it\nSSH is refused: the box is switched off');
    expect(fresh(t)).toMatchObject({ status: 'waiting', owner_check: null });
  });

  it('a rejected task keeps its check for the next test run', () => {
    const t = filed({ run_steps: [INSTALL], owner_steps: [SOUND], place: 'Box', ...EV });
    tasks.act(fresh(t), 'reject', runner('test'), 'the player crashes');
    expect(fresh(t)).toMatchObject({ status: 'ready', owner_check: { run_steps: [INSTALL] } });
    expect(cards()).toHaveLength(0);
  });

  it('refuses commands and builds in the owner part, and git work a run "cannot" do', () => {
    const dev = runner('dev');
    const t = started(dev);
    const ask = (body: WaitOwnerBody) => () => tasks.waitOwner(fresh(t), { ...EV, ...body }, dev);
    for (const step of ['Run git pull on the box', 'Build the package and copy it', 'sudo systemctl restart player']) {
      expect(ask({ owner_steps: [{ ...SOUND, do: step }], place: 'Box' })).toThrow(/is a run's work/);
    }
    expect(ask({ run_steps: ['git worktree add x'], run_cannot: 'no idea' })).toThrow(/a run can always do that/);
    expect(ask({ steps: 'Try it', left_for_owner: 'the box' })).toThrow(/split the check/);
    expect(ask({ run_cannot: 'why' })).toThrow(/carries no owner check/);
    expect(fresh(t).status).toBe('in_progress');
  });

  it('a test run does run steps itself; a project without test runs leaves them to the dev run', () => {
    const t = filed({ run_steps: [INSTALL], ...EV });
    expect(() => tasks.waitOwner(fresh(t), { run_steps: [INSTALL], ...EV }, runner('test'))).toThrow(
      /you are the test run/,
    );
    testRuns = false;
    const dev = runner('dev');
    expect(() => tasks.waitOwner(started(dev), { run_steps: [INSTALL], ...EV }, dev)).toThrow(/no test runs/);
    // Switched off after the check was filed: the card says why the run's part is on it.
    tasks.act(fresh(t), 'reject', owner, 'again');
    const next = tasks.act(tasks.act(fresh(t), 'start', dev), 'review', dev);
    expect(next.status).toBe('waiting');
    expect(cardOf(t).owner_check?.cannot).toMatch(/Test verification is off/);
  });

  it('always me: nothing goes to a run, the card says so', () => {
    mdb.repos.projects.update(project.id, { config_overrides: { inbox: { owner_checks: 'owner' } } } as never);
    const dev = runner('dev');
    const t = started(dev);
    tasks.waitOwner(t, { run_steps: [INSTALL], owner_steps: [SOUND], place: 'Box', ...EV }, dev);
    expect(cardOf(t).owner_check?.cannot).toMatch(/inbox.owner_checks: owner/);
  });

  it('checks of one place share a session; a registered device is one place in every project', () => {
    const card = (p: Project, place: string) => {
      const dev = runner('dev');
      mdb.repos.runs.update(dev.runId, { project_id: p.id } as never);
      const t = started(dev, `Check at ${place}`, p);
      tasks.waitOwner(t, { owner_steps: [SOUND], place, ...EV }, dev);
      return cardOf(t).owner_check!;
    };
    const other = mdb.repos.projects.create({ slug: 'blog', name: 'Blog' });
    expect(card(project, 'Front desk').session).toBe(card(project, 'front-desk').session);
    expect(card(project, 'Front desk').session).not.toBe(card(other, 'Front desk').session);
    const device = mdb.repos.testDevices.create({
      name: 'Lab Phone',
      connection: { type: 'ssh', host: '192.0.2.20', port: 22, username: 'root' },
      all_projects: true,
    } as never);
    expect(card(project, 'lab phone')).toMatchObject({ place: 'Lab Phone', session: `device:${device.id}` });
    expect(card(other, 'Lab-Phone').session).toBe(`device:${device.id}`);
  });

  it('the test run gets the registered device of the check when the project may use it and it answers', () => {
    const add = (name: string, online: boolean) => {
      const d = mdb.repos.testDevices.create({
        name,
        connection: { type: 'ssh', host: '192.0.2.21', port: 22, username: 'root' },
        all_projects: true,
      } as never);
      mdb.repos.testDevices.update(d.id, { online } as never);
    };
    add('Lab Phone', true);
    add('Old Box', false);
    const body = (place: string): WaitOwnerBody => ({ run_steps: [INSTALL], owner_steps: [SOUND], place, ...EV });
    expect(fresh(filed(body('lab phone'), 'on the phone')).requirements.devices).toEqual(['Lab Phone']);
    expect(fresh(filed(body('Old Box'), 'on the old box')).requirements.devices ?? []).toEqual([]);
  });

  it("a test run's verify note reports each run step", () => {
    const t = fresh(filed({ run_steps: [INSTALL], ...EV }));
    expect(() => checkRunStepsReported({ mode: 'test' }, t, 'looks fine')).toThrow(/does not report/);
    expect(() => checkRunStepsReported({ mode: 'test' }, t, `${INSTALL}: done`)).not.toThrow();
  });
});
