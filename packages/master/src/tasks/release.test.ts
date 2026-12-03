// Releasing a run's tasks (task VM-128): an in_progress task whose run ended goes back to ready (handoff kept, a line
// naming the run, attempts + 1 only for failed runs); orphans are reconciled; the next dev pick gets the task.
import type { Run, RunStatus, Task } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/bus.js';
import { TaskService } from './index.js';
import { reconcileOrphanTasks, releaseRunTasks, reopenUnmergedReview } from './release.js';

let db: MasterDatabase;
let events: EventBus;
let projectId: string;
let now: number;

beforeEach(() => {
  db = memoryDb();
  events = new EventBus({ repos: db.repos, transaction: db.transaction });
  projectId = db.repos.projects.create({ slug: 'p', name: 'P' }).id;
  now = Date.now();
});
afterEach(() => db.close());

const deps = () => ({ repos: db.repos, events, now: () => now });

function held(status: RunStatus, title = 'work'): { task: Task; run: Run } {
  const task = db.repos.tasks.create({ project_id: projectId, title } as never);
  const run = db.repos.runs.create({
    project_id: projectId,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
  }) as Run;
  db.repos.tasks.update(task.id, { status: 'in_progress', handoff: 'half done: API ready, UI missing' });
  const withTask = db.repos.runs.update(run.id, { task_ids: [task.id], status }) as Run;
  return { task: db.repos.tasks.get(task.id)!, run: withTask };
}

describe('releaseRunTasks (task VM-128)', () => {
  it('every terminal state releases; attempts count only for failed runs; handoff kept with the run named', () => {
    for (const status of ['succeeded', 'failed', 'stopped', 'lost', 'yielded', 'limited'] as RunStatus[]) {
      const { task, run } = held(status, status);
      const [released] = releaseRunTasks(deps(), run, 'the session ended');
      expect(released, status).toMatchObject({
        status: 'ready',
        attempts: task.attempts + (status === 'failed' ? 1 : 0),
      });
      expect(released!.handoff).toMatch(new RegExp(`^Released from run ${run.id} \\(${status}: the session ended\\)`));
      expect(released!.handoff).toContain('half done: API ready, UI missing');
    }
    const ev = db.repos.events
      .list({ type: 'task.updated' })
      .find((e) => (e.data as { action?: string }).action === 'released');
    expect(ev?.data).toMatchObject({ action: 'released', from: 'in_progress', to: 'ready' });
  });

  it('a run a node refused at start (required mount gone) counts no attempt (VM-226)', () => {
    const { task, run } = held('failed');
    const [released] = releaseRunTasks(
      deps(),
      run,
      'placement refused on this node: required mount /srv/datasets → /data: source /srv/datasets is missing on this node',
    );
    expect(released).toMatchObject({ status: 'ready', attempts: task.attempts });
    const ev = db.repos.events.list({ type: 'task.updated' }).find((e) => e.task_id === task.id);
    expect(ev?.data).toMatchObject({ attempt_counted: false });
  });

  it('an idle (resumable) session keeps its task; a task another active run holds stays; other statuses untouched', () => {
    const { task, run } = held('idle');
    expect(releaseRunTasks(deps(), run, 'idle')).toEqual([]);
    expect(db.repos.tasks.get(task.id)!.status).toBe('in_progress');
    const second = held('succeeded');
    const other = db.repos.runs.create({
      project_id: projectId,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
    });
    db.repos.runs.update(other.id, { task_ids: [second.task.id] });
    expect(releaseRunTasks(deps(), second.run, 'done')).toEqual([]);
    const reviewed = held('succeeded');
    db.repos.tasks.update(reviewed.task.id, { status: 'review' });
    expect(releaseRunTasks(deps(), reviewed.run, 'done')).toEqual([]);
  });

  it('RunService.end releases (through the real end path) and the next dev pick gets the task', async () => {
    const { RunService } = await import('../runs/service.js');
    const runs = new RunService({ db, repos: db.repos, events } as never);
    const { task, run } = held('running');
    runs.end(run, 'succeeded', 'paused for the M5 check', 'node');
    expect(db.repos.tasks.get(task.id)!.status).toBe('ready');
    expect(new TaskService({ db }).next(projectId, 'dev').task?.id).toBe(task.id);
  });

  it('reconciliation releases in_progress tasks no active run holds, after a grace for hand-moved tasks', () => {
    const lost = held('running');
    db.repos.runs.update(lost.run.id, { status: 'lost' }); // the master restarted; no end event released it
    const active = held('running');
    const byHand = db.repos.tasks.create({ project_id: projectId, title: 'moved by the owner' } as never);
    db.repos.tasks.update(byHand.id, { status: 'in_progress' });
    now = Date.parse(db.repos.tasks.get(byHand.id)!.updated_at); // the test database has its own clock
    expect(reconcileOrphanTasks(deps())).toEqual([]); // within the grace
    now += 31 * 60_000;
    const released = reconcileOrphanTasks(deps());
    expect(released.map((t) => t.id).sort()).toEqual([lost.task.id, byHand.id].sort());
    expect(db.repos.tasks.get(active.task.id)!.status).toBe('in_progress');
    expect(db.repos.tasks.get(byHand.id)!.handoff).toMatch(/^Released at .*: no run holds it/);
  });
});

