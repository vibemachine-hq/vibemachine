// POST /nodes/:id/cordon and /uncordon (task VM-450): owner and global controller; the answer is the node with its
// cordon reason; project controllers and run tokens are refused.
import type { Node } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { memoryDb } from './db.js';

let db: MasterDatabase;
let app: FastifyInstance;
let tokens: TokenService;
let owner: string;
beforeEach(async () => {
  db = memoryDb();
  tokens = new TokenService({ repos: db.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  app = await buildApp({ env: loadEnv({ VIBEM_ROLE: 'master' }), logger: pino({ level: 'silent' }), db, tokens });
});
afterEach(async () => {
  await app.close();
  db.close();
});

const post = async (path: string, token = owner) => {
  const res = await app.inject({
    method: 'POST',
    url: `/api/v1${path}`,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    payload: '{}',
  });
  return { status: res.statusCode, body: res.json() as Node & { error?: { code: string } } };
};

describe('POST /nodes/:id/cordon|uncordon (task VM-450)', () => {
  it('owner and global controller cordon and uncordon; the node says why it is cordoned', async () => {
    const node = db.repos.nodes.create({ name: 'pi', arch: 'arm64' });
    const c = await post('/nodes/pi/cordon');
    expect(c.status, JSON.stringify(c.body)).toBe(200);
    expect(c.body).toMatchObject({ id: node.id, status: 'cordoned', cordon_reason: 'owner' });
    const got = await app.inject({
      method: 'GET',
      url: `/api/v1/nodes/${node.id}`,
      headers: { authorization: `Bearer ${owner}` },
    });
    expect((got.json() as Node).cordon_reason).toBe('owner');
    // Problems (task VM-469): never connected comes first (error), then the owner's cordon with its fix, since the event.
    const problems = (got.json() as Node).problems!;
    expect(problems.map((p) => [p.code, p.fix?.action ?? null])).toEqual([
      ['unreachable', null],
      ['cordoned_by_owner', 'uncordon'],
    ]);
    expect(problems[1]!.since).toEqual(expect.any(String));
    const list = await app.inject({
      method: 'GET',
      url: '/api/v1/nodes',
      headers: { authorization: `Bearer ${owner}` },
    });
    expect((list.json() as { items: Node[] }).items[0]!.problems!.map((p) => p.code)).toEqual([
      'unreachable',
      'cordoned_by_owner',
    ]);
    const ctl = tokens.create({ scope: 'controller:global' }).secret;
    const u = await post(`/nodes/${node.id}/uncordon`, ctl);
    expect(u.status).toBe(200);
    // It never connected: uncordoned, it is offline rather than ready (VM-557).
    expect(u.body).toMatchObject({ status: 'unreachable', cordon_reason: null });
    expect(
      db.repos.events
        .list({ types: ['node.status'], limit: 5 })
        .map((e) => e.actor)
        .reverse(),
    ).toEqual(['owner', 'controller:global']);
    expect((await post('/nodes/nope/cordon')).status).toBe(404);
  });

  it('project controllers and run tokens get 403', async () => {
    db.repos.nodes.create({ name: 'pi', arch: 'arm64' });
    const project = db.repos.projects.create({ slug: 'demo', name: 'Demo' });
    const pctl = tokens.create({ scope: `controller:${project.id}` }).secret;
    expect((await post('/nodes/pi/cordon', pctl)).status).toBe(403);
    expect((await post('/nodes/pi/uncordon', pctl)).status).toBe(403);
    expect((await post('/nodes/pi/drain', pctl)).status).toBe(403);
    const run = db.repos.runs.create({
      project_id: project.id,
      mode: 'dev',
      provider: 'claude',
      model: 'haiku',
      effort: 'low',
      status: 'running',
    });
    const runToken = tokens.create({ scope: `run:${run.id}` }).secret;
    expect((await post('/nodes/pi/cordon', runToken)).status).toBe(403);
    expect((await post('/nodes/pi/drain', runToken)).status).toBe(403);
    expect(db.repos.nodes.getByName('pi')!.status).toBe('ready');
  });

  it('POST /nodes/:id/drain (task VM-5): draining with active runs (counted in runs_resources), drained without', async () => {
    const node = db.repos.nodes.create({ name: 'pi', arch: 'arm64' });
    const project = db.repos.projects.create({ slug: 'demo', name: 'Demo' });
    const run = db.repos.runs.create({
      project_id: project.id,
      mode: 'dev',
      provider: 'claude',
      model: 'haiku',
      effort: 'low',
      status: 'running',
      node_id: node.id,
    });
    const ctl = tokens.create({ scope: 'controller:global' }).secret;
    const d = await post('/nodes/pi/drain', ctl);
    expect(d.status, JSON.stringify(d.body)).toBe(200);
    expect(d.body).toMatchObject({ status: 'draining', cordon_reason: null, runs_resources: { active_runs: 1 } });
    expect(d.body.problems!.map((p) => p.code)).toContain('draining');
    db.repos.runs.update(run.id, { status: 'succeeded' });
    const again = await post(`/nodes/${node.id}/drain`);
    expect(again.body).toMatchObject({ status: 'cordoned', cordon_reason: 'drain' });
    expect((await post('/nodes/nope/drain')).status).toBe(404);
  });
});
