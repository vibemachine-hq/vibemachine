// VM-1993: workflow.mode direct deadlock. `closedDevPhase` (tasks/review-gate.ts) counts every dev task in review, also
// one no test run can take (a pending dependency, an offline device, open subtasks), so past cycle.max_hours the
// scheduler starts no dev run ("waits for the merge and test pass") while the mode choice makes no test due (VM-1540
// `test_held`): nothing ever starts, not even the task the review task waits for.
// Expected: SPEC §6.2 VM-1540 (untestable review tasks make no test due) + the gate only waits for a pass that can run.
import { randomBytes } from 'node:crypto';
import type { Project } from '@vibem/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { memoryDb } from '../../../../packages/master/test/db.js';
import { AccountService } from '../../../../packages/master/src/accounts/index.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/bus.js';
import { selectMode } from '../../../../packages/master/src/runs/mode.js';
import { RunService } from '../../../../packages/master/src/runs/service.js';
import { SecretVault } from '../../../../packages/master/src/secrets/vault.js';
import { TaskService } from '../../../../packages/master/src/tasks/index.js';
import { cycleFullReason } from '../../../../packages/master/src/tasks/review-gate.js';
import { Scheduler } from '../../../../packages/master/src/scheduler/service.js';

const HOUR = 3_600_000;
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
  mdb.repos.nodes.update(n.id, { status: 'ready', capacity: { ...n.capacity, max_runs: 5 } } as never);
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

it('a closed dev phase whose only review task waits for a ready dev task still lets that dev task start', async () => {
  const p = mdb.repos.projects.create({
    slug: 'shop',
    name: 'Shop',
    config_overrides: { workflow: { mode: 'direct' }, cycle: { max_hours: 1 } },
  } as never) as Project;
  // Y: the prerequisite, ready (e.g. rejected by the last test pass). X: in review, depends on Y.
  const y = mdb.repos.tasks.create({ project_id: p.id, title: 'prerequisite Y', status: 'ready' } as never);
  const x = mdb.repos.tasks.create({ project_id: p.id, title: 'feature X', status: 'review', depends_on: [y.id] } as never);
  // The dev phase began 2 h ago (cycle.max_hours 1); its run ended without handing Y in.
  const dev = await runs.start(p, { mode: 'dev' }, 'owner');
  mdb.repos.runs.update(dev.id, { status: 'running', started_at: new Date(now - 2 * HOUR).toISOString() });
  runs.end(mdb.repos.runs.get(dev.id)!, 'failed', 'time limit', 'test');
  expect(mdb.repos.tasks.get(x.id)!.status).toBe('review');

  const tasks = new TaskService({ db: mdb });
  const s = new Scheduler({
    repos: mdb.repos,
    runs,
    selectMode: (pr, config) => selectMode({ repos: mdb.repos, tasks }, pr.id, config, null, now),
    cycleFull: (pr) => cycleFullReason(mdb.repos, pr, now),
    now: () => now,
  });
  // The mode choice itself says no test run can take the review task.
  const choice = selectMode({ repos: mdb.repos, tasks }, p.id, { cycle: { max_hours: 1 }, workflow: { mode: 'direct' } } as never, null, now);
  expect(choice.inputs?.test_held).toMatch(/no task in review can be verified now/);

  const pass = await s.tick();
  // Nothing can ever start otherwise: Y waits behind the gate, X (the only review task) waits for Y.
  expect(pass.refused.map((r) => r.reason).join('\n')).not.toMatch(/work cycle full/);
  expect(pass.started.length, 'nothing started: dev is held for a test pass that cannot verify anything').toBeGreaterThan(0);
});
