// VM-1277 (found by the backend bug hunt VM-1223): a run left `queued` by a master restart (the master died between creating the run and dispatching it:
// RunService.start awaits attachments and task files before dispatcher.start sets `starting`) is never recovered.
// Nothing at startup or on the node's reconnect (onNodeSessions looks at starting/running only) ends or re-dispatches
// it, yet the scheduler counted it as active: the project's one stream and a max_parallel_runs slot stayed taken for
// good. The master now ends such runs `lost` when it starts, which releases their tasks.
import type { Project, Run } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider } from '../src/git/index.js';
import { memoryDb } from './db.js';

let mdb: MasterDatabase;
let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  mdb.close();
});

it('a run left queued by a master restart does not hold its project and a slot for ever', async () => {
  mdb = memoryDb();
  // State the previous master process left behind: a dev run created and placed, never dispatched.
  const project = mdb.repos.projects.create({ slug: 'alpha', name: 'Alpha' }) as Project;
  const node = mdb.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never);
  mdb.repos.nodes.update(node.id, { status: 'ready' } as never);
  const task = mdb.repos.tasks.create({ project_id: project.id, title: 'Work' } as never);
  mdb.repos.tasks.update(task.id, { status: 'in_progress' });
  const run = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'queued',
    node_id: node.id,
    task_ids: [task.id],
    created_at: new Date(Date.now() - 3 * 3_600_000).toISOString(),
  } as never) as Run;

  // The master starts again on that database.
  const tokens = new TokenService({ repos: mdb.repos });
  const owner = tokens.create({ scope: 'owner' }).secret;
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens,
    git: new FakeGitProvider(),
  });
  await app.ready();

  const res = await app.inject({
    method: 'GET',
    url: '/api/v1/scheduler',
    headers: { authorization: `Bearer ${owner}` },
  });
  const entry = (res.json() as { projects: { slug: string; state: string; reason: string }[] }).projects.find(
    (p) => p.slug === 'alpha',
  );
  expect({ status: mdb.repos.runs.get(run.id)?.status, scheduler: entry?.state }).not.toEqual({
    status: 'queued',
    scheduler: 'running',
  });
  const ended = mdb.repos.runs.get(run.id)!;
  expect(ended).toMatchObject({ status: 'lost', reason: 'the master restarted before the run was sent to its node' });
  // Its task is free for the next run.
  expect(mdb.repos.tasks.get(task.id)?.status).not.toBe('in_progress');
});

it('a run waiting for its setup retry (VM-1744) stays queued across a restart, its task with it', async () => {
  mdb = memoryDb();
  const project = mdb.repos.projects.create({ slug: 'alpha', name: 'Alpha' }) as Project;
  const node = mdb.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never);
  const task = mdb.repos.tasks.create({ project_id: project.id, title: 'Work' } as never);
  mdb.repos.tasks.update(task.id, { status: 'in_progress' });
  const retryAt = new Date(Date.now() + 5 * 60_000).toISOString();
  const run = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'queued',
    node_id: node.id,
    task_ids: [task.id],
    stamps: {
      setup_retry: {
        attempts: [{ at: new Date().toISOString(), reason: 'clone stalled', node_id: node.id, retry_at: retryAt }],
        next_at: retryAt,
      },
    },
  } as never) as Run;
  const tokens = new TokenService({ repos: mdb.repos });
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens,
    git: new FakeGitProvider(),
  });
  await app.ready();
  expect(mdb.repos.runs.get(run.id)).toMatchObject({ status: 'queued' });
  expect(mdb.repos.tasks.get(task.id)?.status).toBe('in_progress');
});
