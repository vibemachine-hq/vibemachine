// `GET /scheduler` counts a work run kept on a usage limit (VM-1677) like a pass does (VM-2035): a project whose stream it
// holds waits for the limit and is not "about to start" (VM-2485, found by bug hunt VM-2222).
import { randomBytes } from 'node:crypto';
import type { Config, Project, Run } from '@vibem/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { AccountService } from '../accounts/index.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/bus.js';
import { isLimitKept } from '../runs/limit-resume.js';
import { selectMode } from '../runs/mode.js';
import { RunService } from '../runs/service.js';
import { Scheduler } from './service.js';
import { SecretVault } from '../secrets/vault.js';
import { TaskService } from '../tasks/index.js';
import { memoryDb } from '../../test/db.js';

let mdb: MasterDatabase;
let runs: RunService;
let now: number;
const choose = (p: Project, config: Config) =>
  selectMode({ repos: mdb.repos, tasks: new TaskService({ db: mdb }) }, p.id, config, null, now);

beforeEach(() => {
  mdb = memoryDb();
  const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  const vault = new SecretVault({ repos: mdb.repos, key: randomBytes(32) });
  vault.put({ name: 'CLAUDE_SETUP_TOKEN', value: 'sk-ant-oat01-abcdef' }); // secret-scan: allow (fake)
  const accounts = new AccountService({ db: mdb, repos: mdb.repos, vault, events });
  accounts.create({ provider: 'claude', name: 'c', kind: 'subscription', secret: 'CLAUDE_SETUP_TOKEN' }, 'owner');
  const n = mdb.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never);
  mdb.repos.nodes.update(n.id, { status: 'ready', capacity: { ...n.capacity, max_runs: 5 } } as never);
  now = Date.now();
  runs = new RunService({
    db: mdb,
    repos: mdb.repos,
    accounts,
    events,
    connectedNodes: () => mdb.repos.nodes.list(),
    selectMode: choose,
  });
});
afterEach(() => mdb.close());

const UNTIL = '2026-12-24T18:00:00.000Z';
const scheduler = () =>
  new Scheduler({
    repos: mdb.repos,
    runs,
    selectMode: choose,
    limitedUntil: () => UNTIL,
    lanes: {
      open: () => [],
      hasDevWork: (id, lane) => new TaskService({ db: mdb }).next(id, 'dev', { lane }).task !== null,
    },
    now: () => now,
  });

/** A project with a ready task; with `kept` its other task is held by a dev run kept on a usage limit. */
function project(kept: boolean, workflow: object = { mode: 'direct' }): Project {
  const p = mdb.repos.projects.create({
    slug: 'a',
    name: 'a',
    config_overrides: { workflow },
  } as never);
  mdb.repos.tasks.create({ project_id: p.id, title: 'second', status: 'ready' } as never);
  if (kept) {
    const t = mdb.repos.tasks.create({ project_id: p.id, title: 'first', status: 'in_progress' } as never);
    const run = mdb.repos.runs.create({
      project_id: p.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
      task_ids: [t.id],
    } as never);
    mdb.repos.runs.update(run.id, {
      status: 'idle',
      started_at: new Date(now - 3_600_000).toISOString(),
      session_ref: 'S1',
      reason: 'usage limit (five_hour) — the session is kept',
    } as never);
    expect(isLimitKept(mdb.repos.runs.get(run.id)! as Run)).toBe(true);
  }
  return p;
}

it('a project whose stream a kept run holds is not reported as about to start', async () => {
  project(true);
  const s = scheduler();
  const pass = await s.tick();
  const entry = s.status().projects[0]!;
  expect({ started: pass.started.length, says: `${entry.state}: ${entry.reason}` }).toEqual({
    started: 0,
    says: expect.not.stringMatching(/^ready|starts on the next pass/),
  });
});

it('control: without the kept run the status says ready and the pass starts the run', async () => {
  project(false);
  const s = scheduler();
  expect(s.status().projects[0]!.state).toBe('ready');
  expect((await s.tick()).started).toHaveLength(1);
});

const keptLine = () => {
  const run = mdb.repos.runs.list({ status: 'idle' })[0]!;
  return `dev run ${run.id.slice(-6).toUpperCase()} waits for its usage limit until ${UNTIL}`;
};

it('says which run waits for which limit', () => {
  project(true);
  expect(scheduler().status().projects[0]).toMatchObject({ state: 'waiting', reason: keptLine() });
});

it('parallel mode at max_dev_runs: the kept run fills the slot, its stream shows it', async () => {
  project(true, { mode: 'parallel', max_dev_runs: 1 });
  const s = scheduler();
  expect((await s.tick()).started).toEqual([]);
  expect(s.status().projects[0]).toMatchObject({ state: 'waiting', reason: keptLine() });
});

it('parallel mode with room: the next run starts beside the kept one, and the line names both', async () => {
  project(true, { mode: 'parallel', max_dev_runs: 2 });
  const s = scheduler();
  const before = s.status().projects[0]!;
  expect(before.state).toBe('ready');
  expect(before.reason).toMatch(/^dev run starts on the next pass/);
  expect(before.reason).toContain(`; ${keptLine()}`);
  expect(before.streams).toEqual([
    expect.objectContaining({ stream: 'auto', state: 'waiting', reason: keptLine() }),
    expect.objectContaining({ stream: 'auto', state: 'ready' }),
  ]);
  expect((await s.tick()).started).toHaveLength(1);
  const after = s.status().projects[0]!;
  expect(after).toMatchObject({ state: 'running' });
  expect(after.reason).toContain(`dev run; ${keptLine()}`);
});
