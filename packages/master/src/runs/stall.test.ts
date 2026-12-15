// Progress and stall detection (task 49): 3 empty runs → cooldown + blocked inbox item; progress signals; the owner
// ends the cooldown by answering; stopped/limited runs do not count; counting restarts after a stall.
import type { InboxCreate, InboxItem, Project, Run } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/bus.js';
import { InboxService } from '../inbox/index.js';
import { TaskService } from '../tasks/index.js';
import { StallMonitor } from './stall.js';

let mdb: MasterDatabase;
let events: EventBus;
let inbox: InboxService;
let monitor: StallMonitor;
let project: Project;
let now: number;

beforeEach(() => {
  mdb = memoryDb();
  events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  const tasks = new TaskService({ db: mdb, events });
  inbox = new InboxService({ db: mdb, tasks, events });
  project = mdb.repos.projects.create({ slug: 'loop', name: 'Loop' });
  now = Date.now() + 3_600_000;
  monitor = new StallMonitor({
    repos: mdb.repos,
    events,
    createItem: (input: InboxCreate) => inbox.create(input, null, { kind: 'controller', actor: 'system' }),
    now: () => now,
  });
});
afterEach(() => mdb.close());

/** A run that started and ended with `status`; `act` runs while it is "running" (its own actions). */
function endRun(status: Run['status'] = 'succeeded', act?: (run: Run) => void): Run {
  const run = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
  } as never) as Run;
  // Started at creation: the database's fake clock also stamps the events, so they compare.
  const started = run.created_at;
  mdb.repos.runs.update(run.id, { status: 'running', started_at: started } as never);
  act?.(mdb.repos.runs.get(run.id) as Run);
  const ended = mdb.repos.runs.update(run.id, { status, ended_at: new Date().toISOString() } as never) as Run;
  monitor.recordProgress(ended);
  monitor.check(ended);
  return mdb.repos.runs.get(run.id) as Run;
}

const stallItems = () => mdb.repos.inbox.list({ project_id: project.id }).filter((i) => i.type === 'blocked');

