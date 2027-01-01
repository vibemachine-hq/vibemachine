// VM-2265 (found by VM-2222): the run-end merge of a repo on a generic https remote (its own credential) runs on the
// run's node. A restarted master has no node yet: the merge keeps its mark (`stamps.merge_pending`, VM-2012) and runs
// when the node is back.
import { randomBytes } from 'node:crypto';
import type { MergeBranchResult, Project, Run } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NodeAgent, joinMaster, nodeHello } from '../../../node/src/index.js';
import { buildApp } from '../app.js';
import { TokenService } from '../auth/tokens.js';
import type { MasterDatabase } from '../db/index.js';
import { loadEnv } from '../env.js';
import { FakeGitProvider } from '../git/index.js';
import { EventBus } from '../events/index.js';
import { HttpError } from '../errors.js';
import { createLogger } from '../logger.js';
import { Redactor } from '../redact.js';
import { SecretVault } from '../secrets/index.js';
import { memoryDb } from '../../test/db.js';
import { holdPort, listenAgain, listenOnTestPort } from '../../test/ports.js';
import { TaskService } from '../tasks/service.js';
import { MERGE_NODE_WAIT_MS, MergeService } from './merge.js';
import { until } from '../../../node/test/run-harness.js';

let app: FastifyInstance;
let db: MasterDatabase;
let agent: NodeAgent;
let row: Run;
let branch: string;
let port: number;
let tokens: TokenService;
let vault: SecretVault;
/** Branches the node was asked to merge; `hold` keeps its answer back (a merge that takes a while). */
let merged: string[];
let hold: boolean;

const master = () =>
  buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: createLogger({ level: 'silent', redactor: new Redactor() }),
    db,
    tokens,
    vault,
    git: new FakeGitProvider(),
  });

/** The run ended with work; `mark` = the previous process died before the merge ran (what queueMerge leaves). */
const ended = (mark: boolean) =>
  db.repos.runs.update(row.id, {
    status: 'succeeded',
    reason: 'agent finished',
    ended_at: new Date().toISOString(),
    branches: { workspace: branch },
    commits: [{ repo: 'workspace', sha: 'c1', message: 'feature' }],
    ...(mark ? { stamps: { merge_pending: [{ id: 'm1', at: new Date().toISOString() }] } } : {}),
  } as never) as Run;
const startAgain = async () => {
  // Another vitest worker would take the free port while the master is down (VM-3167).
  const release = await holdPort(port);
  app = await master();
  await release();
  await listenAgain(app, port);
  await until(() => agent.state === 'connected');
};
const outcome = () => ({
  merges: merged.length,
  events: db.repos.events
    .list({ run_id: row.id } as never)
    .map((e) => e.type)
    .filter((t) => t.startsWith('run.merge')),
  pending: ((db.repos.runs.get(row.id) as Run).stamps.merge_pending ?? []).length,
});

describe('a run-end merge on the node around a master restart', () => {
  beforeEach(async () => {
    merged = [];
    hold = false;
    db = memoryDb();
    // No real fetch for the secret scan (the remote does not exist).
    db.repos.config.put({ security: { secret_scan: 'off' } } as never);
    tokens = new TokenService({ repos: db.repos });
    vault = new SecretVault({ repos: db.repos, key: randomBytes(32) });
    vault.put({ name: 'GIT_CRED', value: 'bot:hunter2-fake' }); // secret-scan: allow (fake)
    app = await master();
    port = await listenOnTestPort((p) => app.listen({ port: p, host: '127.0.0.1' }));
    const url = `http://127.0.0.1:${port}`;
    const invite = app.nodes!.createJoinToken({ name: 'pi' });
    const { token } = await joinMaster({ master: url, joinToken: invite.secret, name: 'pi', hello: nodeHello() });
    agent = new NodeAgent({
      master: url,
      token,
      hello: () => ({ ...nodeHello({ arch: 'arm64' }), active_runs: [] }),
      heartbeat: () => ({ cpu: 1 }),
      gitMerge: async (msg) => {
        merged.push(msg.head);
        if (hold) await new Promise(() => undefined);
        return { status: 'fast_forward', sha: 'f'.repeat(40) };
      },
      initialBackoffMs: 50,
      maxBackoffMs: 50,
    });
    agent.start();
    await until(() => agent.state === 'connected' && db.repos.nodes.list()[0]?.status === 'ready');

    const project = db.repos.projects.create({ slug: 'alpha', name: 'Alpha' }) as Project;
    db.repos.repos.create({
      provider_access: false,
      project_id: project.id,
      name: 'workspace',
      role: 'workspace',
      remote: 'https://git.example.com/acme/alpha.git',
      credential: 'GIT_CRED',
    } as never);
    row = db.repos.runs.create({
      project_id: project.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
      node_id: db.repos.nodes.list()[0]!.id,
    } as never) as Run;
    branch = `vibem/run-${row.id}`;
  });
  afterEach(async () => {
    agent.stop();
    await app.close();
    db.close();
  });

  it('control: with the node connected the run-end merge runs there', async () => {
    const run = ended(false);
    await app.runMerges!.afterRun(run);
    expect(outcome()).toEqual({ merges: 1, events: ['run.merged'], pending: 0 });
  });

  it('a merge left by a crashed master runs once its node is back', async () => {
    await app.close();
    ended(true);
    await startAgain();
    await until(() => merged.length > 0);
    await app.runMerges!.settled();
    expect(outcome()).toEqual({ merges: 1, events: ['run.merged'], pending: 0 });
  });

  it('a merge that runs on the node when the master shuts down is taken up by the next master', async () => {
    hold = true;
    void app.runMerges!.afterRun(ended(false));
    await until(() => merged.length === 1);
    hold = false;
    await app.close();
    await startAgain();
    await until(() => merged.length > 1);
    await app.runMerges!.settled();
    expect(outcome()).toEqual({ merges: 2, events: ['run.merged'], pending: 0 });
  });
});

