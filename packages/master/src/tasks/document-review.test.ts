// VM-2736: a research task (or one that asks for it) whose runs changed only documents closes at review without a
// test run; anything else, or anything unknown, keeps the normal test run.
import type { Project, Run, Task } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/bus.js';
import { DocumentReviews, recordDocChange } from './document-review.js';
import { TaskService } from './service.js';

let mdb: MasterDatabase;
let project: Project;
let tasks: TaskService;
let docs: DocumentReviews;

beforeEach(() => {
  mdb = memoryDb();
  project = mdb.repos.projects.create({ slug: 'p', name: 'P' });
  const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  tasks = new TaskService({ db: mdb, events });
  docs = new DocumentReviews({ repos: mdb.repos, tasks });
  events.subscribe((e) => docs.onEvent(e));
});
afterEach(() => mdb.close());

const add = (over: Partial<Task> = {}) =>
  mdb.repos.tasks.create({ project_id: project.id, title: 'Audit', type: 'research', ...over } as never);

/** A dev run that worked on the task and ended with its branch merged; `paths` null = not listed. */
function endedRun(task: Task, paths: string[] | null, over: Partial<Run['stamps']> = {}): Run {
  const r = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    task_ids: [task.id],
  } as never);
  const at = new Date().toISOString();
  recordDocChange(mdb.repos, r.id, { at, changed: { workspace: paths }, final: true });
  return mdb.repos.runs.update(r.id, {
    status: 'succeeded',
    started_at: at,
    ended_at: at,
    commits: [{ repo: 'workspace', sha: 'abc', message: 'docs' }],
    stamps: { landed_repos: ['workspace'], ...over },
  } as never) as Run;
}

function review(task: Task): Task {
  mdb.repos.tasks.update(task.id, { status: 'in_progress', started_at: new Date().toISOString() });
  tasks.act(mdb.repos.tasks.get(task.id)!, 'review', { kind: 'owner', actor: 'owner' });
  return mdb.repos.tasks.get(task.id)!;
}

const DOC = 'docs/research/audit/findings.md';

describe('document-only review (VM-2736)', () => {
  it('closes a research task with only documents and says why in its history', () => {
    const t = add();
    endedRun(t, [DOC]);
    expect(review(t).status).toBe('done');
    const event = mdb.repos.events.list({ type: 'task.updated' }).find((e) => e.summary?.includes('→ done'));
    expect(event?.summary).toContain('No test run: its run changed only documents');
    expect(event?.data).toMatchObject({ note: expect.stringContaining('task_types.research.test_verification') });
  });

  it.each([
    ['a path outside the documents', [DOC, 'packages/a.ts'], {}],
    ['paths nobody could list', null, {}],
    ['work that is not merged', [DOC], { landed_repos: [] }],
  ])('keeps the test run: %s', (_name, paths, stamps) => {
    const t = add();
    endedRun(t, paths, stamps);
    expect(review(t).status).toBe('review');
  });

  it('counts every run of the task, not only the last one', () => {
    const t = add();
    endedRun(t, ['src/a.ts']);
    endedRun(t, [DOC]);
    expect(review(t).status).toBe('review');
  });

  it('another type opts in; without it, with extra checks or with the setting on it is tested', () => {
    const cases: [Partial<Task>, string][] = [
      [{ type: 'chore' }, 'review'],
      [{ type: 'chore', test_verification: false }, 'done'],
      [{ test_verification: true }, 'review'],
      [{ verification: 'open the page' }, 'review'],
      [{ owner_review: true }, 'verified'],
    ];
    for (const [over, status] of cases) {
      const t = add(over);
      endedRun(t, [DOC]);
      expect(review(t).status, JSON.stringify(over)).toBe(status);
    }
    mdb.repos.projects.update(project.id, {
      config_overrides: { task_types: { research: { test_verification: true } } },
    } as never);
    const t = add();
    endedRun(t, [DOC]);
    expect(review(t).status).toBe('review');
  });

  it('waits for the run-end merge of a research run, then closes', () => {
    const t = add();
    const run = endedRun(t, [DOC], { landed_repos: [] });
    mdb.repos.runs.update(run.id, { status: 'running' } as never);
    expect(review(t).status).toBe('review');
    mdb.repos.runs.update(run.id, { status: 'succeeded', stamps: { landed_repos: ['workspace'] } } as never);
    docs.afterRun(run.id);
    expect(mdb.repos.tasks.get(t.id)?.status).toBe('done');
  });
});
