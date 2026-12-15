// VM-1993 bug hunt (rights): a project controller session stopped while its node is unreachable ends `stopped`
// (RunService.stop, "node unreachable"), but its session token `controller:<project>` (named `run <id>`) is never
// revoked: unlike `run:<id>` tokens it is not checked against the run's status, so it stays valid for good.
// Expected: tokens.ts `revokeRunTokens` — "Deletes the tokens of a run (called when the run ends or goes idle)";
// API.md POST /projects/:id/controller: "session token scope controller:<project>, revoked when the session idles or ends".
import type { FastifyInstance } from 'fastify';
import { pino } from '../../../../packages/master/node_modules/pino/pino.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let db: MasterDatabase;
let app: FastifyInstance;
let tokens: TokenService;
let owner = '';

beforeAll(async () => {
  db = memoryDb(Date.now());
  tokens = new TokenService({ repos: db.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  app = await buildApp({ env: loadEnv({ VIBEM_ROLE: 'master' }), logger: pino({ level: 'silent' }), db, tokens });
});

afterAll(async () => {
  await app.close();
  db.close();
});

const call = (secret: string, method: string, url: string, payload?: object) =>
  app.inject({
    method: method as never,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${secret}` },
    ...(payload ? { payload } : {}),
  });

describe('controller session token after its run ended', () => {
  it('is revoked when the owner stops the session while its node is unreachable', async () => {
    const project = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
    // A node the master has no connection to right now (a momentary disconnect, within the lost grace).
    const node = db.repos.nodes.create({ name: 'pi', arch: 'arm64' });
    const run = db.repos.runs.create({
      project_id: project.id,
      mode: 'controller',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
      node_id: node.id,
    } as never);
    // The session token exactly as NodeRunDispatcher.sessionEnv mints it for a project controller.
    const session = tokens.create({ scope: `controller:${project.id}`, name: `run ${run.id}` }).secret;
    expect((await call(session, 'GET', `/projects/${project.slug}/tasks`)).statusCode).toBe(200);

    const stopped = await call(owner, 'POST', `/runs/${run.id}/stop`, {});
    expect(stopped.statusCode).toBe(200);
    expect(db.repos.runs.get(run.id)?.status).toBe('stopped');

    // The run has ended: its session token must be dead (401), not a standing controller credential.
    const after = await call(session, 'POST', `/projects/${project.slug}/tasks`, { title: 'written after the end' });
    expect(after.statusCode).toBe(401);
    expect(tokens.resolve(session)).toBeUndefined();
  });
});
