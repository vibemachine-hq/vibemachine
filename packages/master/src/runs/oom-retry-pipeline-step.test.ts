// VM-2480 (found by bug hunt VM-2222): the automatic OOM retry (VM-322) also "retried" the run of a pipeline agent step:
// an ordinary run without the step's instruction, which took work of the queue while the step had already failed.
// Expected: an agent step's run "does only its instruction, never the task loop" (runs/stall.ts, VM-2036).
import type { Project, Run, RunPipelineStep } from '@vibem/shared';
import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { AccountService } from '../accounts/index.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/bus.js';
import { RunService } from './service.js';
import { SecretVault } from '../secrets/vault.js';
import { memoryDb } from '../../test/db.js';

let mdb: MasterDatabase;
let svc: RunService;
let project: Project;
const connected = new Set<string>();

beforeEach(() => {
  mdb = memoryDb(Date.now());
  const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  const vault = new SecretVault({ repos: mdb.repos, key: randomBytes(32) });
  vault.put({ name: 'CLAUDE_SETUP_TOKEN', value: 'sk-ant-oat01-abcdef' }); // secret-scan: allow (fake)
  const accounts = new AccountService({ db: mdb, repos: mdb.repos, vault, events });
  accounts.create({ provider: 'claude', name: 'claude-main', kind: 'subscription', secret: 'CLAUDE_SETUP_TOKEN' }, 'o');
  project = mdb.repos.projects.create({ slug: 'alpha', name: 'Alpha' });
  svc = new RunService({
    db: mdb,
    repos: mdb.repos,
    accounts,
    events,
    connectedNodes: () => mdb.repos.nodes.list().filter((n) => connected.has(n.id)),
  });
  const n = mdb.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never);
  mdb.repos.nodes.update(n.id, {
    status: 'ready',
    resources: { allocatable: { memory_mb: 6144 } },
    last_heartbeat: { at: new Date().toISOString(), cpus: 4, load: [0, 0, 0], ram: { total_mb: 8192, free_mb: 7000 } },
  } as never);
  connected.add(n.id);
  project = mdb.repos.projects.update(project.id, {
    config_overrides: { resources: { limits: { memory_mb: 4096 } } },
  })!;
});
afterEach(() => mdb.close());

const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
};

const step: RunPipelineStep = {
  pipeline_run_id: '01M00000000000000000000000',
  pipeline: 'release',
  step: 'review-notes',
  instruction: 'Check the release notes against the merged tasks.',
  inputs: {},
  kind: 'research',
};

/** Starts a run, kills it for memory and returns the runs the master started because of that. */
async function killed(pipelineStep?: RunPipelineStep): Promise<Run[]> {
  const run = await svc.start(project, { mode: 'dev' }, 'system', {
    trusted: true,
    ...(pipelineStep ? { pipelineStep } : {}),
  });
  mdb.repos.runs.update(run.id, { status: 'running', started_at: new Date().toISOString() } as never);
  svc.end(mdb.repos.runs.get(run.id)!, 'failed', 'oom: the run exceeded its memory limit', 'node');
  await settle();
  return mdb.repos.runs.list({ project_id: project.id }).filter((r) => r.id !== run.id) as Run[];
}

it('an agent step run killed for memory does not come back as an ordinary run of the task loop', async () => {
  const started = await killed(step);
  expect(started.filter((r) => !r.pipeline_step).map((r) => ({ mode: r.mode, step: r.pipeline_step }))).toEqual([]);
});

it('run.ended says why it is not retried', async () => {
  await killed(step);
  const [ended] = mdb.repos.events.list({ project_id: project.id, type: 'run.ended' });
  expect(ended?.data).toMatchObject({
    oom_retry: { retry: false, reason: expect.stringContaining('step review-notes of pipeline release') },
  });
});

it('control: an ordinary dev run killed for memory is retried once', async () => {
  const started = await killed();
  expect(started).toHaveLength(1);
});
