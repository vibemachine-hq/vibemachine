// VM-1993 bug hunt (rights): a dev run sends an in-progress task that another active run holds to an owner check
// (POST /tasks/:id/wait-owner): TaskService.waitOwner never calls checkClaim, parks the holder's task in `waiting`
// and claims it for the caller, so two runs hold it. Expected: SPEC §12.1 `inbox.create` "an owner check only via
// `tasks.wait_owner` on its own task"; SPEC §17.35 / DECISIONS VM-1772 "a task one active run holds is refused to the
// others with 409 taken_by_run".
import type { Project, Task } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from '../../../../packages/master/node_modules/pino/pino.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { FakeGitProvider } from '../../../../packages/master/src/git/index.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let mdb: MasterDatabase;
let app: FastifyInstance;
let tokens: TokenService;
let project: Project;

beforeEach(async () => {
  mdb = memoryDb(Date.now());
  tokens = new TokenService({ repos: mdb.repos });
  project = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
  // The owner keeps the check (no controller hand-off in this test).
  mdb.repos.projects.update(project.id, { config_overrides: { inbox: { owner_checks: 'owner' } } } as never);
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens,
    git: new FakeGitProvider(),
  });
});
afterEach(async () => {
  await app.close();
  mdb.close();
});

const devRun = () =>
  mdb.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
  } as never);

/** A task in progress that dev run `holder` holds (as after its `vibem task start`). */
function heldTask(holderId: string): Task {
  const t = mdb.repos.tasks.create({ project_id: project.id, title: 'Checkout page', created_by: 'owner' });
  mdb.repos.tasks.update(t.id, { status: 'in_progress' });
  mdb.repos.runs.update(holderId, { task_ids: [t.id] });
  return mdb.repos.tasks.get(t.id)!;
}

const body = {
  steps: 'Open the checkout page on a phone and pay with a test card.',
  verified_in: 'fixtures',
  evidence: 'unit tests of the checkout form',
  left_for_owner: 'a real phone',
};

describe('a dev run and a task another active run holds', () => {
  it('cannot send it to an owner check with POST /tasks/:id/wait-owner', async () => {
    const holder = devRun();
    const other = devRun();
    const otherToken = tokens.create({ scope: `run:${other.id}` }).secret;
    const t = heldTask(holder.id);

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/tasks/${t.key}/wait-owner`,
      headers: { authorization: `Bearer ${otherToken}` },
      payload: body,
    });

    // Like start/review/handoff of a held task: 409 taken_by_run naming the holder; the holder's task stays put.
    expect({ status: res.statusCode, task: mdb.repos.tasks.get(t.id)?.status }).toEqual({
      status: 409,
      task: 'in_progress',
    });
    expect(mdb.repos.inbox.list({ project_id: project.id, type: 'owner_task' })).toHaveLength(0);
  });

  it('does not become a second holder of it through wait-owner', async () => {
    const holder = devRun();
    const other = devRun();
    const otherToken = tokens.create({ scope: `run:${other.id}` }).secret;
    const t = heldTask(holder.id);

    await app.inject({
      method: 'POST',
      url: `/api/v1/tasks/${t.key}/wait-owner`,
      headers: { authorization: `Bearer ${otherToken}` },
      payload: body,
    });

    const holders = [holder.id, other.id].filter((id) => mdb.repos.runs.get(id)?.task_ids.includes(t.id));
    expect(holders).toEqual([holder.id]);
  });
});
