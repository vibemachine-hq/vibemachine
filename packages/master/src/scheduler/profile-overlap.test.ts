// Dev runs that one scheduler pass starts for tasks with run profiles (VM-1912) are compared with the pass's other runs:
// tasks linked or with overlapping paths are not built in parallel (SPEC §17.35 Auto stream; VM-2478, found by bug hunt
// VM-2222).
import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { runProfileKey, type Project, type Run, type Task } from '@vibem/shared';
import { AccountService } from '../accounts/index.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/bus.js';
import { selectMode } from '../runs/mode.js';
import { RunService } from '../runs/service.js';
import { Scheduler } from './service.js';
import { SecretVault } from '../secrets/vault.js';
import { TaskService } from '../tasks/index.js';
import { memoryDb } from '../../test/db.js';

let mdb: MasterDatabase;
let runs: RunService;
let now: number;
let p: Project;
const tasks = () => new TaskService({ db: mdb });

beforeEach(() => {
  mdb = memoryDb();
  now = Date.now();
  const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  const vault = new SecretVault({ repos: mdb.repos, key: randomBytes(32) });
  vault.put({ name: 'CLAUDE_SETUP_TOKEN', value: 'sk-ant-oat01-abcdef' }); // secret-scan: allow (fake)
  const accounts = new AccountService({ db: mdb, repos: mdb.repos, vault, events });
  accounts.create({ provider: 'claude', name: 'c', kind: 'subscription', secret: 'CLAUDE_SETUP_TOKEN' }, 'owner');
  runs = new RunService({
    db: mdb,
    repos: mdb.repos,
    accounts,
    events,
    connectedNodes: () => mdb.repos.nodes.list(),
    selectMode: (pr, config) => selectMode({ repos: mdb.repos, tasks: tasks() }, pr.id, config, null, now),
  });
  const n = mdb.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never);
  mdb.repos.nodes.update(n.id, { status: 'ready', capacity: { ...n.capacity, max_runs: 8 } } as never);
  mdb.repos.config.put({ cluster: { max_parallel_runs: 8 } } as never);
  p = mdb.repos.projects.create({ slug: 'prof', name: 'prof' } as never);
  mdb.repos.projects.update(p.id, { config_overrides: { workflow: { mode: 'parallel', max_dev_runs: 5 } } } as never);
  p = mdb.repos.projects.get(p.id)!;
});
afterEach(() => mdb.close());

/** What dispatch does with a started dev run (VM-1606): it takes its task, or the next one, and starts it. */
const dispatched = (run: Run): Run => {
  const id = run.task_ids[0] ?? tasks().next(p.id, 'dev', { runId: run.id }).task?.id;
  mdb.repos.runs.update(run.id, {
    status: 'running',
    started_at: new Date(now).toISOString(),
    task_ids: id ? [id] : [],
  } as never);
  if (id) mdb.repos.tasks.update(id, { status: 'in_progress' } as never);
  return mdb.repos.runs.get(run.id) as Run;
};

const scheduler = (dispatch = dispatched) =>
  new Scheduler({
    repos: mdb.repos,
    runs: {
      start: async (...args: Parameters<RunService['start']>) => dispatch(await runs.start(...args)),
    } as never,
    selectMode: (pr, config) => selectMode({ repos: mdb.repos, tasks: tasks() }, pr.id, config, null, now),
    lanes: { open: () => [], hasDevWork: (id, lane) => tasks().next(id, 'dev', { lane }).task !== null },
    profileTask: (pr, lane, except) => {
      const t = tasks().next(pr.id, 'dev', { lane, profile: { except } }).task;
      const key = t ? runProfileKey(t.run_profile) : null;
      return t && key ? { task: t.key, profile: key } : null;
    },
    now: () => now,
  });

const add = (title: string, paths: string[], run_profile: object | null): Task =>
  mdb.repos.tasks.create({ project_id: p.id, title, status: 'ready', paths, run_profile } as never);
const building = () =>
  mdb.repos.tasks
    .list(p.id, { status: 'in_progress' })
    .map((t) => t.title)
    .sort();

it('two profiled tasks that change the same files are not started in one pass', async () => {
  add('hard', ['packages/web/src/pages/**'], { effort: 'max', allow_fallback: false });
  add('cheap', ['packages/web/src/pages/board/**'], { effort: 'low', allow_fallback: false });
  await scheduler().tick();
  expect(building()).toHaveLength(1);
});

it('a profiled task is not started beside the plain task of the same pass that changes the same files', async () => {
  add('plain', ['packages/web/src/pages/**'], null);
  add('hard', ['packages/web/src/pages/board/**'], { effort: 'max', allow_fallback: false });
  await scheduler().tick();
  expect(building()).toHaveLength(1);
});

it('two profiled tasks that change the same files are not started in one pass with the default work cycle', async () => {
  mdb.repos.projects.update(p.id, { config_overrides: {} } as never);
  p = mdb.repos.projects.get(p.id)!;
  add('hard', ['packages/web/src/pages/**'], { effort: 'max', allow_fallback: false });
  add('cheap', ['packages/web/src/pages/board/**'], { effort: 'low', allow_fallback: false });
  await scheduler().tick();
  expect(building()).toHaveLength(1);
});

it('control: once the first one is being built, the next pass leaves the overlapping one waiting', async () => {
  add('hard', ['packages/web/src/pages/**'], { effort: 'max', allow_fallback: false });
  const s = scheduler();
  await s.tick();
  add('cheap', ['packages/web/src/pages/board/**'], { effort: 'low', allow_fallback: false });
  await s.tick();
  expect(building()).toEqual(['hard']);
});

it('control: tasks with separate paths do start in one pass', async () => {
  add('hard', ['packages/web/**'], { effort: 'max', allow_fallback: false });
  add('cheap', ['packages/node/**'], { effort: 'low', allow_fallback: false });
  await scheduler().tick();
  expect(building()).toEqual(['cheap', 'hard']);
});

/** Runs stay queued: the plain one has no task yet, a dedicated one holds the task it was started for. */
const queued = (run: Run): Run => run;
const active = () =>
  mdb.repos.runs
    .list({ project_id: p.id })
    .map((r) => (r.task_ids[0] ? mdb.repos.tasks.get(r.task_ids[0])!.title : 'plain run'))
    .sort();

it('also holds while the runs of the pass wait for their dispatch', async () => {
  add('plain', ['packages/web/src/pages/**'], null);
  add('hard', ['packages/web/src/pages/board/**'], { effort: 'max', allow_fallback: false });
  add('cheap', ['packages/node/**'], { effort: 'low', allow_fallback: false });
  add('pinned', ['packages/node/src/**'], { effort: 'medium', allow_fallback: false });
  await scheduler(queued).tick();
  expect(active()).toEqual(['cheap', 'plain run']);
});

it('the slot goes to a task of the same profile that may run beside the others', async () => {
  add('hard', ['packages/web/**'], { effort: 'max', allow_fallback: false });
  add('cheap', ['packages/web/src/**'], { effort: 'low', allow_fallback: false });
  add('cheap too', ['packages/node/**'], { effort: 'low', allow_fallback: false });
  await scheduler().tick();
  expect(building()).toEqual(['cheap too', 'hard']);
});