describe('a run merge whose node is away', () => {
  let mdb: MasterDatabase;
  let git: FakeGitProvider;
  let service: MergeService;
  let run: Run;
  let online: boolean;
  /** What the node answers; the last one repeats. */
  let answers: MergeBranchResult[];
  let calls: { sha?: string }[];
  const away = () => HttpError.conflict('the node is not connected', { reason: 'node_unavailable' });
  const make = () =>
    new MergeService({
      repos: mdb.repos,
      git,
      tasks: new TaskService({ db: mdb }),
      events: new EventBus({ repos: mdb.repos, transaction: mdb.transaction }),
      nodeConnected: () => online,
      nodeMerge: (_run, _repo, input) => {
        if (!online) return Promise.reject(away());
        calls.push({ ...(input.sha ? { sha: input.sha } : {}) });
        return Promise.resolve(answers.length > 1 ? answers.shift()! : answers[0]!);
      },
    });
  const events = () =>
    mdb.repos.events
      .list({ run_id: run.id, order: 'asc' })
      .filter((e) => /^run\.(merge|integrated)/.test(e.type))
      .map((e) => e.type);
  const marks = () => (mdb.repos.runs.get(run.id) as Run).stamps.merge_pending ?? [];

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    mdb = memoryDb();
    online = false;
    calls = [];
    answers = [{ status: 'merged', sha: 'm1' }];
    git = new FakeGitProvider();
    await git.createRepo({ name: 'p-workspace' });
    const project = mdb.repos.projects.create({ slug: 'p', name: 'P' });
    const repo = { provider_access: true, project_id: project.id };
    mdb.repos.repos.create({
      ...repo,
      name: 'workspace',
      role: 'workspace',
      remote: git.repos.get('p-workspace')!.cloneUrl,
    } as never);
    mdb.repos.repos.create({
      ...repo,
      name: 'gen',
      role: 'code',
      remote: 'https://git.example.com/o/gen.git',
      credential: 'GH',
    } as never);
    const node = mdb.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never);
    const created = mdb.repos.runs.create({
      project_id: project.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      node_id: node.id,
    } as never);
    const head = `vibem/run-${created.id}`;
    run = mdb.repos.runs.update(created.id, {
      status: 'succeeded',
      branches: { workspace: head, gen: head },
      commits: [
        { repo: 'workspace', sha: 'c1', message: 'a' },
        { repo: 'gen', sha: 'newest', message: 'c' },
        { repo: 'gen', sha: 'older', message: 'b' },
      ],
    } as never) as Run;
    service = make();
  });
  afterEach(() => {
    service.close();
    vi.useRealTimers();
    mdb.close();
  });

  it('waits for it, keeps the project busy and announces the run once with all its repos', async () => {
    expect((await service.afterRun(run)).map((m) => m.repo)).toEqual(['workspace']);
    await service.settled();
    expect(events()).toEqual(['run.merged']);
    expect(marks()).toMatchObject([{ repos: ['gen'], settled: ['workspace'], run_end: true }]);
    expect(service.busy(run.project_id)).toBe(true);

    service.nodeConnected('another');
    await service.settled();
    expect(marks()).toHaveLength(1);

    online = true;
    service.nodeConnected(run.node_id!);
    await service.settled();
    expect(events()).toEqual(['run.merged', 'run.merged', 'run.integrated']);
    const [integrated] = mdb.repos.events.list({ run_id: run.id, type: 'run.integrated' });
    expect((integrated!.data as { repos: { repo: string }[] }).repos.map((r) => r.repo)).toEqual(['workspace', 'gen']);
    expect(marks()).toEqual([]);
    expect(service.busy(run.project_id)).toBe(false);
    expect(git.merges).toHaveLength(1);
  });

  it('fails visibly after the time limit, also when the node came and went meanwhile', async () => {
    await service.afterRun(run);
    await vi.advanceTimersByTimeAsync(MERGE_NODE_WAIT_MS - 1000);
    service.nodeConnected(run.node_id!);
    await service.settled();
    expect(events()).toEqual(['run.merged']);
    await vi.advanceTimersByTimeAsync(1000);
    await service.settled();
    expect(events()).toEqual(['run.merged', 'run.merge_failed', 'run.integrated']);
    expect(marks()).toEqual([]);
    expect(service.busy(run.project_id)).toBe(false);
  });

  it('goes on after another restart with what is left', async () => {
    await service.afterRun(run);
    service.close();
    service = make();
    expect(service.recoverPending()).toBe(1);
    await service.settled();
    online = true;
    service.nodeConnected(run.node_id!);
    await service.settled();
    expect(events()).toEqual(['run.merged', 'run.merged', 'run.integrated']);
    expect(git.merges).toHaveLength(1);
  });

  it('a branch that is gone because the node had merged it counts as merged', async () => {
    online = true;
    answers = [{ status: 'missing', message: 'gone' }, { status: 'up_to_date' }];
    const [, gen] = await service.afterRun(run);
    expect(calls).toEqual([{}, { sha: 'newest' }]);
    expect(gen!.result.status).toBe('up_to_date');

    answers = [{ status: 'missing', message: 'gone' }];
    const [, lost] = await service.afterRun(run);
    expect(lost!.result.status).toBe('missing');
  });
});
