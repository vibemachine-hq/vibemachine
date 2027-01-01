// VM-2736 through the real app: a task whose runs changed only documents closes at review without a test run. The runs
// end the way they do in production (a node's `run.exit` over its channel, then the queued run-end merge); only the git
// provider, and the path list the master reads from its branch cache, are fakes.
import type { Project, Run, Task } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NodeAgent, joinMaster, nodeHello } from '../../node/src/index.js';
import { until } from '../../node/test/run-harness.js';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider } from '../src/git/index.js';
import { MergeSecretScan } from '../src/git/merge-scan.js';
import { memoryDb } from './db.js';
import { listenOnTestPort } from './ports.js';

const SHA = 'a1b2c3d4e5f6';
const DOC = 'docs/research/audit/findings.md';

let app: FastifyInstance;
let mdb: MasterDatabase;
let git: FakeGitProvider;
let tokens: TokenService;
let project: Project;
let agent: NodeAgent | undefined;

beforeEach(async () => {
  mdb = memoryDb();
  git = new FakeGitProvider();
  await git.createRepo({ name: 'p-workspace' });
  tokens = new TokenService({ repos: mdb.repos });
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens,
    git,
  });
  project = mdb.repos.projects.create({ slug: 'p', name: 'P' });
  mdb.repos.repos.create({
    provider_access: true,
    project_id: project.id,
    name: 'workspace',
    role: 'workspace',
    remote: 'http://git.fake/vibem/p-workspace.git',
  } as never);
});
afterEach(async () => {
  agent?.stop();
  agent = undefined;
  await app.close();
  mdb.close();
  vi.restoreAllMocks();
});

/** A started task and the dev run working on it. */
function work(over: Partial<Task>, nodeId: string): { task: Task; run: Run } {
  const { id } = mdb.repos.tasks.create({ project_id: project.id, title: 'Audit the docs', ...over } as never);
  const at = new Date().toISOString();
  const task = mdb.repos.tasks.update(id, { status: 'in_progress', started_at: at } as never) as Task;
  const created = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    task_ids: [id],
    node_id: nodeId,
  } as never);
  const branches = { workspace: `vibem/run-${created.id}` };
  const run = mdb.repos.runs.update(created.id, { status: 'running', started_at: at, branches } as never) as Run;
  return { task, run };
}

async function review(task: Task, run: Run): Promise<Task> {
  const res = await app.inject({
    method: 'POST',
    url: `/api/v1/tasks/${task.id}/review`,
    headers: { authorization: `Bearer ${tokens.create({ scope: `run:${run.id}` }).secret}` },
    payload: { integrate: [{ repo: 'workspace', sha: SHA }] },
  });
  expect(res.statusCode, res.body).toBe(200);
  return mdb.repos.tasks.get(task.id)!;
}

const closing = (task: Task) =>
  mdb.repos.events.list({ type: 'task.updated' }).find((e) => e.task_id === task.id && e.summary?.includes('→ done'));

describe('document-only tasks through the app (VM-2736)', () => {
  it('a chore that asks for it closes with the merge on review; a code change or no opt-in keeps the test run', async () => {
    const paths = vi.spyOn(MergeSecretScan.prototype, 'changedPaths');
    // A running run without a node counts as lost.
    const node = mdb.repos.nodes.create({ name: 'pi', arch: 'arm64' } as never).id;
    const reviewed = async (over: Partial<Task>, changed: string[] | null) => {
      paths.mockResolvedValue(changed);
      const { task, run } = work({ type: 'chore', ...over }, node);
      return review(task, run);
    };
    const closed = await reviewed({ test_verification: false }, [DOC]);
    expect(closed.status).toBe('done');
    expect(closing(closed)?.summary).toContain('No test run: its run changed only documents');
    expect((await reviewed({ test_verification: false }, [DOC, 'src/a.ts'])).status).toBe('review');
    expect((await reviewed({ test_verification: false }, null)).status).toBe('review');
    expect((await reviewed({}, [DOC])).status).toBe('review');
  });

  it('if-needed on a task in review closes it in the answer, or the answer and the task say why not (VM-3175)', async () => {
    const paths = vi.spyOn(MergeSecretScan.prototype, 'changedPaths');
    const node = mdb.repos.nodes.create({ name: 'pi', arch: 'arm64' } as never).id;
    const call = async (method: 'GET' | 'PATCH', id: string, payload?: object) =>
      (
        await app.inject({
          method,
          url: `/api/v1/tasks/${id}`,
          headers: { authorization: `Bearer ${tokens.create({ scope: 'owner' }).secret}` },
          ...(payload ? { payload } : {}),
        })
      ).json() as Task;
    const inReview = async (changed: string[]) => {
      paths.mockResolvedValue(changed);
      const { task, run } = work({ type: 'chore' }, node);
      return review(task, run);
    };
    const documents = await inReview([DOC]);
    expect((await call('GET', documents.id)).test_run_reason).toBeUndefined();
    expect((await call('PATCH', documents.id, { test_verification: false })).status).toBe('done');
    const code = await inReview([DOC, 'src/a.ts']);
    const answer = await call('PATCH', code.id, { test_verification: false });
    expect(answer).toMatchObject({ status: 'review', test_run_reason: expect.stringContaining('workspace:src/a.ts') });
    expect((await call('GET', code.id)).test_run_reason).toBe(answer.test_run_reason);
  });

  it('a research task waits for its run: the node reports the exit, the branch merges, the task is done', async () => {
    const port = await listenOnTestPort((p) => app.listen({ port: p, host: '127.0.0.1' }));
    const master = `http://127.0.0.1:${port}`;
    const invite = app.nodes!.createJoinToken({ name: 'pi' });
    const { token } = await joinMaster({ master, joinToken: invite.secret, name: 'pi', hello: nodeHello() });
    const nodeId = mdb.repos.nodes.list()[0]!.id;
    const research = work({ type: 'research' }, nodeId);
    const chore = work({ type: 'chore', test_verification: false }, nodeId);
    agent = new NodeAgent({
      master,
      token,
      hello: () => ({ ...nodeHello(), active_runs: [research.run.id, chore.run.id] }),
      heartbeat: () => ({ cpu: 1 }),
    });
    agent.start();
    await until(() => agent!.state === 'connected', 5000, 'connected');
    // Research work merges at the run end (VM-1839), so the review alone closes nothing.
    expect((await review(research.task, research.run)).status).toBe('review');
    mdb.repos.tasks.update(chore.task.id, { status: 'review' });

    const exit = (run: Run, changed: string[]) =>
      agent!.reportRun({
        type: 'run.exit',
        run_id: run.id,
        outcome: 'succeeded',
        reason: 'done',
        exit_code: 0,
        oom: false,
        killed: false,
        at: new Date().toISOString(),
        branches: { workspace: `vibem/run-${run.id}` },
        commits: [{ repo: 'workspace', sha: SHA, message: 'docs' }],
        changed_paths: { workspace: changed },
      });
    exit(chore.run, [DOC, 'src/a.ts']);
    exit(research.run, [DOC]);
    await until(() => mdb.repos.tasks.get(research.task.id)!.status === 'done', 8000, 'the research task closes');
    expect(closing(research.task)?.summary).toContain('No test run: ');
    // The chore's branch merged as well, but it holds code: a test run verifies it.
    const landed = () => (mdb.repos.runs.get(chore.run.id) as Run).stamps.landed_repos;
    await until(() => !!landed()?.length, 8000, 'the chore merges');
    expect(mdb.repos.tasks.get(chore.task.id)!.status).toBe('review');
  });
});
