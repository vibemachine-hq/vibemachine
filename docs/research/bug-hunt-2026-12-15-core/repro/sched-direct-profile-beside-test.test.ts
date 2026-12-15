// VM-1993: workflow.mode direct, only profiled dev tasks (VM-1912) ready and tasks in review: `directStarts` takes the
// verify fallback (a test session) and the profile path adds a dev run beside it; the fallback also ignores
// `merging` (VM-1141: no test session while merges of ended runs are in flight).
// Expected: SPEC §6.2 "Direct mode phases": dev, merge and test never overlap; §17.35 "In direct a test pass runs alone";
// scheduler/service.ts: a test session waits while merges of ended runs are in flight (VM-1141).
import { randomBytes } from 'node:crypto';
import type { Project } from '@vibem/shared';
import { runProfileKey } from '../../../../packages/shared/src/index.js';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { memoryDb } from '../../../../packages/master/test/db.js';
import { AccountService } from '../../../../packages/master/src/accounts/index.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/bus.js';
import { selectMode } from '../../../../packages/master/src/runs/mode.js';
import { RunService } from '../../../../packages/master/src/runs/service.js';
import { SecretVault } from '../../../../packages/master/src/secrets/vault.js';
import { TaskService } from '../../../../packages/master/src/tasks/index.js';
import { Scheduler } from '../../../../packages/master/src/scheduler/service.js';

let mdb: MasterDatabase;
let runs: RunService;
let now: number;

beforeEach(() => {
  mdb = memoryDb();
  const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  const vault = new SecretVault({ repos: mdb.repos, key: randomBytes(32) });
  vault.put({ name: 'CLAUDE_SETUP_TOKEN', value: 'sk-ant-oat01-abcdef' }); // secret-scan: allow (fake)
  const accounts = new AccountService({ db: mdb, repos: mdb.repos, vault, events });
  accounts.create({ provider: 'claude', name: 'c', kind: 'subscription', secret: 'CLAUDE_SETUP_TOKEN' }, 'owner');
  const n = mdb.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never);
  mdb.repos.nodes.update(n.id, { status: 'ready', capacity: { ...n.capacity, max_runs: 8 } } as never);
  mdb.repos.config.put({ cluster: { max_parallel_runs: 8 } } as never);
  now = Date.now();
  runs = new RunService({
    db: mdb,
    repos: mdb.repos,
    accounts,
    events,
    connectedNodes: () => mdb.repos.nodes.list(),
    selectMode: (p: Project, config: never) =>
      selectMode({ repos: mdb.repos, tasks: new TaskService({ db: mdb }) }, p.id, config, null, now),
  });
});
afterEach(() => mdb.close());

async function setup(merging = false) {
  const p = mdb.repos.projects.create({
    slug: 'prof',
    name: 'prof',
    config_overrides: { workflow: { mode: 'direct', max_dev_runs: 3 } },
  } as never) as Project;
  // The dev phase's run handed a task in and ended; the next ready task wants effort max (a run profile).
  const dev = await runs.start(p, { mode: 'dev' }, 'owner');
  mdb.repos.runs.update(dev.id, { status: 'running', started_at: new Date(now - 30 * 60_000).toISOString() });
  runs.end(mdb.repos.runs.get(dev.id)!, 'succeeded', 'done', 'test');
  mdb.repos.tasks.create({ project_id: p.id, title: 'handed in', status: 'review' } as never);
  mdb.repos.tasks.create({
    project_id: p.id,
    title: 'hard one',
    status: 'ready',
    run_profile: { effort: 'max', allow_fallback: false },
  } as never);

  const tasks = () => new TaskService({ db: mdb });
  return new Scheduler({
    repos: mdb.repos,
    runs,
    selectMode: (pr, config) => selectMode({ repos: mdb.repos, tasks: tasks() }, pr.id, config, null, now),
    now: () => now,
    merging: () => merging,
    // As app.ts wires them: the plain stream's work and the profile question of `tasks/next`.
    lanes: { open: () => [], hasDevWork: (id, lane) => tasks().next(id, 'dev', { lane }).task !== null },
    profileTask: (pr, lane, except) => {
      const t = tasks().next(pr.id, 'dev', { lane, profile: { except } }).task;
      const key = t ? runProfileKey(t.run_profile) : null;
      return t && key ? { task: t.key, profile: key } : null;
    },
  });
}

it('direct mode: a profiled dev task and a review task never start a dev run and a test session together', async () => {
  const pass = await (await setup()).tick();
  const modes = pass.started.map((x) => x.mode).sort();
  expect(modes, 'dev and test started together in workflow.mode direct').not.toEqual(['dev', 'test']);
  expect(modes.includes('dev') && modes.includes('test')).toBe(false);
});

it('direct mode: the fallback test session waits while merges of ended runs are in flight (VM-1141)', async () => {
  const pass = await (await setup(true)).tick();
  expect(
    pass.started.map((x) => x.mode),
    'a test session started on a merge_to the in-flight merges have not reached',
  ).not.toContain('test');
});
