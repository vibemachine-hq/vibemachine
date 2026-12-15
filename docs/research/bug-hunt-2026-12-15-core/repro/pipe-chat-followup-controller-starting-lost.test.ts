/**
 * VM-1993: a controller chat follow-up whose delivery fails is lost: ChatRequests.checkFollowUp answers it first, the
 * app's deliver (controllerSay) throws (here the session was lost at the restart and a fresh one cannot start: no node;
 * with a queued/starting session it is 409 controller_starting), the error is only logged ('follow-up not fired') and
 * nothing redelivers an answered, undelivered follow-up. Expected: VM-1002 "the master answers the request when the
 * condition holds and delivers the instruction to the session" (a controller's follow-ups fire into the current one).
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
const lines: string[] = [];

afterEach(async () => {
  await app?.close();
  mdb.close();
});

const ticks = async () => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
};

describe('VM-1993 chat follow-ups when the controller cannot take the message now', () => {
  it('a fired follow-up whose delivery fails is kept for the controller, not answered and dropped', async () => {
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
    // ... the next one was just started by another message and is not running yet; the task is done now.
    const next = mdb.repos.runs.create({
      project_id: project.id,
      mode: 'controller',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'queued',
    } as never);
    mdb.repos.tasks.update(task.id, { status: 'done', done_at: new Date().toISOString() } as never);

    const logger = pino({ level: 'warn' }, { write: (line: string) => void lines.push(line) });
    app = await buildApp({ env: loadEnv({ VIBEM_ROLE: 'master' }), logger, db: mdb, tokens });
    await app.ready(); // the first follow-up sweep runs on ready
    await vi.waitFor(() => expect(mdb.repos.chatRequests.get(req.id)!.state).not.toBe('pending'));
    await ticks();

    const after = mdb.repos.chatRequests.get(req.id)!;
    const held = mdb.repos.controllerPending.list(project.id).map((m) => m.text);
    const reached = after.delivered_to !== null || held.some((t) => t.includes('Check the release notes'));
    const logged = lines
      .map((l) => JSON.parse(l) as { msg?: string; error?: string })
      .filter((l) => l.msg === 'follow-up not fired')
      .map((l) => l.error);
    const nextStatus = mdb.repos.runs.get(next.id)!.status;
    expect({ state: after.state, reached, logged, nextStatus }).toEqual({
      state: 'answered',
      reached: true,
      logged: [],
      nextStatus: expect.any(String),
    });
  });
});
