// The scheduler's questions read no closed task (VM-3081): with thousands of them each full read blocked the event loop
// for over 100 ms, several times per pass. The answers stay those of a project that never had the closed work.
import { expect, it, vi } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { selectMode } from '../runs/mode.js';
import { projectCycles } from '../tasks/cycles.js';
import { TaskService } from '../tasks/service.js';

const NOW = Date.parse('2026-12-28T12:00:00.000Z');
const CONFIG = {
  cycle: { max_hours: 4 },
  workflow: { mode: 'parallel', max_dev_runs: 3, max_merge_test_runs: 1, max_review_tasks: 15 },
} as never;

function world(closed: number) {
  const db = memoryDb(NOW);
  const project = db.repos.projects.create({ slug: 'p', name: 'P', key_prefix: 'P' });
  const add = (title: string, status: 'ready' | 'done' | 'cancelled' | 'review' | 'in_progress') =>
    db.repos.tasks.create({ project_id: project.id, title, status });
  const cycle = db.repos.cycles.open(project.id, 0);
  const parent = add('Parent', 'ready');
  db.repos.tasks.create({ project_id: project.id, title: 'Child', status: 'in_progress', parent_id: parent.id });
  for (const status of ['review', 'in_progress'] as const) {
    db.repos.tasks.update(add(`Open ${status}`, status).id, { cycle_seq: cycle.seq });
  }
  for (let i = 0; i < closed; i++) add(`Closed ${i}`, i % 5 ? 'done' : 'cancelled');
  return { db, project, tasks: new TaskService({ db, now: () => NOW }) };
}

it('mode choice, next task and create read only open tasks and answer as without the closed ones', () => {
  const ask = (w: ReturnType<typeof world>) => ({
    choice: selectMode({ repos: w.db.repos, tasks: w.tasks }, w.project.id, CONFIG, null, NOW),
    counts: projectCycles(w.db.repos, w.project.id).filling?.tasks,
    merge: w.tasks.next(w.project.id, 'merge', { explain: true }).reason,
    dev: w.tasks.next(w.project.id, 'dev', { explain: true, lane: null }).reason,
    blocked: w.tasks.blockedParents(w.project.id).length,
  });
  const full = world(60);
  const list = vi.spyOn(full.db.repos.tasks, 'list');
  const asked = ask(full);
  full.tasks.create(full.project.id, { title: 'Something new' }, { kind: 'run', actor: 'run:x' } as never, undefined, {
    checkDuplicates: true,
  });
  const read = list.mock.results.flatMap((r) => r.value as { status: string }[]);
  expect(list).toHaveBeenCalled();
  expect(read.filter((t) => t.status === 'done' || t.status === 'cancelled')).toEqual([]);
  // The two worlds' generated ids differ.
  const plain = (v: unknown) => JSON.parse(JSON.stringify(v).replace(/"[0-9A-Z]{26}"/g, '"id"')) as unknown;
  expect(plain(asked)).toEqual(plain(ask(world(0))));
  expect(asked.counts).toEqual({ in_progress: 1, review: 1, verified: 0, total: 2 });
});

it('finds a recently done red test and a repeated create without the closed tasks', () => {
  const { db, project, tasks } = world(0);
  const who = { kind: 'run', actor: 'run:x' } as never;
  const check = { checkDuplicates: true };
  const first = tasks.create(project.id, { title: 'Red login.test.ts on develop', type: 'bug' }, who, undefined, check);
  db.repos.tasks.update(first.id, { status: 'done', done_at: new Date(NOW).toISOString() });
  expect(
    tasks.create(project.id, { title: 'Red login.test.ts on develop', type: 'bug' }, who, undefined, check).id,
  ).toBe(first.id);
  expect(() =>
    tasks.create(project.id, { title: 'Broken: login.test.ts again', type: 'bug' }, who, undefined, check),
  ).toThrow(/similar to P-/);
});

it('mode choice reads no answered inbox items; the next task still brings its own', () => {
  const { db, project, tasks } = world(0);
  const { id } = db.repos.tasks.create({ project_id: project.id, title: 'Ready', status: 'ready' });
  const item = (task: string) => {
    const i = db.repos.inbox.create({ project_id: project.id, type: 'question', title: 'Q', task_ids: ['x', task] });
    return db.repos.inbox.update(i.id, { status: 'answered' })!.id;
  };
  const mine = item(id);
  item('other');
  const list = vi.spyOn(db.repos.inbox, 'list');
  expect(selectMode({ repos: db.repos, tasks }, project.id, CONFIG, null, NOW).mode).toBe('test');
  expect(list.mock.calls.filter(([f]) => f?.status === 'answered')).toEqual([]);
  const next = tasks.next(project.id, 'dev');
  expect([next.task?.id, next.answers.map((a) => a.id)]).toEqual([id, [mine]]);
});
