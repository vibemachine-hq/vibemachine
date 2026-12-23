// VM-2222 (core bug hunt, plcx): `guards.controller` (API calls, tasks created, inbox items, …) never applies to a
// project controller's session. Its token has the scope `controller:<project>` and GuardService.check counts only
// `run:` tokens, so a looping controller is not refused, not held and not stopped.
// Expected: SPEC §17.19 "Controllers have higher limits (guards.controller)", docs/API.md "Guards" ("`guards.controller`
// for controller/chat runs"). Control: a chat session (a `run:` token) over the same limit is refused.
import type { Project, Run } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from '../../../../packages/master/node_modules/pino/pino.js';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

const LIMIT = 3;
/** Unlike each other, so that the duplicate check has nothing to refuse. */
const TITLES = ['Export invoices as PDF', 'Rename the login button', 'Rotate nightly logs', 'Cache avatars', 'Fix Dutch dates'];
let mdb: MasterDatabase;
let app: FastifyInstance;
let tokens: TokenService;
let project: Project;
let nodeId: string;

beforeAll(async () => {
  mdb = memoryDb();
  tokens = new TokenService({ repos: mdb.repos });
  const guards = { controller: { tasks_created: LIMIT } };
  mdb.repos.config.put({ guards } as never);
  project = mdb.repos.projects.create({ slug: 'alpha', name: 'Alpha', config_overrides: { guards } as never });
  nodeId = mdb.repos.nodes.create({ name: 'n1', arch: 'arm64' } as never).id;
  app = await buildApp({ env: loadEnv({ VIBEM_ROLE: 'master' }), logger: pino({ level: 'silent' }), db: mdb, tokens });
  app.guards!.setStopper(async () => undefined);
  app.guards!.setHoldHooks({ ask: async () => undefined, tell: async () => undefined });
});
afterAll(async () => {
  await app.close();
  mdb.close();
});

/** A running session with its token as NodeRunDispatcher.sessionEnv mints it, creating tasks over the limit. */
async function createTasks(mode: 'controller' | 'chat') {
  const run = mdb.repos.runs.create({
    project_id: project.id,
    mode,
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
    node_id: nodeId,
  } as never) as Run;
  const scope = mode === 'controller' ? `controller:${project.id}` : `run:${run.id}`;
  const { secret } = tokens.create({ scope, name: `run ${run.id}` });
  const statuses: number[] = [];
  for (const title of TITLES) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/projects/alpha/tasks',
      headers: { authorization: `Bearer ${secret}` },
      payload: { title: `${title} (${mode})` },
    });
    statuses.push(res.statusCode);
  }
  return { statuses, counted: app.guards!.counts(run.id)?.tasks_created ?? null };
}
const OVER = { statuses: [201, 201, 201, 429, 429], counted: LIMIT };

it('control: a chat session is refused past guards.controller.tasks_created', async () => {
  expect(await createTasks('chat')).toEqual(OVER);
});

it('a project controller session is refused past guards.controller.tasks_created', async () => {
  expect(await createTasks('controller')).toEqual(OVER);
});
