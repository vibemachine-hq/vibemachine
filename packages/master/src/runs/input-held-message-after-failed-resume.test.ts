// VM-1297 (bug hunt VM-1223, steer/input): a message sent while a sleeping session is being resumed is held (VM-172). When that
// resume fails (node not reachable) the session goes back to idle, but the held message stays in the master's memory
// with nothing to deliver it: the owner's next message resumes the session alone, and the held one goes in only after
// that turn — out of order — or never, if no later turn ends.
import { randomBytes } from 'node:crypto';
import type { Node, Project, Run } from '@vibem/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { AccountService } from '../accounts/index.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/bus.js';
import { HttpError } from '../errors.js';
import { SecretVault } from '../secrets/vault.js';
import { RunService, type RunDispatcher } from './service.js';

let mdb: MasterDatabase;
let svc: RunService;
let project: Project;
let connected: Set<string>;

beforeEach(() => {
  mdb = memoryDb();
  const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  const vault = new SecretVault({ repos: mdb.repos, key: randomBytes(32) });
  vault.put({ name: 'CLAUDE_SETUP_TOKEN', value: 'sk-ant-oat01-abcdef' });
  const accounts = new AccountService({ db: mdb, repos: mdb.repos, vault, events });
  accounts.create(
    { provider: 'claude', name: 'claude-main', kind: 'subscription', secret: 'CLAUDE_SETUP_TOKEN' },
    'owner',
  );
  project = mdb.repos.projects.create({ slug: 'alpha', name: 'Alpha' });
  connected = new Set();
  svc = new RunService({
    db: mdb,
    repos: mdb.repos,
    accounts,
    events,
    connectedNodes: () => mdb.repos.nodes.list().filter((n) => connected.has(n.id)),
  });
});
afterEach(() => mdb.close());

it('held messages of a failed resume go into the next resume, before the newer message', async () => {
  const n = mdb.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never) as Node;
  mdb.repos.nodes.update(n.id, { status: 'ready' });
  connected.add(n.id);
  const run = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'chat',
    provider: 'claude',
    model: 'claude-sonnet-5-5',
    effort: 'medium',
    status: 'idle',
    node_id: n.id,
  } as never) as Run;
  mdb.repos.runs.update(run.id, { session_ref: 'S1' } as never);
  const resumes: string[] = [];
  const inputs: string[] = [];
  let failNext: ((e: Error) => void) | null = null;
  svc.setDispatcher({
    start: () => Promise.resolve(),
    stop: () => Promise.resolve(true),
    input: (_r, text) => {
      inputs.push(text);
      return Promise.resolve();
    },
    resume: (_r, text) => {
      resumes.push(text);
      if (resumes.length === 1) return new Promise<void>((_res, rej) => (failNext = rej));
      return Promise.resolve();
    },
  } as RunDispatcher);
  const get = () => mdb.repos.runs.get(run.id) as Run;

  // A: resumes the session; the node is slow to answer.
  const a = svc.input(get(), 'A: first', 'owner');
  a.catch(() => undefined);
  await new Promise((r) => setImmediate(r)); // the next HTTP request comes in on a later turn of the event loop
  expect(get().status).toBe('starting');
  // B: sent while it resumes → held.
  await svc.input(get(), 'B: second', 'owner');
  expect(svc.inputs(get()).items.map((i) => [i.text, i.state])).toEqual([['B: second', 'queued']]);
  // The resume fails (node not reachable): A gets an error, the session is idle again.
  failNext!(new Error('node pi is not connected'));
  await expect(a).rejects.toMatchObject({ statusCode: 409 });
  expect(get().status).toBe('idle');

  // C: the node is back; the next message resumes the session.
  await svc.input(get(), 'C: third', 'owner');
  // Expected (VM-172 "together, in order ... by resuming the idle session"): B goes in with C, before it.
  expect(resumes.at(-1)).toContain('B: second');
  expect(svc.inputs(get()).items.filter((i) => i.state === 'queued')).toEqual([]);
});

it('a held message refused while the session ends is dropped with it, not queued in an ended run (VM-2631)', async () => {
  const run = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'chat',
    provider: 'claude',
    model: 'claude-sonnet-5-5',
    effort: 'medium',
    status: 'running',
    node_id: (mdb.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never) as Node).id,
  } as never) as Run;
  const refusals: ((e: Error) => void)[] = [];
  svc.setDispatcher({
    start: () => Promise.resolve(),
    stop: () => Promise.resolve(true),
    input: () => new Promise<void>((_res, rej) => refusals.push(rej)),
    resume: () => Promise.resolve(),
  } as RunDispatcher);
  const get = () => mdb.repos.runs.get(run.id) as Run;
  const refuse = () => refusals.shift()!(HttpError.conflict('the session takes no live input any more'));

  // Held for the turn; at its end it is on its way to the node when the session ends, and the node refuses it.
  svc.onRunEvents(run.id, [{ kind: 'text' }]);
  await svc.input(get(), 'keep YouTube', 'owner');
  svc.onRunEvents(run.id, [{ kind: 'result', ok: true }]);
  expect(refusals).toHaveLength(1);
  // Another one goes straight in at the same moment.
  const late = svc.input(get(), 'too late', 'owner');
  late.catch(() => undefined);
  await new Promise((r) => setImmediate(r));
  svc.end(get(), 'succeeded', 'agent finished', 'node:pi');
  while (refusals.length) refuse();
  await new Promise((r) => setImmediate(r));

  expect(svc.inputs(get()).items.map((i) => [i.text, i.state, i.drop_reason])).toContainEqual([
    'keep YouTube',
    'dropped',
    'session ended',
  ]);
  expect(svc.inputs(get()).items.filter((i) => i.state === 'queued')).toEqual([]);
  expect(mdb.repos.events.list({ type: 'run.input.dropped' }).map((e) => e.data)).toContainEqual(
    expect.objectContaining({ reason: 'session ended' }),
  );
});
