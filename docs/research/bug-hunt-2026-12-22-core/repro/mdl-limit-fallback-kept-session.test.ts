// VM-2222: `limits.on_limit: fallback` does nothing for the usual limited run. Since VM-1677 a work run that worked
// 5 minutes keeps its session on a limit and waits `idle`; it counts as the project's active run (VM-2035), so with the
// default `workflow.mode: direct` (one dev run) no run of the other provider starts until the reset or for up to 36 h.
// Expected (SPEC §6.4 task 50): "`fallback`: runs may use the other provider's cell of `models`" while the provider has
// no usable account, as it still happens after a run that ended `limited` within its first 5 minutes (the control).
import { randomBytes } from 'node:crypto';
import type { Config, Project, Run } from '@vibem/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { AccountService } from '../../../../packages/master/src/accounts/index.js';
import { LimitPolicy } from '../../../../packages/master/src/accounts/limits.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/bus.js';
import { selectMode } from '../../../../packages/master/src/runs/mode.js';
import { RunService } from '../../../../packages/master/src/runs/service.js';
import { Scheduler } from '../../../../packages/master/src/scheduler/service.js';
import { SecretVault } from '../../../../packages/master/src/secrets/vault.js';
import { TaskService } from '../../../../packages/master/src/tasks/index.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

const HOUR = 3_600_000;
let mdb: MasterDatabase;
let runs: RunService;
let limits: LimitPolicy;
let now: number;

beforeEach(() => {
  mdb = memoryDb();
  now = Date.now();
  const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  const vault = new SecretVault({ repos: mdb.repos, key: randomBytes(32) });
  vault.put({ name: 'CLAUDE_SETUP_TOKEN', value: 'sk-ant-oat01-abcdef' }); // secret-scan: allow (fake)
  vault.put({ name: 'OPENAI_KEY', value: 'sk-fake-openai-key' }); // secret-scan: allow (fake)
  const accounts = new AccountService({ db: mdb, repos: mdb.repos, vault, events });
  const claude = accounts.create(
    { provider: 'claude', name: 'claude-a', kind: 'subscription', secret: 'CLAUDE_SETUP_TOKEN' },
    'owner',
  );
  accounts.create({ provider: 'codex', name: 'codex-a', kind: 'api_key', secret: 'OPENAI_KEY' }, 'owner');
  // A weekly limit: the reset is three days away.
  mdb.repos.accounts.update(claude.id, {
    state: 'limited',
    limited_until: new Date(now + 72 * HOUR).toISOString(),
  } as never);
  limits = new LimitPolicy({ repos: mdb.repos, events, now: () => now });
  const n = mdb.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never);
  mdb.repos.nodes.update(n.id, { status: 'ready', capacity: { ...n.capacity, max_runs: 5 } } as never);
  runs = new RunService({
    db: mdb,
    repos: mdb.repos,
    accounts,
    events,
    connectedNodes: () => mdb.repos.nodes.list(),
    selectMode: choose,
    limitFallback: (p, provider) => limits.fallbackAllowed(p, provider),
  });
});
afterEach(() => mdb.close());

const choose = (p: Project, config: Config) =>
  selectMode({ repos: mdb.repos, tasks: new TaskService({ db: mdb }) }, p.id, config, null, now);

/** A dev run of the project hit the limit; `kept`: it had worked 5 minutes, so its node kept the session. */
function limitedDevRun(kept: boolean) {
  const p = mdb.repos.projects.create({
    slug: 'a',
    name: 'a',
    config_overrides: { limits: { on_limit: 'fallback' } },
  } as never);
  const t1 = mdb.repos.tasks.create({ project_id: p.id, title: 'first', status: 'ready' } as never);
  mdb.repos.tasks.create({ project_id: p.id, title: 'second', status: 'ready' } as never);
  const run = mdb.repos.runs.create({
    project_id: p.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
    task_ids: [t1.id],
  } as never) as Run;
  mdb.repos.runs.update(run.id, {
    session_ref: 'S1',
    started_at: new Date(now - HOUR).toISOString(),
  } as never);
  mdb.repos.tasks.update(t1.id, { status: 'in_progress' } as never);
  const live = mdb.repos.runs.get(run.id) as Run;
  // What dispatch.onExit does with the node's `limited` exit, with and without `session_kept`.
  if (kept) runs.idle(live, 'usage limit (weekly) — the session is kept', 'node:pi', { limitKept: true });
  else runs.end(live, 'limited', 'usage limit reached (weekly)', 'node:pi');
}

/** The providers of the runs the scheduler starts now. */
async function startedProviders() {
  const scheduler = new Scheduler({ repos: mdb.repos, runs, selectMode: choose, now: () => now });
  await scheduler.tick();
  return mdb.repos.runs.list({ status: 'queued' }).map((r) => r.provider);
}

it('control: after a run that ended limited the project goes on with the other provider', async () => {
  limitedDevRun(false);
  expect(await startedProviders()).toEqual(['codex']);
});

it('after a run kept on the limit the project goes on with the other provider too', async () => {
  limitedDevRun(true);
  expect(await startedProviders()).toEqual(['codex']);
});
