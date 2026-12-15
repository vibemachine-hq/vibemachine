// VM-2008 (found by VM-1993, finding R1): a project controller session stopped while its node is unreachable; its
// session token `controller:<project>` (named `run <id>`) must die when the run ends (tokens.ts revokeRunTokens:
// "called when the run ends or goes idle"; API.md POST /projects/:id/controller: "revoked when the session idles or
// ends"). Since VM-2014 such a stop waits for the node (`stamps.stop_pending`) and the session lives on until the node
// takes the stop or is given up (`lost`, VM-2102): the token dies with that end, not with the stop request.
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import { TokenService } from './tokens.js';
import type { MasterDatabase } from '../db/index.js';
import { loadEnv } from '../env.js';
import { memoryDb } from '../../test/db.js';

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

describe('controller session token after its run ended (VM-2008)', () => {
  it('is revoked when a session stopped while its node is unreachable ends', async () => {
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
    // VM-2014: the stop waits for the node; the session (and so its token) is still alive meanwhile.
    expect(db.repos.runs.get(run.id)).toMatchObject({ status: 'running', stamps: { stop_pending: {} } });
    expect((await call(session, 'GET', `/projects/${project.slug}/tasks`)).statusCode).toBe(200);

    // The node does not come back: past the lost grace the sweep gives the session up (`lost`).
    db.repos.nodes.update(node.id, {
      status: 'unreachable',
      last_heartbeat: { at: new Date(Date.now() - 24 * 3_600_000).toISOString() },
    } as never);
    app.nodes!.sweep();
    expect(db.repos.runs.get(run.id)?.status).toBe('lost');

    // The run has ended: its session token must be dead (401), not a standing controller credential.
    const after = await call(session, 'POST', `/projects/${project.slug}/tasks`, { title: 'written after the end' });
    expect(after.statusCode).toBe(401);
    expect(tokens.resolve(session)).toBeUndefined();
    // Deleted, not only refused: the token list no longer shows it.
    expect(tokens.list().some((t) => t.name === `run ${run.id}`)).toBe(false);
  });
});
