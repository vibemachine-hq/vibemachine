// VM-1296 (bug hunt VM-1223, steer/input): RunService.input checks `idle` before it stores the message's attachments (an
// artifact write: real file I/O) and only then marks the run `starting`. A second message arriving during that write
// also sees `idle`: both resume the same provider session on the node (two `run.start` resumes of one run). The node
// refuses the second one, whose catch block then puts the run back to `idle` although the first resume is running.
import { randomBytes } from 'node:crypto';
import type { Node, Project, Run } from '@vibem/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { AccountService } from '../accounts/index.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/bus.js';
import { SecretVault } from '../secrets/vault.js';
import { RunService, type RunDispatcher } from './service.js';

let mdb: MasterDatabase;
let svc: RunService;
let project: Project;
let connected: Set<string>;
let releaseWrite: () => void;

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
    // The artifact store writes the file (async I/O) — held here until the test releases it.
    attachmentStore: { put: () => new Promise((r) => (releaseWrite = () => r('ART1'))) },
  });
});
afterEach(() => mdb.close());

it('two messages to a sleeping session resume it once; the second is held', async () => {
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
  svc.setDispatcher({
    start: () => Promise.resolve(),
    stop: () => Promise.resolve(true),
    input: () => Promise.resolve(),
    resume: (_r, text) => {
      resumes.push(text);
      // The node refuses a resume of a session it is already running.
      return resumes.length > 1 ? Promise.reject(new Error('run is already active on this node')) : Promise.resolve();
    },
  } as RunDispatcher);
  const get = () => mdb.repos.runs.get(run.id) as Run;

  // A: a screenshot with the message; its artifact is being written.
  const png = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a4b80000000049454e44ae426082',
    'hex',
  );
  const a = svc.input(get(), 'A: see the screenshot', 'owner', [
    { name: 'shot.png', mime: 'image/png', data: png.toString('base64') },
  ]);
  a.catch(() => undefined);
  await new Promise((r) => setImmediate(r));
  // B: the next request, while A's file is still being written.
  const b = svc.input(get(), 'B: and also this', 'owner');
  b.catch(() => undefined);
  await new Promise((r) => setImmediate(r));
  releaseWrite();
  const results = await Promise.allSettled([a, b]);
  // Expected: one resume of the session; the other message is held for it (VM-172), nobody gets an error.
  expect(resumes).toHaveLength(1);
  expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
  expect(get().status).toBe('starting');
});

it('a resume the node refuses because it already runs the session leaves the run starting, not idle', async () => {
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
  svc.setDispatcher({
    start: () => Promise.resolve(),
    stop: () => Promise.resolve(true),
    input: () => Promise.resolve(),
    resume: () => Promise.reject(new Error(`run ${run.id} is already active on this node`)),
  } as RunDispatcher);
  await expect(svc.input(mdb.repos.runs.get(run.id) as Run, 'hello', 'owner')).rejects.toThrow(/already active/);
  expect(mdb.repos.runs.get(run.id)?.status).toBe('starting');
});