describe('reopenUnmergedReview (VM-632)', () => {
  function reviewed(status: RunStatus, mode: Run['mode'] = 'dev', pushed = false): { task: Task; run: Run } {
    const task = db.repos.tasks.create({ project_id: projectId, title: `${mode} ${status}` } as never);
    db.repos.tasks.update(task.id, { status: 'review', handoff: 'done: feature and tests' });
    const run = db.repos.runs.create({
      project_id: projectId,
      mode,
      provider: 'claude',
      model: 'm',
      effort: 'low',
      task_ids: [task.id],
    } as never) as Run;
    const ended = db.repos.runs.update(run.id, {
      status,
      ...(pushed
        ? { branches: { workspace: `vibem/run-${run.id}` }, commits: [{ repo: 'workspace', sha: 'a', message: 'x' }] }
        : {}),
    } as never) as Run;
    return { task: db.repos.tasks.get(task.id)!, run: ended };
  }

  it('lost or failed dev/merge runs put their review tasks back to ready with a note, no attempt counted', () => {
    for (const [status, mode] of [
      ['lost', 'dev'],
      ['failed', 'dev'],
      ['lost', 'merge'],
    ] as const) {
      const { task, run } = reviewed(status, mode);
      const [back] = reopenUnmergedReview(deps(), run, 'the node restarted');
      expect(back, `${mode} ${status}`).toMatchObject({ status: 'ready', attempts: task.attempts });
      expect(back!.handoff).toMatch(
        new RegExp(`^Back from review: run ${run.id} ended ${status} \\(the node restarted\\)`),
      );
      expect(back!.handoff).toContain('may still salvage');
      expect(back!.handoff).toContain('done: feature and tests');
    }
    const ev = db.repos.events
      .list({ type: 'task.updated' })
      .find((e) => (e.data as { from?: string }).from === 'review');
    expect(ev?.data).toMatchObject({ action: 'released', from: 'review', to: 'ready', attempt_counted: false });
  });

  it('names the branch a failed run pushed', () => {
    const { run } = reviewed('failed', 'dev', true);
    const [back] = reopenUnmergedReview(deps(), run, 'exit 1');
    expect(back!.handoff).toContain(`pushed branch \`vibem/run-${run.id}\` (workspace) holds the work`);
  });

  it('merged outcomes, test runs and tasks another active run holds are left alone', () => {
    for (const status of ['succeeded', 'stopped', 'limited'] as RunStatus[]) {
      const { task, run } = reviewed(status);
      expect(reopenUnmergedReview(deps(), run, 'x'), status).toEqual([]);
      expect(db.repos.tasks.get(task.id)!.status).toBe('review');
    }
    const test = reviewed('lost', 'test');
    expect(reopenUnmergedReview(deps(), test.run, 'x')).toEqual([]);
    const { task, run } = reviewed('lost');
    const other = db.repos.runs.create({
      project_id: projectId,
      mode: 'test',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
      task_ids: [task.id],
    } as never);
    expect(other.status).toBe('running');
    expect(reopenUnmergedReview(deps(), run, 'x')).toEqual([]);
    expect(db.repos.tasks.get(task.id)!.status).toBe('review');
  });
});
