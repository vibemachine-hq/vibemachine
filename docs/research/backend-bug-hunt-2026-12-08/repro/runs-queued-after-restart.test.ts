// VM-1223 repro: a run left `queued` by a master restart (the master died between creating the run and dispatching it:
// RunService.start awaits attachments and task files before dispatcher.start sets `starting`) is never recovered.
// Nothing at startup or on the node's reconnect (onNodeSessions looks at starting/running only) ends or re-dispatches
// it, yet the scheduler counts it as active: the project's one stream and a max_parallel_runs slot stay taken for good.
import type { Project, Run } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from '../../../../packages/master/node_modules/pino/pino.js';
import { afterEach, expect, it } from 'vitest';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { FakeGitProvider } from '../../../../packages/master/src/git/index.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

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
  // Fails today: the run is still 'queued' hours later and the scheduler reports the project as running a dev run.
  expect({ status: mdb.repos.runs.get(run.id)?.status, scheduler: entry?.state }).not.toEqual({
    status: 'queued',
    scheduler: 'running',
  });
});
