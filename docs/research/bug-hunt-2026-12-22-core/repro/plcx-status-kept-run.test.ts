// VM-2222 (plcx): a work run kept on a usage limit (VM-1677) holds its project's stream, so the scheduler starts nothing
// beside it (VM-2035), but `GET /scheduler` does not know kept runs: it answers "dev run starts on the next pass" for as
// long as the limit lasts. Expected: status() makes "the same checks as a pass" (scheduler/service.ts, task 530) and says
// why the project waits.
import { randomBytes } from 'node:crypto';
import type { Config, Project, Run } from '@vibem/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { AccountService } from '../../../../packages/master/src/accounts/index.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/bus.js';
import { isLimitKept } from '../../../../packages/master/src/runs/limit-resume.js';
import { selectMode } from '../../../../packages/master/src/runs/mode.js';
import { RunService } from '../../../../packages/master/src/runs/service.js';
import { Scheduler } from '../../../../packages/master/src/scheduler/service.js';
import { SecretVault } from '../../../../packages/master/src/secrets/vault.js';
import { TaskService } from '../../../../packages/master/src/tasks/index.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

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

const scheduler = () => new Scheduler({ repos: mdb.repos, runs, selectMode: choose, now: () => now });

/** A project with a ready task; with `kept` its other task is held by a dev run kept on a usage limit. */
function project(kept: boolean): Project {
  const p = mdb.repos.projects.create({
    slug: 'a',
    name: 'a',
    config_overrides: { workflow: { mode: 'direct' } },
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
