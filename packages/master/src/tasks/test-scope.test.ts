// VM-2984: a test session beside dev is offered (and may verify) only work its checkout holds. A run's merge can land
// long after the run ended and its tasks reached review (held for the owner's approval): that work waits for the next
// session, and no session is offered it while the merge is still queued.
import type { Run, RunMode, RunStatus, Task } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { MasterDatabase } from '../db/index.js';
import { HttpError } from '../errors.js';
import { TaskService, type TaskActor } from './index.js';

let db: MasterDatabase;
let svc: TaskService;
let projectId: string;

beforeEach(() => {
  // Near the real clock: `unmergedReview` looks at the runs of the last two days by Date.now().
  db = memoryDb(Date.now() - 3600_000);
  svc = new TaskService({ db });
  projectId = db.repos.projects.create({ slug: 'p', name: 'P' }).id;
  db.repos.projects.update(projectId, { config_overrides: { workflow: { mode: 'parallel' } } } as never);
});
afterEach(() => db.close());

const at = () => new Date(db.clock!()).toISOString();
const as = (r: Run): TaskActor => ({ kind: 'run', actor: `run:${r.id}`, runId: r.id, mode: r.mode });
const fresh = (t: Task) => db.repos.tasks.get(t.id)!;
const next = (r: Run) => svc.next(projectId, 'test', { runId: r.id }).task?.key ?? null;

function run(mode: RunMode, status: RunStatus = 'running', taskIds: string[] = []): Run {
  const r = db.repos.runs.create({
    project_id: projectId,
    mode,
    provider: 'claude',
    model: 'm',
    effort: 'low',
    task_ids: taskIds,
  } as never);
  return db.repos.runs.update(r.id, { status } as never) as Run;
}
const end = (r: Run) => db.repos.runs.update(r.id, { status: 'succeeded', ended_at: at() } as never);

/** A dev run did the task and ended; its merge has not landed. */
function built(title: string, extra: object = {}): { t: Task; dev: Run } {
  const t = db.repos.tasks.create({ project_id: projectId, title, status: 'ready', ...extra } as never);
  const dev = run('dev');
  svc.act(t, 'start', as(dev));
  svc.act(fresh(t), 'review', as(dev));
  end(dev);
  return { t, dev };
}
const landed = (r: Run, status = 'merged') =>
  db.repos.events.append({
    type: 'run.merged',
    actor: 'system',
    project_id: projectId,
    run_id: r.id,
    data: { repo: 'workspace', base: 'develop', branch: `vibem/run-${r.id}`, result: { status, sha: 'a'.repeat(40) } },
  });
const reason = (fn: () => unknown): unknown => {
  try {
    fn();
    return null;
  } catch (err) {
    return err instanceof HttpError ? (err.details as { reason?: string } | undefined)?.reason : err;
  }
};

describe('a run merged after the test session started (VM-2984)', () => {
  it('its task waits for the next session; verify and reject are refused in this one', () => {
    const { t, dev } = built('held for the owner');
    const early = run('test');
    landed(dev);
    expect(next(early)).toBeNull();
    expect(reason(() => svc.act(fresh(t), 'verify', as(early), 'ok'))).toBe('not_in_checkout');
    expect(reason(() => svc.act(fresh(t), 'reject', as(early), 'not fixed'))).toBe('not_in_checkout');
    expect(fresh(t).status).toBe('review');
    const later = run('test');
    expect(next(later)).toBe(t.key);
    expect(svc.act(fresh(t), 'verify', as(later), 'ok').status).toBe('done');
  });

  it('while the merge is queued no session is offered it', () => {
    const { t, dev } = built('approved, merge queued');
    db.repos.runs.update(dev.id, { stamps: { merge_pending: [{ id: 'm1', at: at() }] } } as never);
    const x = run('test');
    expect(next(x)).toBeNull();
    // It lands during the session: still not in its checkout.
    landed(dev);
    db.repos.runs.update(dev.id, { unstamp: ['merge_pending'] } as never);
    expect(next(x)).toBeNull();
    expect(next(run('test'))).toBe(t.key);
  });

  it('work merged before the session is offered: at the run end, on review, or already there', () => {
    const atEnd = built('merged at the run end');
    landed(atEnd.dev);
    const onReview = built('merged on review');
    db.repos.tasks.update(onReview.t.id, {
      merged: { workspace: { sha: 'b'.repeat(40), at: at(), run_id: onReview.dev.id, base: 'develop', paths: [] } },
    } as never);
    const there = built('nothing new to merge');
    const x = run('test');
    // The run's leftovers land later, and a merge that moved nothing says nothing about the checkout.
    landed(onReview.dev);
    landed(there.dev, 'up_to_date');
    const got: (string | null)[] = [];
    for (let i = 0; i < 4; i++) {
      const key = next(x);
      got.push(key);
      if (key) svc.act(db.repos.tasks.getByKey(key)!, 'verify', as(x), 'ok');
    }
    expect(got).toEqual([atEnd.t.key, onReview.t.key, there.t.key, null]);
  });

  it('a conflicting branch lands with its merge task: the task waits as well', () => {
    const merge = db.repos.tasks.create({
      project_id: projectId,
      title: 'Merge the branch',
      type: 'merge',
      status: 'done',
    } as never);
    const { t } = built('conflicted');
    db.repos.tasks.update(t.id, { depends_on: [merge.id] } as never);
    const merger = run('merge', 'running', [merge.id]);
    end(merger);
    const x = run('test');
    landed(merger);
    expect(next(x)).toBeNull();
    expect(next(run('test'))).toBe(t.key);
  });
});
