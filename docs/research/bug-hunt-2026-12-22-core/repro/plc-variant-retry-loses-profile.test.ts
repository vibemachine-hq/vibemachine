// VM-2222: the automatic retries of a design variant's run forget the variant's profile, which is not kept on the run.
// The OOM retry (startOomRetry) starts the project's normal dev model on the variant's subtask, the setup retry on another
// node (movedForRetry, runs/service.ts) takes any account of the provider.
// Expected: SPEC §6.2.1 (VM-504): a variant is drawn with its own provider/model/effort and only its accounts ("a design
// variant's accounts are a pin", VM-1728); VM-322/VM-1813: a retry is the same run again, not another profile.
import { randomBytes } from 'node:crypto';
import type { Project, Run } from '@vibem/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { AccountService } from '../../../../packages/master/src/accounts/index.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/bus.js';
import { NodeRunDispatcher } from '../../../../packages/master/src/runs/dispatch.js';
import { RunLogService } from '../../../../packages/master/src/runs/run-log.js';
import { RunService } from '../../../../packages/master/src/runs/service.js';
import { SecretVault } from '../../../../packages/master/src/secrets/vault.js';
import { memoryDb } from '../../../../packages/master/test/db.js';
import { Redactor } from '../../../../packages/shared/src/index.js';

const STALL =
  'clone failed (workspace): git clone stalled: no progress for 120 s while receiving the pack (stage: pack); killed';
const T0 = Date.parse('2026-12-22T09:00:00.000Z');
let mdb: MasterDatabase;
let clock: number;
let project: Project;
let runs: RunService;
let dispatcher: NodeRunDispatcher;
let accounts: AccountService;

beforeEach(() => {
  clock = T0;
  mdb = memoryDb(T0);
  const now = () => clock;
  const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction, now });
  const vault = new SecretVault({ repos: mdb.repos, key: randomBytes(32) });
  for (const n of ['A', 'B', 'C']) vault.put({ name: `TOKEN_${n}`, value: `sk-ant-oat01-abcdef${n}` }); // secret-scan: allow (fake)
  accounts = new AccountService({ db: mdb, repos: mdb.repos, vault, events });
  // The installation's first choice is claude-main; the variant is to be drawn on claude-design.
  accounts.create({ provider: 'claude', name: 'claude-main', kind: 'subscription', secret: 'TOKEN_A', priority: 0 } as never, 'o');
  accounts.create({ provider: 'claude', name: 'claude-design', kind: 'subscription', secret: 'TOKEN_B', priority: 9 } as never, 'o');
  accounts.create({ provider: 'codex', name: 'codex-main', kind: 'api_key', secret: 'TOKEN_C', priority: 0 } as never, 'o');
  project = mdb.repos.projects.create({ slug: 'alpha', name: 'Alpha' });
  mdb.repos.repos.create({
    provider_access: true,
    project_id: project.id,
    name: 'workspace',
    role: 'workspace',
    remote: 'http://git/a.git',
  } as never);
  for (const name of ['one', 'two']) {
    const n = mdb.repos.nodes.create({ name, url: `http://${name}`, arch: 'arm64' } as never);
    mdb.repos.nodes.update(n.id, {
      status: 'ready',
      resources: { allocatable: { memory_mb: 16384 } },
      last_heartbeat: {
        at: new Date(clock).toISOString(),
        cpus: 4,
        load: [0, 0, 0],
        ram: { total_mb: 16384, free_mb: 16000 },
      },
    } as never);
  }
  const runLog = new RunLogService({ repos: mdb.repos, now });
  runs = new RunService({
    db: mdb,
    repos: mdb.repos,
    accounts,
    events,
    now,
    runLog,
    connectedNodes: () => mdb.repos.nodes.list(),
  });
  dispatcher = new NodeRunDispatcher({
    repos: mdb.repos,
    nodes: { startRun: () => Promise.resolve(), stopRun: () => Promise.resolve(true) },
    runs,
    tokens: new TokenService({ repos: mdb.repos }),
    events,
    redactor: new Redactor(),
    now,
    runLog,
  } as never);
  runs.setDispatcher(dispatcher);
});
afterEach(() => mdb.close());

