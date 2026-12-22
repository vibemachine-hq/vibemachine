/**
 * VM-2222: a fired chat follow-up (or the outcome of a progress card) for a SLEEPING controller session is lost when the
 * session cannot wake right now (its node is not connected yet, as always in the first seconds after a master restart,
 * when the start-up sweep fires what became due while the master was down). The card says answered, nothing is held.
 * Expected: SPEC §4.3 / DECISIONS 2026-12-15 (VM-2018): the master's own messages nobody sends again are held in
 * `controller_pending` when the controller cannot take them now ("a fresh session is refused, a 409/503 such as no node").
 * VM-2018 holds them only for an ENDED session (control test below); an open, sleeping one still loses them.
 */
import type { Project } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from '../../../../packages/master/node_modules/pino/pino.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let mdb: MasterDatabase;
let app: FastifyInstance | undefined;
let lines: string[] = [];

afterEach(async () => {
  await app?.close();
  app = undefined;
  mdb.close();
  lines = [];
});

const ticks = async () => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
};

function seed(sessionStatus: 'idle' | 'stopped') {
  mdb = memoryDb();
  const project: Project = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
  const node = mdb.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never);
  mdb.repos.nodes.setState(node.id, { status: 'ready' });
  const task = mdb.repos.tasks.create({ project_id: project.id, title: 'Release', created_by: 'owner' });
  const session = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'controller',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    node_id: node.id,
    status: sessionStatus,
  } as never);
  mdb.repos.runs.update(session.id, { session_ref: 'claude-session-1', started_at: '2026-12-22T00:00:00.000Z' });
  return { project, node, task, session };
}

async function boot(): Promise<void> {
  const tokens = new TokenService({ repos: mdb.repos });
  tokens.create({ scope: 'owner' });
  const logger = pino({ level: 'warn' }, { write: (line: string) => void lines.push(line) });
  app = await buildApp({ env: loadEnv({ VIBEM_ROLE: 'master' }), logger, db: mdb, tokens });
  await app.ready(); // the start-up sweeps run on ready; no node has reconnected yet
}

const logged = (msg: string) =>
  lines
    .map((l) => JSON.parse(l) as { msg?: string; error?: string })
    .filter((l) => l.msg === msg)
    .map((l) => l.error);

async function fireFollowUp(sessionStatus: 'idle' | 'stopped') {
  const { project, task, session } = seed(sessionStatus);
  const req = mdb.repos.chatRequests.create({
    project_id: project.id,
    run_id: session.id,
    kind: 'follow_up',
    spec: {
      when: { on: 'task_done', task: task.key, task_id: task.id },
      instruction: 'Check the release notes and tell the owner.',
    },
    created_by: `run:${session.id}`,
    expires_at: '2099-01-01T00:00:00.000Z',
  });
  // It came true while the master was down.
  mdb.repos.tasks.update(task.id, { status: 'done', done_at: new Date().toISOString() } as never);
  await boot();
  await vi.waitFor(() => expect(mdb.repos.chatRequests.get(req.id)!.state).not.toBe('pending'));
  await ticks();
  const after = mdb.repos.chatRequests.get(req.id)!;
  const held = mdb.repos.controllerPending.list(project.id).map((m) => m.text);
  return {
    state: after.state,
    reachedOrHeld: held.some((t) => t.includes('Check the release notes')),
    logged: logged('follow-up not fired'),
  };
}

describe('VM-2222 master messages for a sleeping controller session that cannot wake now', () => {
  it('control: the follow-up of an ended session is held for the controller (VM-2018)', async () => {
    expect(await fireFollowUp('stopped')).toEqual({ state: 'answered', reachedOrHeld: true, logged: [] });
  });

  it('the follow-up of a sleeping session is held too, not answered and dropped', async () => {
    expect(await fireFollowUp('idle')).toEqual({ state: 'answered', reachedOrHeld: true, logged: [] });
  });

  it('the outcome of a progress card of a sleeping session is held too', async () => {
    const { project, session } = seed('idle');
    const work = mdb.repos.runs.create({
      project_id: project.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'failed',
    } as never);
    mdb.repos.runs.update(work.id, { ended_at: new Date().toISOString(), reason: 'tests red' });
    const req = mdb.repos.chatRequests.create({
      project_id: project.id,
      run_id: session.id,
      kind: 'progress',
      spec: { title: 'Dev run', ref: { type: 'run', id: work.id } },
      created_by: `run:${session.id}`,
      expires_at: '2099-01-01T00:00:00.000Z',
    });
    await boot();
    await vi.waitFor(() => expect(mdb.repos.chatRequests.get(req.id)!.state).not.toBe('pending'));
    await ticks();
    expect({
      state: mdb.repos.chatRequests.get(req.id)!.state,
      held: mdb.repos.controllerPending.list(project.id).length,
      logged: logged('progress card not finished'),
    }).toEqual({ state: 'answered', held: 1, logged: [] });
  });
});
