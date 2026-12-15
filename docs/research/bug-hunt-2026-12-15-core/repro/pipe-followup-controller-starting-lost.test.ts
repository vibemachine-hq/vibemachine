/**
 * VM-1993: a `--for controller` follow-up that fires while the project controller's session is still starting
 * (queued/starting) is lost: controllerSend throws 409 controller_starting, FollowupService.fire only logs it, and the
 * follow-up is already `fired`, so the controller is never told (no held message, no retry).
 * Expected: SPEC §4.3 Follow-ups "the project controller gets a message (held for its usage limit like any) to do it";
 * API.md followups: "controller → a message to the project controller".
 */
import type { FollowupCreated, Project } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from '../../../../packages/master/node_modules/pino/pino.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let mdb: MasterDatabase;
let app: FastifyInstance;
let owner: string;
let project: Project;
const errors: unknown[] = [];

beforeEach(async () => {
  mdb = memoryDb();
  const tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  project = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
  const logger = pino({ level: 'warn' }, { write: (line: string) => void errors.push(line) });
  app = await buildApp({ env: loadEnv({ VIBEM_ROLE: 'master' }), logger, db: mdb, tokens });
  await app.ready();
});
afterEach(async () => {
  await app.close();
  mdb.close();
});

const ticks = async () => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
};

describe('VM-1993 controller follow-ups while the controller session starts', () => {
  it('the controller message of a fired follow-up is delivered or kept, not dropped', async () => {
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
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/projects/${project.id}/followups`,
      headers: { authorization: `Bearer ${owner}` },
      payload: { title: 'Remove the override', when: `merged:${base.key}`, for: 'controller' },
    });
    expect(res.statusCode, res.body).toBe(201);
    const { followup } = res.json() as FollowupCreated;
    await ticks();
    const status = mdb.repos.followups.get(followup.id)!.status;
    const held = mdb.repos.controllerPending.list(project.id).map((m) => m.text);
    const kept = status === 'waiting' || held.some((t) => t.includes('Follow-up'));
    // Why it was dropped: the warning FollowupService's onError logged.
    const logged = errors
      .map((l) => JSON.parse(String(l)) as { msg?: string; err?: { message?: string } })
      .filter((l) => l.msg === 'follow-up check failed')
      .map((l) => l.err?.message);
    expect({ status, kept, logged }).toEqual({ status: expect.any(String), kept: true, logged: [] });
  });
});
