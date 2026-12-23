// VM-2222 (core bug hunt 2026-12-22): a stop that waits for a restarting node (VM-2014, `stamps.stop_pending`) is sent
// at the node's hello, while the node still waits 2 s to ask again for the env of the run it re-adopts (VM-1661). The
// node then stops the container without post-run git and without a `run.exit`: the master thinks the stop was delivered
// and the run stays `running` for ever, its tasks held, its commits never pushed. Expected (VM-2014, SPEC §17.19): "the
// stop goes out when the node is back; the exit merges as usual". Real master, node agent and run executor; only the
// container runtime and the workspace git are fakes.
import type { Project, Run } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NodeAgent, joinMaster, nodeHello } from '../../../../packages/node/src/index.js';
import { TranscriptSpool } from '../../../../packages/node/src/spool.js';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { FakeGitProvider } from '../../../../packages/master/src/git/index.js';
import { createLogger } from '../../../../packages/master/src/logger.js';
import { Redactor } from '../../../../packages/master/src/redact.js';
import { memoryDb } from '../../../../packages/master/test/db.js';
import { listenOnTestPort } from '../../../../packages/master/test/ports.js';
import { Containers, branch, die, init, recorder, repo, run, text, until, within, world, type World } from './node-harness.js';

let w: World;
let app: FastifyInstance;
let db: MasterDatabase;
let agent: NodeAgent | undefined;
let owner: string;
let row: Run;
let url: string;
let token: string;

beforeEach(async () => {
  w = await world();
  db = memoryDb();
  const git = new FakeGitProvider();
  await git.createRepo({ name: 'alpha-workspace' } as never);
  const tokens = new TokenService({ repos: db.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: createLogger({ level: 'silent', redactor: new Redactor() }),
    db,
    tokens,
    git,
  });
  const port = await listenOnTestPort((p) => app.listen({ port: p, host: '127.0.0.1' }));
  url = `http://127.0.0.1:${port}`;
  const project = db.repos.projects.create({ slug: 'alpha', name: 'Alpha' }) as Project;
  db.repos.repos.create({
    provider_access: true,
    project_id: project.id,
    name: 'workspace',
    role: 'workspace',
    remote: git.repos.get('alpha-workspace')!.cloneUrl,
  } as never);
  const invite = app.nodes!.createJoinToken({ name: 'pi' });
  token = (await joinMaster({ master: url, joinToken: invite.secret, name: 'pi', hello: nodeHello() })).token;
  const task = db.repos.tasks.create({ project_id: project.id, title: 'Feature' } as never);
  db.repos.tasks.update(task.id, { status: 'in_progress' });
  row = db.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
    node_id: db.repos.nodes.list()[0]!.id,
    task_ids: [task.id],
  } as never) as Run;
});
afterEach(async () => {
  agent?.stop();
  agent = undefined;
  await app.close();
  db.close();
  await w.close();
});

/** The run's session lives in a container; its node process is gone (an update, a restart). */
async function nodeRestarts() {
  const boxes = new Containers();
  const one = w.executor(boxes);
  const rec = recorder();
  one.attach(rec.channel);
  await one.start(run({ id: row.id, project_id: row.project_id, branch: `vibem/run-${row.id}`, repos: [repo] } as never));
  await until(() => boxes.boxes.size === 1, 5000, 'container');
  boxes.print('c1', init(), text('working'));
  await until(() => rec.lines.length === 2 && w.adoptState(row.id)?.lines === 2, 5000, 'adoption state saved');
  die(one, boxes);
  return boxes;
}
/** The next node process, wired like main.ts: adoptRuns(), then the agent connects. */
async function nodeIsBack(boxes: Containers) {
  // The production retry of `secrets.request` (runs.ts: adoptRetryMs 2 s).
  const two = w.executor(boxes, { adoptRetryMs: 2_000 });
  agent = new NodeAgent({
    master: url,
    token,
    hello: () => ({ ...nodeHello({ arch: 'arm64' }), active_runs: two.activeRuns() }),
    heartbeat: () => ({ cpu: 1 }),
    runs: two,
    spool: new TranscriptSpool(join(w.tmp, 'spool')),
  });
  two.attach(agent);
  expect(await two.adoptRuns()).toEqual([row.id]);
  agent.start();
  await until(() => agent!.state === 'connected', 5000, 'connected');
  return two;
}
const stop = () =>
  app.inject({
    method: 'POST',
    url: `/api/v1/runs/${row.id}/stop`,
    headers: { authorization: `Bearer ${owner}` },
    payload: {},
  });
const now = () => db.repos.runs.get(row.id) as Run;

describe('VM-2222 a stop that waited for a restarting node', () => {
  it('control: a stop after the re-adoption ends the run and names its branch', async () => {
    const boxes = await nodeRestarts();
    await nodeIsBack(boxes);
    await until(() => boxes.adopted.length === 1, 8000, 're-adopted');
    expect((await stop()).statusCode).toBeLessThan(300);
    await until(() => now().status !== 'running', 5000, 'the exit');
    // (The harness's fake checkout names one fixed branch.)
    expect(now()).toMatchObject({ status: 'stopped', branches: { workspace: branch } });
  });

  it('a stop given while the node was away ends the run too, with its work pushed', async () => {
    const boxes = await nodeRestarts();
    expect((await stop()).statusCode).toBeLessThan(300);
    expect(now()).toMatchObject({ status: 'running', stamps: { stop_pending: { reason: 'stopped by owner' } } });
    const node = await nodeIsBack(boxes);
    await until(() => !node.activeRuns().includes(row.id), 8000, 'the node let the run go');
    await within(() => now().status !== 'running', 3000);
    expect({
      status: now().status,
      stopPending: now().stamps.stop_pending !== undefined,
      branches: now().branches,
      pushed: w.order.filter((o) => o.startsWith('push ')),
    }).toEqual({
      status: 'stopped',
      stopPending: false,
      branches: { workspace: branch },
      pushed: [`push workspace ${branch}`],
    });
  });
});
