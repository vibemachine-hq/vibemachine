/**
 * VM-2222: the owner took over a dev run; the run is idle and its account has just hit its limit, or its node is away
 * for a moment (an update). The next message ends the taken-over run, drops its worktree on the node and starts a plain
 * chat on another account or node, which is not the run's branch and not a takeover: the project's loop resumes.
 * Expected: 409, the run stays taken over (what a controller or chat gets when nothing else can take it). Restarting
 * elsewhere is for controller and chat sessions (VM-959, DECISIONS 2026-12-06); SPEC §6.6: messages of a taken-over run
 * resume the same session on the same branch until the release.
 */
import { randomBytes } from 'node:crypto';
import type { Project, Run } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AccountService } from '../../../../packages/master/src/accounts/index.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/bus.js';
import { RunService, type RunDispatcher } from '../../../../packages/master/src/runs/service.js';
import { SecretVault } from '../../../../packages/master/src/secrets/vault.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let db: MasterDatabase;
let accounts: AccountService;
let svc: RunService;
let project: Project;
let connected: Set<string>;
let starts: Run[];
let resumed: string[];
let released: string[];

beforeEach(() => {
  db = memoryDb();
  const events = new EventBus({ repos: db.repos, transaction: db.transaction });
  const vault = new SecretVault({ repos: db.repos, key: randomBytes(32) });
  vault.put({ name: 'CLAUDE_SETUP_TOKEN', value: 'sk-ant-oat01-abcdef' }); // secret-scan: allow (fake)
  accounts = new AccountService({ db, repos: db.repos, vault, events });
  project = db.repos.projects.create({ slug: 'alpha', name: 'Alpha' });
  connected = new Set();
  [starts, resumed, released] = [[], [], []];
  svc = new RunService({
    db,
    repos: db.repos,
    accounts,
    events,
    connectedNodes: () => db.repos.nodes.list().filter((n) => connected.has(n.id)),
  });
  svc.setDispatcher({
    start: (r) => (starts.push(r), Promise.resolve()),
    stop: (r) => (released.push(r.id), Promise.resolve(false)),
    input: () => Promise.resolve(),
    resume: (r) => (resumed.push(r.id), Promise.resolve()),
  } as RunDispatcher);
});
afterEach(() => db.close());

const node = (name: string) => {
  const n = db.repos.nodes.create({ name, url: `http://${name}`, arch: 'arm64' } as never);
  db.repos.nodes.update(n.id, { status: 'ready' });
  connected.add(n.id);
  return n;
};
const account = (name: string) =>
  accounts.create({ provider: 'claude', name, kind: 'subscription', secret: 'CLAUDE_SETUP_TOKEN' }, 'owner');

/** A dev run the owner took over: interrupted, its session and worktree kept on the node. */
function takenOver(nodeId: string, accountId: string): Run {
  const task = db.repos.tasks.create({ project_id: project.id, title: 'work', status: 'in_progress' } as never);
  const run = db.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'claude-sonnet-5-6',
    effort: 'medium',
    status: 'idle',
    node_id: nodeId,
    account_id: accountId,
    task_ids: [task.id],
  } as never) as Run;
  return db.repos.runs.update(run.id, { session_ref: 'S1', takeover: true, reason: 'taken over by owner' }) as Run;
}
const say = (run: Run) => svc.input(db.repos.runs.get(run.id) as Run, 'now fix the test', 'owner').catch(() => null);
const settle = () => new Promise((r) => setTimeout(r, 20));

describe('a message to a taken-over run whose account or node is unavailable for a while', () => {
  it('control: with its account and node available the same session resumes', async () => {
    const run = takenOver(node('pi').id, account('claude-a').id);
    await say(run);
    expect(resumed).toEqual([run.id]);
    expect(starts).toEqual([]);
  });

  it('its account is at the usage limit: the run stays taken over, its worktree stays', async () => {
    const pi = node('pi');
    const a = account('claude-a');
    account('claude-b');
    const run = takenOver(pi.id, a.id);
    db.repos.accounts.update(a.id, { state: 'limited', limited_until: '2099-01-01T00:00:00.000Z' } as never);
    await say(run);
    await settle();
    expect({
      status: db.repos.runs.get(run.id)?.status,
      worktree_dropped: released.includes(run.id),
      started: starts.map((r) => r.mode),
    }).toEqual({ status: 'idle', worktree_dropped: false, started: [] });
  });

  it('its node is disconnected for a moment: the run stays taken over', async () => {
    const pi = node('pi');
    node('deck');
    const run = takenOver(pi.id, account('claude-a').id);
    connected.delete(pi.id);
    await say(run);
    await settle();
    expect({ status: db.repos.runs.get(run.id)?.status, started: starts.map((r) => r.mode) }).toEqual({
      status: 'idle',
      started: [],
    });
  });
});
