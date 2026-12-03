// Stuck-in-review watchdog (task VM-138): a task in review past `review.stale_after_hours` or after two test runs
// without verify/reject raises one low-urgency inbox item with its handoff; it resolves once the task leaves review.
import type { Run, Task } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/bus.js';
import { ReviewWatchdog } from './review-watchdog.js';

let db: MasterDatabase;
let events: EventBus;
let projectId: string;
let now: number;
const H = 3_600_000;

beforeEach(() => {
  db = memoryDb();
  events = new EventBus({ repos: db.repos, transaction: db.transaction });
  projectId = db.repos.projects.create({ slug: 'p', name: 'P' }).id;
  now = Date.parse('2026-11-24T10:05:00.000Z'); // the DB's fake clock starts at 10:00, 1 s per call
});
afterEach(() => db.close());

const watchdog = () => new ReviewWatchdog({ repos: db.repos, events, now: () => now });

function toReview(title = 'checkout'): Task {
  const task = db.repos.tasks.create({ project_id: projectId, title } as never);
  const updated = db.repos.tasks.update(task.id, { status: 'review', handoff: 'Done: API. Verify: pnpm test.' })!;
  events.publish({
    type: 'task.updated',
    project_id: projectId,
    actor: 'run:R0',
    task_id: task.id,
    summary: 'to review',
    data: { task: updated, action: 'review', from: 'in_progress', to: 'review' } as never,
  });
  return updated;
}

function testRun(task: Task, how: 'held' | 'acted' | 'other'): Run {
  const run = db.repos.runs.create({
    project_id: projectId,
    mode: 'test',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
  }) as Run;
  if (how === 'acted') {
    events.publish({
      type: 'task.updated',
      project_id: projectId,
      actor: `run:${run.id}`,
      task_id: task.id,
      summary: 'handoff written',
      data: { fields: ['handoff'] },
    });
  }
  return db.repos.runs.update(run.id, {
    status: 'succeeded',
    ...(how === 'held' ? { task_ids: [task.id] } : {}),
  }) as Run;
}

const stuckItems = () =>
  db.repos.inbox.list({ project_id: projectId }).filter((i) => i.dedup_key?.startsWith('review-stuck:'));

describe('ReviewWatchdog (task VM-138)', () => {
  it('raises one low-urgency item with the handoff after review.stale_after_hours (default 6), never twice', () => {
    const task = toReview();
    now += 5 * H;
    expect(watchdog().sweep().raised).toEqual([]);
    now += 1.5 * H;
    const [item] = watchdog().sweep().raised;
    expect(item).toMatchObject({
      type: 'health',
      urgency: 'low',
      status: 'open',
      task_ids: [task.id],
      title: `Stuck in review: ${task.key} checkout`,
    });
    expect(item!.context).toMatch(/in review for 6 h/);
    expect(item!.context).toContain('Last handoff:\nDone: API. Verify: pnpm test.');
    expect(db.repos.events.list({ type: 'inbox.created' })).toHaveLength(1);
    now += 10 * H;
    expect(watchdog().sweep().raised).toEqual([]);
    expect(stuckItems()).toHaveLength(1);
  });

  it('two test runs that held or acted on it without verify/reject raise it before the time limit', () => {
    const task = toReview();
    testRun(task, 'held');
    testRun(task, 'other');
    expect(watchdog().sweep().raised).toEqual([]);
    const second = testRun(task, 'acted');
    const [item] = watchdog().sweep().raised;
    expect(item!.context).toMatch(/2 test runs looked at it without verify or reject/);
    expect(item!.context).toContain(second.id);
  });

  it('resolves the item when the task leaves review; a new review episode may raise again', () => {
    const task = toReview();
    now += 7 * H;
    watchdog().sweep();
    db.repos.tasks.update(task.id, { status: 'done' });
    const { resolved } = watchdog().sweep();
    expect(resolved).toHaveLength(1);
    expect(resolved[0]!.context).toMatch(/Resolved: .* is done now/);
    // Back in review later: a new episode, a new item once it is stuck again.
    db.repos.tasks.update(task.id, { status: 'in_progress' });
    events.publish({
      type: 'task.updated',
      project_id: projectId,
      actor: 'run:R9',
      task_id: task.id,
      summary: 'to review',
      data: { from: 'in_progress', to: 'review' },
    });
    db.repos.tasks.update(task.id, { status: 'review' });
    now = Date.parse(db.repos.events.list({ type: 'task.updated', limit: 1 })[0]!.ts) + 60_000;
    expect(watchdog().sweep().raised).toEqual([]);
    now += 7 * H;
    expect(watchdog().sweep().raised).toHaveLength(1);
    expect(stuckItems()).toHaveLength(2);
  });

  it('off with review.stale_after_hours: null (project override); the project setting wins', () => {
    toReview();
    db.repos.projects.update(projectId, { config_overrides: { review: { stale_after_hours: null } } } as never);
    now += 100 * H;
    expect(watchdog().sweep().raised).toEqual([]);
    db.repos.projects.update(projectId, { config_overrides: { review: { stale_after_hours: 200 } } } as never);
    expect(watchdog().sweep().raised).toEqual([]);
    now += 101 * H;
    expect(watchdog().sweep().raised).toHaveLength(1);
  });

  it('skips a parent with open subtasks and resolves its earlier item (task VM-247)', () => {
    const parent = toReview('parent');
    const child = db.repos.tasks.create({ project_id: projectId, title: 'part', parent_id: parent.id } as never);
    now += 7 * H;
    expect(watchdog().sweep().raised).toEqual([]);
    // A subtask in review keeps it open by default; with complete_parent_on: review it counts as settled.
    db.repos.tasks.update(child.id, { status: 'review' });
    expect(
      watchdog()
        .sweep()
        .raised.map((i) => i.title),
    ).toEqual([expect.stringContaining('part')]);
    db.repos.projects.update(projectId, { config_overrides: { review: { complete_parent_on: 'review' } } } as never);
    expect(
      watchdog()
        .sweep()
        .raised.map((i) => i.title),
    ).toEqual([expect.stringContaining('parent')]);
    // An item raised before the parent got an open subtask is resolved (the child's own item: it left review).
    db.repos.tasks.update(child.id, { status: 'ready' });
    const { resolved, raised } = watchdog().sweep();
    expect(raised).toEqual([]);
    const parentItem = resolved.find((i) => i.title.endsWith('parent'));
    expect(parentItem?.context).toMatch(/waits for its open subtasks/);
    expect(resolved.find((i) => i.title.endsWith('part'))?.context).toMatch(/is ready now/);
  });
});
