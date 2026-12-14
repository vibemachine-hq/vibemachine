// A guard hit pauses the run (VM-1763): the run's 429 says so, its controller decides through
// POST /runs/:id/guards/decide (only its own project's), and the owner may answer the health card instead.
import type { InboxItem, Project, Run } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { guardHoldKey } from '../src/guards/index.js';
import { memoryDb } from './db.js';

let mdb: MasterDatabase;
let app: FastifyInstance;
let tokens: TokenService;
let owner: string;
let project: Project;
let other: Project;
let nodeId: string;
const stops: string[] = [];

beforeAll(async () => {
  mdb = memoryDb();
  tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  project = mdb.repos.projects.create({
    slug: 'alpha',
    name: 'Alpha',
    config_overrides: { guards: { run: { dev: { api_calls: 3 } } } } as never,
  });
  other = mdb.repos.projects.create({ slug: 'beta', name: 'Beta' });
  nodeId = mdb.repos.nodes.create({ name: 'n1', arch: 'arm64' } as never).id;
  app = await buildApp({ env: loadEnv({ VIBEM_ROLE: 'master' }), logger: pino({ level: 'silent' }), db: mdb, tokens });
  // The soft stop and the session messages need a node; record them instead.
  app.guards!.setStopper(async (run) => {
    stops.push(run.id);
  });
  app.guards!.setHoldHooks({ ask: async () => undefined, tell: async () => undefined });
});
afterAll(async () => {
  await app.close();
  mdb.close();
});

function run() {
  const r = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
    node_id: nodeId,
  } as never) as Run;
  return { id: r.id, token: tokens.create({ scope: `run:${r.id}` }).secret };
}
async function call(method: 'GET' | 'POST', url: string, payload: object | undefined, bearer: string) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${bearer}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as Record<string, unknown> & { error?: Record<string, unknown> } };
}
async function hit(r: { token: string }) {
  let last = await call('GET', '/projects/alpha/tasks', undefined, r.token);
  for (let i = 0; i < 4 && last.status === 200; i++)
    last = await call('GET', '/projects/alpha/tasks', undefined, r.token);
  return last;
}

describe('guard holds over the API (VM-1763)', () => {
  it("pauses the run; its project's controller raises it, others may not", async () => {
    const r = run();
    const paused = await hit(r);
    expect(paused.status).toBe(429);
    expect(paused.body.error).toMatchObject({ code: 'guard_exceeded', details: { paused: true, guard: 'api_calls' } });
    // A run decides nothing, a controller of another project neither.
    const self = await call('POST', `/runs/${r.id}/guards/decide`, { decision: 'end', reason: 'mine' }, r.token);
    expect(self.status).toBe(403); // runs have no scope for it
    const foreign = tokens.create({ scope: `controller:${other.id}` }).secret;
    expect(
      (await call('POST', `/runs/${r.id}/guards/decide`, { decision: 'raise', to: 6, reason: 'go on' }, foreign))
        .status,
    ).toBe(403);
    const ctl = tokens.create({ scope: `controller:${project.id}` }).secret;
    const raised = await call(
      'POST',
      `/runs/${r.id}/guards/decide`,
      { decision: 'raise', to: 6, reason: 'long migration' },
      ctl,
    );
    expect(raised.status, JSON.stringify(raised.body)).toBe(200);
    expect(raised.body).toMatchObject({ guard: 'api_calls', decision: 'raise', from: 3, to: 6 });
    expect((await call('GET', '/projects/alpha/tasks', undefined, r.token)).status).toBe(200);
    const card = mdb.repos.inbox.byDedupKey(guardHoldKey(r.id)) as InboxItem;
    expect(card).toMatchObject({ type: 'health', status: 'resolved' });
    expect(card.title).toContain('raised 3 → 6 by the Controller: long migration');
    // Nothing pending any more.
    expect((await call('POST', `/runs/${r.id}/guards/decide`, { decision: 'end', reason: 'late' }, ctl)).status).toBe(
      409,
    );
  });

  it('the owner answers the card with End: a clean end, the card shows it', async () => {
    const r = run();
    await hit(r);
    const card = mdb.repos.inbox.byDedupKey(guardHoldKey(r.id)) as InboxItem;
    expect(card.options.map((o) => o.key)).toEqual(['raise', 'end']);
    const answered = await call('POST', `/inbox/${card.id}/answer`, { option: 'end' }, owner);
    expect(answered.status, JSON.stringify(answered.body)).toBe(200);
    await new Promise((res) => setImmediate(res));
    expect(stops).toContain(r.id);
    const after = mdb.repos.runs.get(r.id) as Run;
    expect(after.stamps.guard_hold).toBeUndefined();
    expect(after.stamps.guard_decisions?.[0]).toMatchObject({ decision: 'end', by: 'owner' });
    expect((mdb.repos.inbox.get(card.id) as InboxItem).title).toContain('ended cleanly by the owner');
  });
});
