// VM-1993 bug hunt (rights): the events WebSocket (`GET /api/v1/events`) checks its token only at the upgrade
// (events/ws.ts subscriptionFor in preValidation); a socket opened with an API token the owner then revokes
// (DELETE /tokens/:id), or with the token of a run that has ended, keeps streaming every new event of its scope.
// Expected: API.md `DELETE /tokens/:id (revoke)`; tokens.ts "undefined when ... the run has ended" — a revoked or dead
// token reads nothing more (REST answers 401), so its live stream must close too.
import type { Project } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from '../../../../packages/master/node_modules/pino/pino.js';
import { WebSocket } from '../../../../packages/master/node_modules/ws/index.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { memoryDb } from '../../../../packages/master/test/db.js';
import { listenOnTestPort } from '../../../../packages/master/test/ports.js';

let mdb: MasterDatabase;
let app: FastifyInstance;
let tokens: TokenService;
let owner: string;
let project: Project;
let port: number;
const sockets: WebSocket[] = [];

beforeEach(async () => {
  mdb = memoryDb(Date.now());
  tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  project = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
  app = await buildApp({ env: loadEnv({ VIBEM_ROLE: 'master' }), logger: pino({ level: 'silent' }), db: mdb, tokens });
  port = await listenOnTestPort((p) => app.listen({ port: p, host: '127.0.0.1' }));
});
afterEach(async () => {
  for (const ws of sockets.splice(0)) ws.terminate();
  await app.close();
  mdb.close();
});

/** Opens the event stream with `bearer` and records the types it receives. */
async function subscribe(bearer: string): Promise<{ ws: WebSocket; types: string[] }> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/v1/events?topics=task`, {
    headers: { authorization: `Bearer ${bearer}` },
  });
  sockets.push(ws);
  const types: string[] = [];
  ws.on('message', (m) => types.push((JSON.parse(String(m)) as { type: string }).type));
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  return { ws, types };
}

/**
 * Everything the server sent before this call has arrived: a ping's pong comes after it on the same connection (or
 * the server closed the socket).
 */
function drained(ws: WebSocket): Promise<'open' | 'closed'> {
  return new Promise((resolve) => {
    if (ws.readyState !== WebSocket.OPEN) return resolve('closed');
    ws.once('close', () => resolve('closed'));
    ws.once('pong', () => resolve('open'));
    ws.ping();
  });
}

async function ownerCreatesTask(title: string) {
  const res = await app.inject({
    method: 'POST',
    url: `/api/v1/projects/${project.id}/tasks`,
    headers: { authorization: `Bearer ${owner}` },
    payload: { title },
  });
  expect(res.statusCode).toBe(201);
}

describe('the events WebSocket after its token stops being valid', () => {
  it('streams nothing more once the owner revokes the API token it was opened with', async () => {
    const leaked = tokens.create({ scope: 'owner', name: 'ci script' });
    const { ws, types } = await subscribe(leaked.secret);

    const revoke = await app.inject({
      method: 'DELETE',
      url: `/api/v1/tokens/${leaked.token.id}`,
      headers: { authorization: `Bearer ${owner}` },
    });
    expect(revoke.statusCode).toBe(200);
    const rest = await app.inject({
      method: 'GET',
      url: '/api/v1/projects',
      headers: { authorization: `Bearer ${leaked.secret}` },
    });
    expect(rest.statusCode).toBe(401); // the token is dead for REST

    await ownerCreatesTask('Rotate the deploy key');
    await drained(ws);

    expect(types).not.toContain('task.created');
  });

  it("streams nothing more of the project once the run whose token opened it has ended", async () => {
    const run = mdb.repos.runs.create({
      project_id: project.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
    } as never);
    const runToken = tokens.create({ scope: `run:${run.id}` }).secret;
    const { ws, types } = await subscribe(runToken);

    mdb.repos.runs.update(run.id, { status: 'succeeded' } as never);
    const rest = await app.inject({
      method: 'GET',
      url: `/api/v1/projects/${project.id}/tasks`,
      headers: { authorization: `Bearer ${runToken}` },
    });
    expect(rest.statusCode).toBe(401); // the ended run's token is dead for REST

    await ownerCreatesTask('Rotate the deploy key');
    await drained(ws);

    expect(types).not.toContain('task.created');
  });
});
