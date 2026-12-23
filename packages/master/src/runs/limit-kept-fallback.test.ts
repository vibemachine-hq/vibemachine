// A run kept on its limit steps aside while the policy lets the project use the other provider (SPEC §6.4, VM-2328).
import { randomBytes } from 'node:crypto';
import type { Config, Project, Run } from '@vibem/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { AccountService } from '../accounts/index.js';
import { LimitPolicy } from '../accounts/limits.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/bus.js';
import { limitKeptReason } from './dispatch.js';
import { selectMode } from '../runs/mode.js';
import { RunService } from '../runs/service.js';
import { Scheduler } from '../scheduler/service.js';
import { SecretVault } from '../secrets/vault.js';
import { TaskService } from '../tasks/index.js';
import { memoryDb } from '../../test/db.js';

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
function limitedDevRun(kept: boolean, on_limit = 'fallback', why = 'weekly'): Run {
  const p = mdb.repos.projects.create({
    slug: 'a',
    name: 'a',
    config_overrides: { limits: { on_limit } },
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
  if (kept) runs.idle(live, limitKeptReason(live, why), 'node:pi', { limitKept: true });
  else runs.end(live, 'limited', 'usage limit reached (weekly)', 'node:pi');
  return mdb.repos.runs.get(run.id) as Run;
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

it('the kept run waits with its own task, and resumes when the project has room for it again', async () => {
  const kept = limitedDevRun(true);
  expect(kept).toMatchObject({ status: 'idle', stamps: { limit_aside: true } });
  await startedProviders();
  const other = mdb.repos.runs.list({ status: 'queued' })[0]!;
  expect(other.task_ids).not.toEqual(kept.task_ids);
  // The reset: the kept run counts again, so nothing new starts beside it, and it waits for the other run to end.
  mdb.repos.accounts.update(mdb.repos.accounts.getByName('claude-a')!.id, {
    state: 'ok',
    limited_until: null,
  } as never);
  runs.syncLimitAside(mdb.repos.runs.get(kept.id) as Run);
  const back = mdb.repos.runs.get(kept.id) as Run;
  expect(back.stamps.limit_aside).toBe(false);
  expect(runs.resumeHold(back)).toMatch(/1 dev runs of the project are active/);
  runs.end(other as Run, 'succeeded', 'done', 'node:pi');
  expect(runs.resumeHold(back)).toBeNull();
  expect(await startedProviders()).toEqual([]);
});

it('ask: the kept run steps aside once the owner answers fallback', async () => {
  const kept = limitedDevRun(true, 'ask');
  expect(kept.stamps.limit_aside).toBe(false);
  expect(await startedProviders()).toEqual([]);
  const item = limits.afterRun({ ...kept, status: 'limited' })!;
  mdb.repos.inbox.update(item.id, {
    status: 'answered',
    answer: { option: 'fallback', text: null, by: 'owner', at: new Date(now).toISOString() },
  });
  runs.syncLimitAside(mdb.repos.runs.get(kept.id) as Run);
  expect(await startedProviders()).toEqual(['codex']);
});

it('stays the active run for a short throttle, and when the other provider has no usable account', async () => {
  const throttled = limitedDevRun(true, 'fallback', 'Request rejected (429)');
  expect(throttled.stamps.limit_aside).toBe(false);
  mdb.repos.accounts.update(mdb.repos.accounts.getByName('codex-a')!.id, { enabled: false } as never);
  mdb.repos.runs.update(throttled.id, { reason: limitKeptReason(throttled, 'weekly') });
  runs.syncLimitAside(mdb.repos.runs.get(throttled.id) as Run);
  expect((mdb.repos.runs.get(throttled.id) as Run).stamps.limit_aside).toBe(false);
});
