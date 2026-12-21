// A post-run push the remote refuses for auth/permission (task VM-2182, research VM-2178 case R2): the run ends failed
// with the remote's message, its task goes back to ready without losing an attempt, and two such runs in a row hold the
// project with one inbox item naming the repo and the fix, so the scheduler starts no third run.
// Wiring as in packages/master/src/app.ts: RunService afterEnd → setupHold.check (then the stall check).
import { randomBytes } from 'node:crypto';
import type { InboxCreate, Project, Run } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { AccountService } from '../accounts/index.js';
import { TokenService } from '../auth/tokens.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/bus.js';
import { InboxService } from '../inbox/index.js';
import { Scheduler } from '../scheduler/service.js';
import { SecretVault } from '../secrets/vault.js';
import { TaskService } from '../tasks/index.js';
import { NodeRunDispatcher } from './dispatch.js';
import { selectMode } from './mode.js';
import { isPushDenied, pushDenials, pushDeniedReason, pushDeniedRepos } from './push-denied.js';
import { RunService } from './service.js';
import { isSetupFailure, SetupHoldMonitor } from './setup-hold.js';
import { StallMonitor } from './stall.js';

/** What the node reports for a Gitea read:repository token (the research's reproduction). */
const GITEA_403 =
  "app: git push failed: remote: Forbidden\nfatal: unable to access 'http://vibem-test-gitea:3000/vibem-it/app.git/': " +
  'The requested URL returned error: 403';
const GITHUB_DENIED =
  'lib: git push failed: remote: Permission to acme/lib.git denied to vibem-bot.\nfatal: unable to access ' +
  "'https://github.com/acme/lib.git/': The requested URL returned error: 403";
const DEPLOY_KEY_RO =
  'lib: git push failed: ERROR: The key you are authenticated with has been marked as read only.\nfatal: Could not ' +
  'read from remote repository.';

describe('pushDenials (VM-2182)', () => {
  it('finds auth/permission refusals of a push, not other git errors or the node’s own refusals', () => {
    expect(pushDenials([GITEA_403, GITHUB_DENIED, DEPLOY_KEY_RO]).map((d) => d.repo)).toEqual(['app', 'lib', 'lib']);
    expect(pushDenials([GITEA_403])[0]!.message).toBe(
      "remote: Forbidden fatal: unable to access 'http://vibem-test-gitea:3000/vibem-it/app.git/': The requested URL " +
        'returned error: 403',
    );
    expect(
      pushDenials([
        'app: git push failed: ! [rejected] vibem/run-x -> vibem/run-x (non-fast-forward)',
        'app: git push failed: connection refused',
        'app: push refused: commit 0123 adds core.1 (core dump name, 2.0 MB) — 403 files', // the node's own (VM-675)
        'app: git fetch failed: remote: Forbidden 403', // not the push
        'app: listing commits failed',
      ]),
    ).toEqual([]);
    expect(pushDenials(undefined)).toEqual([]);
  });

  it('the reason carries the remote message and names the repos', () => {
    const reason = pushDeniedReason(pushDenials([GITEA_403, GITHUB_DENIED]));
    expect(reason).toMatch(/^push denied by the remote: app: git push failed: remote: Forbidden .*error: 403; lib: /);
    expect(pushDeniedRepos(reason)).toEqual(['app', 'lib']);
    expect(isPushDenied({ status: 'failed', reason })).toBe(true);
    expect(isPushDenied({ status: 'succeeded', reason })).toBe(false);
    // A started run is a setup failure only when its push was denied.
    const started = { mode: 'dev' as const, status: 'failed' as const, started_at: '2026-12-21T10:00:00.000Z' };
    expect(isSetupFailure({ ...started, reason })).toBe(true);
    expect(isSetupFailure({ ...started, reason: 'agent failed' })).toBe(false);
  });
});

