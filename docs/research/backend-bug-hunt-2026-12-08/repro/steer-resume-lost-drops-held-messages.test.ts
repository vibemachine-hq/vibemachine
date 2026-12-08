// VM-1223 bug hunt (steer/input): a sleeping chat is resumed with message A; message B, sent while it resumes, is
// held (VM-172). The provider no longer has the conversation (VM-252): end() → continueLost() starts a fresh session
// with A only, and endRecord() drops B ('session ended'). VM-252's promise "a fresh one gets the same message;
// nothing is lost" holds only for the first message.
import { randomBytes } from 'node:crypto';
import type { Node, Project, Run } from '@vibem/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { memoryDb } from '../../../../packages/master/test/db.js';
import { AccountService } from '../../../../packages/master/src/accounts/index.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/bus.js';
import { SecretVault } from '../../../../packages/master/src/secrets/vault.js';
import { RunService, type RunDispatcher } from '../../../../packages/master/src/runs/service.js';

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
  accounts.create({ provider: 'claude', name: 'claude-main', kind: 'subscription', secret: 'CLAUDE_SETUP_TOKEN' }, 'owner');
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

it('messages held during a resume that found no conversation go to the fresh session', async () => {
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
  mdb.repos.runs.update(run.id, { session_ref: '6972dedd-0000-4000-8000-000000000000' } as never);
  const starts: string[] = [];
  svc.setDispatcher({
    start: (_r, opts) => {
      starts.push(opts?.message ?? '');
      return Promise.resolve();
    },
    stop: () => Promise.resolve(true),
    input: () => Promise.resolve(),
    resume: () => Promise.resolve(),
  } as RunDispatcher);
  const get = () => mdb.repos.runs.get(run.id) as Run;

  await svc.input(get(), 'A: deploy the fix', 'owner');
  expect(get().status).toBe('starting');
  // B: while the session resumes → held for its turn.
  await svc.input(get(), 'B: and bump the version', 'owner');
  // The node: the provider has no such conversation; the CLI exits failed.
  svc.onRunEvents(run.id, [
    { kind: 'error', message: 'No conversation found with session ID: 6972dedd', reason: 'resume_not_found' },
  ]);
  svc.end(get(), 'failed', 'No conversation found', 'node:pi');
  await new Promise((r) => setTimeout(r, 20));
  expect(starts).toHaveLength(1);
  expect(starts[0]).toContain('A: deploy the fix');
  // Expected: nothing is lost (VM-252) — B goes to the fresh session too, not dropped with the old one.
  const dropped = mdb.repos.events.list({ type: 'run.input.dropped' });
  expect({ bInFresh: starts[0]!.includes('B: and bump the version'), dropped: dropped.length }).toEqual({
    bInFresh: true,
    dropped: 0,
  });
});