const get = (id: string) => mdb.repos.runs.get(id) as Run;
const names = (r: Run) => ({
  node: mdb.repos.nodes.get(r.node_id!)!.name,
  account: mdb.repos.accounts.get(r.account_id!)!.name,
});

/** Starts a run, its clone stalls on the first node, and the retry tick a minute later dispatches it again. */
async function movedRun(opts: object, taskFields: object = {}) {
  const t = mdb.repos.tasks.create({ project_id: project.id, title: 'Draw the page', type: 'design', ...taskFields } as never);
  const run = await runs.start(project, { mode: 'dev', task: t.key }, 'scheduler', opts as never);
  const first = names(get(run.id));
  dispatcher.onExit(run.node_id!, {
    type: 'run.exit',
    run_id: run.id,
    outcome: 'failed',
    reason: STALL,
    exit_code: 1,
    oom: false,
    killed: false,
    at: new Date(clock).toISOString(),
  });
  expect(get(run.id).status).toBe('queued');
  clock += 61_000;
  await runs.dispatchSetupRetries();
  return { first, moved: names(get(run.id)) };
}

it('the moved setup retry of a design variant keeps to the accounts the variant names', async () => {
  const got = await movedRun({ variant: { provider: 'claude', accounts: ['claude-design'] } });
  expect(got.first).toEqual({ node: 'one', account: 'claude-design' });
  expect(got.moved).toEqual({ node: 'two', account: 'claude-design' });
});

it("control: a run profile's pinned account is kept by the moved retry", async () => {
  const got = await movedRun({}, { type: 'feature', run_profile: { account: 'claude-design' } });
  expect(got.first).toEqual({ node: 'one', account: 'claude-design' });
  expect(got.moved).toEqual({ node: 'two', account: 'claude-design' });
});

/** A variant's run is killed for memory; the run the master starts in its place. */
async function oomRetried(variant: object) {
  project = mdb.repos.projects.update(project.id, {
    config_overrides: { resources: { limits: { memory_mb: 4096 } } },
  })!;
  const t = mdb.repos.tasks.create({ project_id: project.id, title: 'Draw the page', type: 'design' } as never);
  const run = await runs.start(project, { mode: 'dev', task: t.key }, 'scheduler', { variant } as never);
  mdb.repos.runs.update(run.id, { status: 'running', task_ids: [t.id] } as never);
  mdb.repos.tasks.update(t.id, { status: 'in_progress' } as never);
  runs.end(get(run.id), 'failed', 'oom: the run exceeded its memory limit', 'node');
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  const retry = mdb.repos.runs.list({ project_id: project.id }).find((r) => r.id !== run.id);
  expect(retry?.resources?.oom_retry_of, 'an OOM retry was started').toBe(run.id);
  const profile = (r: Run) => ({ provider: r.provider, model: r.model, effort: r.effort, account: names(r).account });
  return { first: profile(get(run.id)), again: profile(retry!) };
}

it("the OOM retry of a design variant is drawn with the variant's provider, model and effort", async () => {
  const got = await oomRetried({ name: 'codex', provider: 'codex', model: 'gpt-5.5', effort: 'high', accounts: [] });
  expect(got.first).toMatchObject({ provider: 'codex', model: 'gpt-5.5', effort: 'high' });
  expect(got.again).toEqual(got.first);
});

it('the OOM retry of a design variant keeps to the accounts the variant names', async () => {
  const got = await oomRetried({ name: 'claude', provider: 'claude', accounts: ['claude-design'] });
  expect(got.first.account).toBe('claude-design');
  expect(got.again.account).toBe('claude-design');
});