describe('a refused post-run push (VM-2182)', () => {
  let mdb: MasterDatabase;
  let runs: RunService;
  let dispatcher: NodeRunDispatcher;
  let setupHold: SetupHoldMonitor;
  let scheduler: Scheduler;
  let project: Project;
  let nodeId: string;
  const now = Date.now();

  beforeEach(() => {
    mdb = memoryDb();
    const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
    const tasks = new TaskService({ db: mdb, events });
    const inbox = new InboxService({ db: mdb, tasks, events });
    const vault = new SecretVault({ repos: mdb.repos, key: randomBytes(32) });
    vault.put({ name: 'CLAUDE_SETUP_TOKEN', value: 'sk-ant-oat01-abcdef' }); // secret-scan: allow (fake)
    const accounts = new AccountService({ db: mdb, repos: mdb.repos, vault, events });
    accounts.create({ provider: 'claude', name: 'c', kind: 'subscription', secret: 'CLAUDE_SETUP_TOKEN' }, 'owner');
    const node = mdb.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never);
    mdb.repos.nodes.update(node.id, { status: 'ready', capacity: { ...node.capacity, max_runs: 5 } } as never);
    nodeId = node.id;
    project = mdb.repos.projects.create({ slug: 'loop', name: 'Loop' });
    mdb.repos.repos.create({
      project_id: project.id,
      name: 'app',
      role: 'code',
      remote: 'http://vibem-test-gitea:3000/vibem-it/app.git',
    } as never);
    mdb.repos.tasks.create({ project_id: project.id, title: 'Add a README' } as never);
    const createItem = (input: InboxCreate) => inbox.create(input, null, { kind: 'controller', actor: 'system' });
    setupHold = new SetupHoldMonitor({ repos: mdb.repos, events, createItem });
    const stall = new StallMonitor({ repos: mdb.repos, events, createItem, now: () => now });
    const choose = (p: Project, config: Parameters<typeof selectMode>[2]) =>
      selectMode({ repos: mdb.repos, tasks: new TaskService({ db: mdb }) }, p.id, config, null, now);
    runs = new RunService({
      db: mdb,
      repos: mdb.repos,
      accounts,
      events,
      now: () => now,
      connectedNodes: () => mdb.repos.nodes.list(),
      selectMode: choose,
      afterEnd: (run: Run) => {
        stall.recordProgress(run);
        if (!setupHold.check(run).held) stall.check(run);
      },
    });
    dispatcher = new NodeRunDispatcher({
      repos: mdb.repos,
      nodes: { startRun: () => Promise.resolve(), stopRun: () => Promise.resolve(true) },
      runs,
      tokens: new TokenService({ repos: mdb.repos }),
      events,
    });
    scheduler = new Scheduler({
      repos: mdb.repos,
      runs,
      selectMode: choose,
      now: () => now,
      setupHold: (p) => setupHold.heldBy(p)?.reason ?? null,
    });
  });
  afterEach(() => mdb.close());

  /** The scheduler's next dev run, as the node runs it: it starts its task, works, and its push gets a 403. */
  async function refusedRun(): Promise<Run | null> {
    const started = (await scheduler.tick()).started;
    if (started.length === 0) return null;
    const run = mdb.repos.runs.list({ project_id: project.id }).find((r) => r.status === 'queued') as Run;
    const task = mdb.repos.tasks.list(project.id)[0]!;
    mdb.repos.tasks.update(task.id, { status: 'in_progress' } as never);
    mdb.repos.runs.update(run.id, {
      status: 'running',
      node_id: nodeId,
      started_at: new Date(now).toISOString(),
      task_ids: [task.id],
    } as never);
    dispatcher.onExit(nodeId, {
      type: 'run.exit',
      run_id: run.id,
      outcome: 'succeeded',
      reason: 'agent finished',
      exit_code: 0,
      oom: false,
      killed: false,
      at: new Date(now).toISOString(),
      commits: [{ repo: 'app', sha: 'a'.repeat(40), message: 'docs: README' }],
      git_errors: [GITEA_403],
    });
    return mdb.repos.runs.get(run.id) as Run;
  }

  const blocked = () =>
    mdb.repos.inbox.list({ project_id: project.id }).filter((i) => i.type === 'blocked' && i.status === 'open');

  it('ends the run failed with the remote message; two in a row hold the project and start no third run', async () => {
    const first = (await refusedRun())!;
    expect(first.status).toBe('failed');
    expect(first.reason).toMatch(/^push denied by the remote: app: git push failed: remote: Forbidden .* 403$/);
    // Its task is ready again with the reason on top of its handoff, no attempt lost.
    const task = mdb.repos.tasks.list(project.id)[0]!;
    expect(task).toMatchObject({ status: 'ready', attempts: 0 });
    expect(task.handoff).toContain('push denied by the remote: app');
    expect(setupHold.heldBy(project)).toBeNull();
    expect(blocked()).toHaveLength(0);

    const second = (await refusedRun())!;
    expect(second.status).toBe('failed');
    expect(setupHold.heldBy(project)).not.toBeNull();
    const items = blocked();
    expect(items).toHaveLength(1);
    expect(items[0]!.title).toBe('Loop: the credential of app cannot push');
    expect(items[0]!.context).toContain('write access');
    expect(items[0]!.context).toContain('Repos page');
    expect(items[0]!.context).toContain(second.id);

    // No third run while held.
    expect(await refusedRun()).toBeNull();
    expect(mdb.repos.runs.list({ project_id: project.id })).toHaveLength(2);
    expect(scheduler.status().projects.find((p) => p.slug === 'loop')?.reason).toMatch(
      /^waiting after setup failure: push denied by the remote: app/,
    );
  });
});
