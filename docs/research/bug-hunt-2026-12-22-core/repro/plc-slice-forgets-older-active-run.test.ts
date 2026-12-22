// VM-2222: slice fairness forgets a project's active run as soon as a run started after it ended more than 10 minutes
// ago: `streakMs` (scheduler/service.ts) looks only at the end of the newest-started run and answers 0, although an
// older parallel run of the project is still going. The project then does not yield and takes the next free slot again
// before the projects that wait.
// Expected: SPEC §7: "yielding projects last when others wait (a stretch of back-to-back runs — gaps < 10 min — reached
// `slice_hours`)"; "a project running longer than `slice_hours` while others wait gets yield".
import { randomBytes } from 'node:crypto';
import type { Project } from '@vibem/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { AccountService } from '../../../../packages/master/src/accounts/index.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/bus.js';
import { selectMode } from '../../../../packages/master/src/runs/mode.js';
import { RunService } from '../../../../packages/master/src/runs/service.js';
import { Scheduler, streakMs } from '../../../../packages/master/src/scheduler/service.js';
import { SecretVault } from '../../../../packages/master/src/secrets/vault.js';
import { TaskService } from '../../../../packages/master/src/tasks/index.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let mdb: MasterDatabase;
let runs: RunService;
let now: number;
const MIN = 60_000;
const HOUR = 60 * MIN;

beforeEach(() => {
  now = Date.now();
  mdb = memoryDb(now);
  const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  const vault = new SecretVault({ repos: mdb.repos, key: randomBytes(32) });
  vault.put({ name: 'CLAUDE_SETUP_TOKEN', value: 'sk-ant-oat01-abcdef' }); // secret-scan: allow (fake)
  const accounts = new AccountService({ db: mdb, repos: mdb.repos, vault, events });
  accounts.create({ provider: 'claude', name: 'c', kind: 'subscription', secret: 'CLAUDE_SETUP_TOKEN' }, 'owner');
  runs = new RunService({ db: mdb, repos: mdb.repos, accounts, events, connectedNodes: () => mdb.repos.nodes.list() });
  const n = mdb.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never);
  mdb.repos.nodes.update(n.id, { status: 'ready', capacity: { ...n.capacity, max_runs: 8 } } as never);
  mdb.repos.config.put({ cluster: { max_parallel_runs: 2, slice_hours: 4 } } as never);
});
afterEach(() => mdb.close());

const project = (slug: string, priority: number, config_overrides: object = {}) =>
  mdb.repos.projects.create({ slug, name: slug, priority, config_overrides } as never) as Project;
const run = (p: Project, startedAgo: number, endedAgo: number | null) => {
  const t = mdb.repos.tasks.create({ project_id: p.id, title: 'x', status: endedAgo === null ? 'in_progress' : 'done' } as never);
  const r = mdb.repos.runs.create({
    project_id: p.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    task_ids: [t.id],
  } as never);
  return mdb.repos.runs.update(r.id, {
    status: endedAgo === null ? 'running' : 'succeeded',
    started_at: new Date(now - startedAgo).toISOString(),
    ...(endedAgo === null ? {} : { ended_at: new Date(now - endedAgo).toISOString() }),
  } as never)!;
};

/** Project `big` runs for six hours; its second run ended `gap` ago and the slot is free. `small` has waited. */
async function freeSlot(gap: number) {
  const big = project('big', 1, { workflow: { mode: 'parallel', max_dev_runs: 2 } });
  const small = project('small', 5);
  const long = run(big, 6 * HOUR, null);
  const short = run(big, 5 * HOUR, gap);
  for (const p of [big, small]) mdb.repos.tasks.create({ project_id: p.id, title: 'next work', status: 'ready' } as never);
  const s = new Scheduler({
    repos: mdb.repos,
    runs,
    selectMode: (p, config) =>
      selectMode({ repos: mdb.repos, tasks: new TaskService({ db: mdb }) }, p.id, config, null, now),
    now: () => now,
  });
  return { streak: streakMs([long, short], now), started: (await s.tick()).started.map((r) => r.project) };
}

it('a project with a run that has gone on for 6 h yields the free slot, also 30 min after its other run ended', async () => {
  expect(await freeSlot(30 * MIN)).toEqual({ streak: 6 * HOUR, started: ['small'] });
});

it('control: 5 min after the other run ended it yields', async () => {
  expect(await freeSlot(5 * MIN)).toEqual({ streak: 6 * HOUR, started: ['small'] });
});

it('a run that has gone on for 6 h counts also behind an older short run that ended long ago', () => {
  const big = project('big', 1);
  const long = run(big, 6 * HOUR, null);
  const short = run(big, 5 * HOUR, 4 * HOUR);
  const newest = run(big, HOUR, null);
  // The walk back from the newest run stops at the gap before the short one and never reaches the long one.
  expect(streakMs([long, short, newest], now)).toBe(6 * HOUR);
});

it('control: without the short run in between the stretch is the long run', () => {
  const big = project('big', 1);
  expect(streakMs([run(big, 6 * HOUR, null), run(big, HOUR, null)], now)).toBe(6 * HOUR);
});
