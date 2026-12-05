// Retrospectives (task VM-15): every N done tasks one research task with the period's failures.
import type { Project, Task } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/index.js';
import { RETRO_LABEL, RetrospectiveService } from './retrospective.js';
import { TaskService, type TaskActor } from './service.js';

const owner: TaskActor = { kind: 'owner', actor: 'owner' };
let mdb: MasterDatabase;
let bus: EventBus;
let tasks: TaskService;
let project: Project;
let off: () => void;

beforeEach(() => {
  mdb = memoryDb();
  bus = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  tasks = new TaskService({ db: mdb, events: bus });
  project = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
  const retro = new RetrospectiveService({ repos: mdb.repos, tasks });
  off = bus.subscribe((event) => retro.onEvent(event));
});
afterEach(() => {
  off();
  mdb.close();
});

const retros = () => mdb.repos.tasks.list(project.id).filter((t) => t.labels.includes(RETRO_LABEL));
const fresh = (t: Task) => mdb.repos.tasks.get(t.id)!;

/** Creates a task and walks it to done (optionally rejected once on the way). */
function finish(title: string, opts: { reject?: string } = {}): Task {
  let t = tasks.create(project.id, { title }, owner);
  t = tasks.act(t, 'start', owner);
  t = tasks.act(t, 'review', owner);
  if (opts.reject) {
    t = tasks.act(t, 'reject', owner, opts.reject);
    t = tasks.act(fresh(t), 'start', owner);
    t = tasks.act(t, 'review', owner);
  }
  return tasks.act(fresh(t), 'done', owner);
}

describe('retrospectives (VM-15)', () => {
  it('is off by default: no retrospective however many tasks are done', () => {
    for (let i = 0; i < 6; i++) finish(`task ${i}`);
    expect(retros()).toEqual([]);
  });

  it('files one research task after every N done tasks with the period facts; one open at a time', () => {
    mdb.repos.config.put({ retrospective: { every_tasks: 5 } });
    finish('first', { reject: 'tests fail on the phone layout' });
    for (let i = 2; i <= 4; i++) finish(`task ${i}`);
    expect(retros()).toEqual([]);
    const run = mdb.repos.runs.create({
      project_id: project.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'failed',
    });
    mdb.repos.runs.update(run.id, { reason: 'exit 134: out of pids' });
    tasks.create(project.id, { title: 'Flaky e2e on settings', type: 'bug' }, {
      ...owner,
      kind: 'run',
      runId: run.id,
      mode: 'test',
    } as TaskActor);
    finish('task 5');

    const [retro] = retros();
    expect(retros()).toHaveLength(1);
    expect(retro).toMatchObject({
      type: 'research',
      status: 'ready',
      priority: 3,
      title: 'Retrospective: the last 5 done tasks',
      source: 'controller',
      allow_tasks: true,
    });
    const d = retro!.description;
    expect(d).toContain('## Done tasks (5)');
    expect(d).toMatch(/SHO-1 first \(feature, 2 attempts/);
    expect(d).toContain('## Rejected by test runs or the owner (1)');
    expect(d).toContain('SHO-1 by owner: tests fail on the phone layout');
    expect(d).toContain(`${run.id} dev failed: exit 134: out of pids`);
    expect(d).toContain('## Bugs filed by runs (1)');
    expect(d).toMatch(/Flaky e2e on settings \(ready\)/);
    expect(d).toContain('--label retro-proposal');
    expect(retro!.acceptance.length).toBe(2);

    // While it is open, more done tasks file nothing new.
    for (let i = 6; i <= 11; i++) finish(`task ${i}`);
    expect(retros()).toHaveLength(1);
    // Closing it completes the next period at once: the 6 tasks done meanwhile (the retrospective itself not counted).
    tasks.act(tasks.act(tasks.act(fresh(retro!), 'start', owner), 'review', owner), 'done', owner);
    expect(retros()).toHaveLength(2);
    const second = retros().find((t) => t.id !== retro!.id)!;
    expect(second.title).toBe('Retrospective: the last 6 done tasks');
    expect(second.description).not.toContain(' first ');
    expect(second.description).toContain('## Rejected by test runs or the owner (0)');
    expect(second.description).not.toContain('Retrospective:');
    // Fewer than N done since the second one was filed: nothing more.
    tasks.act(fresh(second), 'cancel', owner);
    finish('task 12');
    expect(retros()).toHaveLength(2);
  });

  it('turned on in a project with history: the first one looks back one period only', () => {
    for (let i = 1; i <= 8; i++) finish(`old ${i}`);
    mdb.repos.config.put({ retrospective: { every_tasks: 5 } });
    finish('new 1');
    const [retro] = retros();
    expect(retro!.title).toBe('Retrospective: the last 5 done tasks');
    expect(retro!.description).toContain('new 1');
    expect(retro!.description).not.toContain('old 4 ');
  });

  it('a project override turns it on for one project only', () => {
    const other = mdb.repos.projects.create({ slug: 'blog', name: 'Blog' });
    mdb.repos.projects.update(project.id, { config_overrides: { retrospective: { every_tasks: 5 } } });
    for (let i = 0; i < 5; i++) finish(`task ${i}`);
    for (let i = 0; i < 5; i++) {
      const t = tasks.create(other.id, { title: `b${i}` }, owner);
      tasks.act(tasks.act(tasks.act(t, 'start', owner), 'review', owner), 'done', owner);
    }
    expect(retros()).toHaveLength(1);
    expect(mdb.repos.tasks.list(other.id).filter((t) => t.labels.includes(RETRO_LABEL))).toEqual([]);
  });
});