describe('StallMonitor (task 49)', () => {
  it('3 empty runs → cooldown + one blocked inbox item with a diagnosis', () => {
    endRun();
    endRun();
    expect(monitor.cooldownUntil(project)).toBeNull();
    const third = endRun('failed');
    expect(third.progress).toBe(false);
    const until = monitor.cooldownUntil(project);
    expect(until).toBe(now + 60 * 60_000);
    const [item] = stallItems();
    expect(item).toMatchObject({ title: 'Loop: 3 runs without progress', blocking: false, status: 'open' });
    expect(item!.context).toContain(`${third.id} (dev, failed)`);
    // A human time, not ISO (VM-624).
    expect(item!.context).toContain('pauses this project for 60 min (until ');
    expect(item!.context).toMatch(/until (\d{4}-\d{2}-\d{2} )?\d{2}:\d{2} UTC;/);
    expect(item!.context).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:/);
    expect(item!.options.map((o) => o.key)).toEqual(['resume', 'wait']);
    expect(mdb.repos.events.list({ type: 'project.stalled' })[0]?.data).toMatchObject({ item_id: item!.id });
    // The cooldown ends by itself.
    now += 61 * 60_000;
    expect(monitor.cooldownUntil(project)).toBeNull();
  });

  it('commits, task changes and memory by the run itself are progress; the master writing for it is not', () => {
    const withCommit = endRun('succeeded', (r) =>
      mdb.repos.runs.update(r.id, { commits: [{ repo: 'w', sha: 'a'.repeat(40), message: 'x' }] } as never),
    );
    expect(withCommit.progress).toBe(true);
    const task = mdb.repos.tasks.create({ project_id: project.id, title: 'T' } as never);
    const withTask = endRun('succeeded', (r) =>
      events.publish({
        type: 'task.updated',
        actor: `run:${r.id}`,
        project_id: project.id,
        summary: 's',
        data: { task } as never,
      }),
    );
    expect(withTask.progress).toBe(true);
    const bySystem = endRun('succeeded', () =>
      events.publish({ type: 'memory.created', actor: 'system', project_id: project.id, summary: 's', data: {} }),
    );
    expect(bySystem.progress).toBe(false);
    // The run's own summary is its report, not progress (task 56); other memory it writes is.
    const memory = (kind: string) => (r: Run) =>
      events.publish({
        type: 'memory.created',
        actor: `run:${r.id}`,
        project_id: project.id,
        summary: 's',
        data: { id: 'm', kind, title: 't' } as never,
      });
    expect(endRun('succeeded', memory('run_summary')).progress).toBe(false);
    expect(endRun('succeeded', memory('decision')).progress).toBe(true);
  });

  it("the task start the master makes at dispatch is not the run's progress (VM-1883)", () => {
    const tasks = new TaskService({ db: mdb, events });
    const task = (title: string) =>
      mdb.repos.tasks.update(mdb.repos.tasks.create({ project_id: project.id, title } as never).id, {
        status: 'ready',
      } as never)!;
    const runActor = (r: Run) => ({ kind: 'run' as const, actor: `run:${r.id}`, runId: r.id, mode: 'dev' as const });
    // Dispatched with its task started, then the agent did nothing.
    const dispatched = endRun('succeeded', (r) =>
      tasks.act(task('A'), 'start', runActor(r), 'started by the master when the dev run was dispatched', {
        atDispatch: true,
      }),
    );
    expect(dispatched.progress).toBe(false);
    // The agent starting a task itself still is.
    expect(endRun('succeeded', (r) => tasks.act(task('B'), 'start', runActor(r))).progress).toBe(true);
  });

  it('a progressing run in between, stopped and limited runs do not stall; counting restarts after a stall', () => {
    endRun();
    endRun('succeeded', (r) =>
      mdb.repos.runs.update(r.id, { commits: [{ repo: 'w', sha: 'b'.repeat(40), message: 'y' }] } as never),
    );
    endRun();
    endRun('stopped');
    endRun('limited');
    expect(stallItems()).toHaveLength(0);
    endRun();
    endRun();
    expect(stallItems()).toHaveLength(1);
    // After the stall the next empty run alone is not a new stall.
    now += 61 * 60_000;
    endRun();
    expect(stallItems()).toHaveLength(1);
  });

  it('the owner ends the cooldown by answering resume (or dismissing); "wait" keeps it', () => {
    endRun();
    endRun();
    endRun();
    const item = stallItems()[0] as InboxItem;
    inbox.answer(item, { option: 'wait' }, { kind: 'owner', actor: 'owner' });
    expect(monitor.cooldownUntil(project)).not.toBeNull();
    // A second stall later, answered with resume.
    now += 61 * 60_000;
    endRun();
    endRun();
    endRun();
    const second = stallItems().find((i) => i.status === 'open')!;
    expect(monitor.cooldownUntil(project)).not.toBeNull();
    inbox.answer(second, { option: 'resume' }, { kind: 'owner', actor: 'owner' });
    expect(monitor.cooldownUntil(project)).toBeNull();
  });

  it('runs that failed in setup (never started) count as runs without progress (task VM-49)', () => {
    endRun();
    for (let i = 0; i < 2; i += 1) {
      const run = mdb.repos.runs.create({
        project_id: project.id,
        mode: 'dev',
        provider: 'claude',
        model: 'm',
        effort: 'low',
      } as never) as Run;
      const ended = mdb.repos.runs.update(run.id, {
        status: 'failed',
        reason: 'workspace: remote transport file is not allowed on this node',
        ended_at: new Date().toISOString(),
      } as never) as Run;
      monitor.recordProgress(ended);
      monitor.check(ended);
    }
    expect(monitor.cooldownUntil(project)).toBe(now + 60 * 60_000);
    expect(stallItems()[0]!.context).toContain('remote transport file');
  });

  it('a newer stall resolves the open card of the earlier one; Resume on the open card ends the pause (VM-2051)', () => {
    endRun();
    endRun();
    endRun();
    const first = stallItems()[0] as InboxItem;
    // Owner-started runs during the cooldown make no progress again: a second stall.
    now += 5 * 60_000;
    endRun();
    endRun();
    endRun();
    now += 5 * 60_000;
    endRun();
    endRun();
    endRun();
    const open = stallItems().filter((i) => i.status === 'open');
    expect(open).toHaveLength(1);
    expect(open[0]!.id).not.toBe(first.id);
    const old = mdb.repos.inbox.get(first.id)!;
    expect(old.status).toBe('resolved');
    expect(old.context).toContain('replaced by a newer stall pause');
    expect(mdb.repos.events.list({ type: 'inbox.resolved' }).length).toBeGreaterThanOrEqual(2);
    expect(monitor.cooldownUntil(project)).toBe(now + 60 * 60_000);
    inbox.answer(open[0]!, { option: 'resume' }, { kind: 'owner', actor: 'owner' });
    expect(monitor.cooldownUntil(project)).toBeNull();
  });

  it('an earlier card answered "wait" is kept as it is', () => {
    endRun();
    endRun();
    endRun();
    const first = stallItems()[0] as InboxItem;
    inbox.answer(first, { option: 'wait' }, { kind: 'owner', actor: 'owner' });
    const answered = mdb.repos.inbox.get(first.id)!;
    now += 5 * 60_000;
    endRun();
    endRun();
    endRun();
    expect(mdb.repos.inbox.get(first.id)).toMatchObject({ status: answered.status, context: answered.context });
  });
});
