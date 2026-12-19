// VM-2175: VM-2168 (review) depended on VM-2173, a CI bug the provider sync cancelled. No test run ever took VM-2168
// (22 h), its parent VM-2166 waited for it, and `vibem run mode` named only the parent's open subtask. A cancelled
// dependency never moves again: it no longer holds a review task's test; what still holds one is listed with why.
import type { Project } from '@vibem/shared';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { MasterDatabase } from '../db/index.js';
import { selectMode } from '../runs/mode.js';
import { TaskService } from './index.js';

let mdb: MasterDatabase;
let tasks: TaskService;
const config = { cycle: { max_hours: 2 }, workflow: { mode: 'direct' } } as never;

beforeAll(() => {
  mdb = memoryDb();
  tasks = new TaskService({ db: mdb });
});
afterAll(() => mdb.close());

const project = (slug: string) =>
  mdb.repos.projects.create({
    slug,
    name: slug,
    config_overrides: { workflow: { mode: 'direct' }, cycle: { max_hours: 2 } },
  } as never) as Project;

const add = (p: Project, fields: Record<string, unknown>) =>
  mdb.repos.tasks.create({ project_id: p.id, title: String(fields.title ?? 'task'), ...fields } as never);

it('a review task whose dependency was cancelled is tested; its parent waits only for that test', () => {
  const p = project('vm2168');
  const parent = add(p, { title: 'macOS install', status: 'ready' });
  const ci = add(p, { title: 'CI failed: Native bundle darwin', type: 'bug', status: 'cancelled', labels: ['ci'] });
  const sub = add(p, { title: 'darwin bundle', status: 'review', parent_id: parent.id, depends_on: [ci.id] });

  expect(tasks.next(p.id, 'test').task?.id).toBe(sub.id);
  const choice = selectMode({ repos: mdb.repos, tasks }, p.id, config, null, Date.now());
  expect(choice.mode).toBe('test');
  expect(choice.inputs?.test_held).toBeUndefined();
  // Dev work keeps waiting for a cancelled dependency as before: only the test of finished work is released.
  const devTask = add(p, { title: 'later work', status: 'ready', depends_on: [ci.id] });
  expect(tasks.next(p.id, 'dev', { explain: true }).reason).toContain(`waits for ${ci.key} (cancelled)`);
  mdb.repos.tasks.update(devTask.id, { status: 'cancelled' });
});

it('a cancelled merge task still holds its review task (its branch did not merge); run mode names the task and why', () => {
  const p = project('mergeheld');
  const merge = add(p, { title: 'merge run branch', type: 'merge', status: 'cancelled' });
  const x = add(p, { title: 'feature X', status: 'review', depends_on: [merge.id] });
  const parent = add(p, { title: 'epic', status: 'ready' });
  const sub = add(p, { title: 'feature Y', status: 'review', parent_id: parent.id, depends_on: [x.id] });

  expect(tasks.next(p.id, 'test').task).toBeNull();
  const choice = selectMode({ repos: mdb.repos, tasks }, p.id, config, null, Date.now());
  expect(choice.mode).toBeNull();
  // Both the dev blocker (the parent's open subtask) and the test blockers are in the reason.
  expect(choice.reason).toContain(`ready dev tasks wait: ${parent.key} has open subtasks ${sub.key} (review)`);
  expect(choice.reason).toContain(
    `; test waits: no task in review can be verified now: ${x.key} waits for ${merge.key}`,
  );
  expect(choice.inputs?.review_skipped).toEqual(
    expect.arrayContaining([
      { key: x.key, reason: expect.stringContaining(`${x.key} waits for ${merge.key} (cancelled)`) },
      { key: sub.key, reason: expect.stringContaining(`${sub.key} waits for ${x.key}`) },
    ]),
  );
});
