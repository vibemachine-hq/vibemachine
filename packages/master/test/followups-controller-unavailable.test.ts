// VM-2018 (bug hunt 2026-12-15, finding P3): a fired follow-up's message to the project controller was lost when the
// controller could not take it now — its session queued or starting (409 controller_starting) or a fresh session
// refused (no node). The run follow-up (FollowupService) was already `fired` and only logged the error; the chat
// follow-up (ChatRequests.checkFollowUp) was already `answered` and only logged it. Now such a message is held in the
// controller queue (`controller_pending`) and goes in once a controller session runs.
// Expected: SPEC §4.3 Follow-ups "the project controller gets a message (held for its usage limit like any) to do it";
// VM-1002: the master delivers the instruction.
import type { FollowupCreated, Project } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { memoryDb } from './db.js';

let mdb: MasterDatabase | undefined;
let app: FastifyInstance | undefined;
let lines: string[];

afterEach(async () => {
  await app?.close();
  mdb?.close();
  app = undefined;
  mdb = undefined;
});

const ticks = async () => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
};

async function start(db: MasterDatabase, tokens: TokenService) {
  lines = [];
  const logger = pino({ level: 'warn' }, { write: (line: string) => void lines.push(line) });
  app = await buildApp({ env: loadEnv({ VIBEM_ROLE: 'master' }), logger, db, tokens });
  await app.ready();
}

const logged = (msg: string) =>
  lines
    .map((l) => JSON.parse(l) as { msg?: string; error?: string; err?: { message?: string } })
    .filter((l) => l.msg === msg)
    .map((l) => l.error ?? l.err?.message);

describe('VM-2018 controller follow-ups when the controller cannot take the message now', () => {
  it('a run follow-up firing while the controller session is queued is held for it, not dropped', async () => {
    mdb = memoryDb();
    const tokens = new TokenService({ repos: mdb.repos });
    const owner = tokens.create({ scope: 'owner' }).secret;
    const project: Project = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
    await start(mdb, tokens);
    // The project controller's session was just started (e.g. by another message) and is not running yet.
    mdb.repos.runs.create({
      project_id: project.id,
      mode: 'controller',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'queued',
    } as never);
    const base = mdb.repos.tasks.create({ project_id: project.id, title: 'Base', created_by: 'owner', status: 'done' });
    mdb.repos.tasks.update(base.id, { done_at: new Date().toISOString() });
    const res = await app!.inject({
      method: 'POST',
      url: `/api/v1/projects/${project.id}/followups`,
      headers: { authorization: `Bearer ${owner}` },
      payload: { title: 'Remove the override', when: `merged:${base.key}`, for: 'controller' },
    });
    expect(res.statusCode, res.body).toBe(201);
    const { followup } = res.json() as FollowupCreated;
    await ticks();
    const held = mdb.repos.controllerPending.list(project.id);
    expect(mdb.repos.followups.get(followup.id)!.status).toBe('fired');
    expect(held).toHaveLength(1);
    expect(held[0]).toMatchObject({ actor: 'system', limited_until: null, redelivery: false });
    expect(held[0]!.text).toContain('Follow-up');
    expect(held[0]!.text).toContain('Remove the override');
    expect(held[0]!.reason).toContain('queued');
    expect(logged('follow-up check failed')).toEqual([]);
  });

  it('a chat follow-up whose fresh controller session is refused (no node) is answered and held for it', async () => {
    mdb = memoryDb();
    const tokens = new TokenService({ repos: mdb.repos });
    tokens.create({ scope: 'owner' });
    const project: Project = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
    const task = mdb.repos.tasks.create({ project_id: project.id, title: 'Release', created_by: 'owner' });
    // The controller session that registered the follow-up ended (e.g. a refresh) ...
    const earlier = mdb.repos.runs.create({
      project_id: project.id,
      mode: 'controller',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'stopped',
    } as never);
    const req = mdb.repos.chatRequests.create({
      project_id: project.id,
      run_id: earlier.id,
      kind: 'follow_up',
      spec: {
        when: { on: 'task_done', task: task.key, task_id: task.id },
        instruction: 'Check the release notes and tell the owner.',
      },
      created_by: `run:${earlier.id}`,
      expires_at: '2099-01-01T00:00:00.000Z',
    });
    // ... the next one was queued before a master restart (ended lost at startup, VM-1277); no node has joined, so a
    // fresh session is refused. The task is done now.
    mdb.repos.runs.create({
      project_id: project.id,
      mode: 'controller',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'queued',
    } as never);
    mdb.repos.tasks.update(task.id, { status: 'done', done_at: new Date().toISOString() } as never);

    await start(mdb, tokens); // the first follow-up sweep runs on ready
    await vi.waitFor(() => expect(mdb!.repos.chatRequests.get(req.id)!.state).not.toBe('pending'));
    await ticks();

    const after = mdb.repos.chatRequests.get(req.id)!;
    expect(after.state).toBe('answered');
    expect(after.delivered_to).not.toBeNull();
    const held = mdb.repos.controllerPending.list(project.id);
    expect(held.map((m) => m.text).some((t) => t.includes('Check the release notes'))).toBe(true);
    expect(held[0]!.reason).toContain('no nodes have joined');
    expect(logged('follow-up not fired')).toEqual([]);
  });
});
