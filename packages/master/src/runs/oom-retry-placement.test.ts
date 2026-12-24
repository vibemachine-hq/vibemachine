// VM-2480 (found by bug hunt VM-2222): the OOM retry (VM-322) was planned on the first ready node with enough memory,
// without asking whether that node may take the run (allowed modes, labels, connection, a paused project). The refused
// start was only logged: run.ended and the health item said it was retried, and the task kept its attempts. Expected
// (SPEC §4.7.1): the retry goes to the first node the start accepts, or the item says why there is none.
import type { Project, Run } from '@vibem/shared';
import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { AccountService } from '../accounts/index.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/bus.js';
import { HealthEvents } from '../inbox/health-events.js';
import { DiagnosisService } from './diagnoses.js';
import { RunService } from './service.js';
import { SecretVault } from '../secrets/vault.js';
import { memoryDb } from '../../test/db.js';

let mdb: MasterDatabase;
let svc: RunService;
let project: Project;
let events: EventBus;
const connected = new Set<string>();

function addNode(name: string, perRunMaxMb: number, settings: Record<string, unknown> = {}) {
  const n = mdb.repos.nodes.create({ name, url: `http://${name}`, arch: 'arm64' } as never);
  mdb.repos.nodes.update(n.id, {
    status: 'ready',
    settings,
    resources: { allocatable: { memory_mb: 16_384 }, limits_per_run_max: { memory_mb: perRunMaxMb } },
    last_heartbeat: {
      at: new Date().toISOString(),
      cpus: 4,
      load: [0, 0, 0],
      ram: { total_mb: 24_576, free_mb: 20_000 },
    },
  } as never);
  connected.add(n.id);
  return n;
}

beforeEach(() => {
  mdb = memoryDb(Date.now());
  events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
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
});
afterEach(() => {
  connected.clear();
  mdb.close();
});

const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
};

/** A dev run on `pi` (its per-run max is the limit) is killed for memory while it builds a task. */
async function killedOnPi(before: () => void = () => undefined) {
  const task = mdb.repos.tasks.create({ project_id: project.id, title: 'Build it', status: 'ready' } as never);
  const run = await svc.start(project, { mode: 'dev', task: task.id, node: 'pi' }, 'owner');
  mdb.repos.runs.update(run.id, { status: 'running', started_at: new Date().toISOString() } as never);
  mdb.repos.tasks.update(task.id, { status: 'in_progress' } as never);
  before();
  svc.end(mdb.repos.runs.get(run.id)!, 'failed', 'oom: the run exceeded its memory limit', 'node');
  await settle();
  const retry = mdb.repos.runs.list({ project_id: project.id }).find((r) => r.id !== run.id) as Run | undefined;
  const ended = mdb.repos.events.list({ project_id: project.id, type: 'run.ended', limit: 1 })[0]!;
  const told = (ended.data as { oom_retry?: { retry: boolean; node?: string } }).oom_retry;
  const nodeName = retry?.node_id ? mdb.repos.nodes.get(retry.node_id)?.name : null;
  return { told, retry: nodeName, attempts: mdb.repos.tasks.get(task.id)!.attempts };
}

it('a node that does not allow the mode is passed over for the next node that fits', async () => {
  addNode('pi', 4096);
  addNode('build', 12_000, { 'runtime.allowed_modes': ['test'] });
  addNode('deck', 12_000);
  expect(await killedOnPi()).toMatchObject({ told: { retry: true, node: 'deck' }, retry: 'deck' });
});

it('with no node that takes the run, nobody is told that it was retried', async () => {
  addNode('pi', 4096);
  addNode('build', 12_000, { 'runtime.allowed_modes': ['test'] });
  const got = await killedOnPi();
  expect({ started: got.retry !== null, told: got.told?.retry }).toEqual({ started: false, told: false });
});

it('control: with only suitable nodes the retry starts on the bigger one', async () => {
  addNode('pi', 4096);
  addNode('deck', 12_000);
  expect(await killedOnPi()).toMatchObject({ told: { retry: true, node: 'deck' }, retry: 'deck', attempts: 0 });
});

it('in a project paused meanwhile, nobody is told that it was retried', async () => {
  addNode('pi', 4096);
  addNode('deck', 12_000);
  const got = await killedOnPi(() => mdb.repos.projects.update(project.id, { status: 'paused' } as never));
  expect({ started: got.retry !== null, told: got.told?.retry }).toEqual({ started: false, told: false });
});

it('names the reason: per node when no node takes the run, once for a paused project', async () => {
  addNode('pi', 4096);
  addNode('build', 12_000, { 'runtime.allowed_modes': ['test'] });
  const nowhere = await killedOnPi();
  expect(nowhere.told).toMatchObject({ reason: expect.stringMatching(/pi's per-run max is 4096 MB; build: .*dev/) });
  expect(nowhere.attempts).toBe(1);
  mdb.repos.nodes.update(mdb.repos.nodes.getByName('build')!.id, { settings: {} } as never);
  const paused = await killedOnPi(() => mdb.repos.projects.update(project.id, { status: 'paused' } as never));
  expect(paused.told).toMatchObject({ reason: expect.stringMatching(/^project alpha is paused/) });
});

it('a node that is not connected is passed over', async () => {
  addNode('pi', 4096);
  connected.delete(addNode('build', 12_000).id);
  addNode('deck', 12_000);
  expect(await killedOnPi()).toMatchObject({ told: { retry: true, node: 'deck' }, retry: 'deck' });
});

it('a test run that still claims the task does not stop the retry', async () => {
  addNode('pi', 4096);
  addNode('deck', 12_000);
  const got = await killedOnPi(() => {
    const [task] = mdb.repos.tasks.list(project.id);
    mdb.repos.runs.create({
      project_id: project.id,
      mode: 'test',
      status: 'running',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      task_ids: [task!.id],
    } as never);
  });
  expect(got.told).toMatchObject({ retry: true, node: 'deck' });
  expect(mdb.repos.events.list({ type: 'run.oom_retry' })).toHaveLength(1);
});

it('a start refused after the plan counts the attempt, corrects the health item and is diagnosed', async () => {
  addNode('pi', 4096);
  const deck = addNode('deck', 12_000);
  const health = new HealthEvents({ repos: mdb.repos, events });
  const diagnoses = new DiagnosisService({ repos: mdb.repos, events } as never);
  const failures: unknown[] = [];
  const contexts: string[] = [];
  events.subscribe((e) => {
    const item = health.onEvent(e);
    if (item) contexts.push(item.context);
    const failure = diagnoses.failureOf(e);
    if (failure) failures.push(failure.facts.run_id);
    if (e.type === 'run.ended') connected.delete(deck.id); // it goes away between the plan and the start
  });
  const got = await killedOnPi();
  expect(got).toMatchObject({ retry: null, told: { retry: true, node: 'deck' }, attempts: 1 });
  expect(contexts[0]).toContain('Retried automatically');
  expect(contexts.at(-1)).toContain('Not retried automatically: the start on deck was refused');
  expect(failures).toHaveLength(1);
  expect(mdb.repos.events.list({ type: 'run.oom_retry' })).toEqual([]);
});
