// VM-1993 bug hunt (rights): a dev run blocks an in-progress task that another active run holds — directly
// (POST /tasks/:id/block: checkClaim skips `block`) or by filing a blocking inbox item linked to it (the block runs as
// a controller) — and the direct block also claims the task for the blocking run, so two runs hold it.
// Expected: SPEC §17.35 / DECISIONS VM-1772 "a task one active run holds is refused to the others with 409
// taken_by_run"; SPEC §12.1 `tasks.review` = "review / block own", rejected rights: "setting status on others' tasks".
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
let _owner: string;
let project: Project;

beforeEach(async () => {
  mdb = memoryDb(Date.now());
  tokens = new TokenService({ repos: mdb.repos });
  _owner = tokens.create({ scope: 'owner' }).secret;
  project = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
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

async function call<T = Record<string, unknown>>(method: string, url: string, payload: object | undefined, bearer: string) {
  const res = await app.inject({
    method: method as never,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${bearer}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as T };
}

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

describe('a dev run and a task another active run holds', () => {
  it('cannot block it with POST /tasks/:id/block (and does not claim it)', async () => {
    const holder = devRun();
    const other = devRun();
    const otherToken = tokens.create({ scope: `run:${other.id}` }).secret;
    const t = heldTask(holder.id);

    const r = await call<Task>('POST', `/tasks/${t.key}/block`, { note: 'blocked by a sibling run' }, otherToken);

    // Like start/review/handoff of a held task: 409 taken_by_run naming the holder.
    expect({ status: r.status, task: mdb.repos.tasks.get(t.id)?.status }).toEqual({
      status: 409,
      task: 'in_progress',
    });
    // Two runs must never hold one task (VM-1772 exclusive claims).
    expect(mdb.repos.runs.get(other.id)?.task_ids).not.toContain(t.id);
  });

  it('does not become a second holder of it by blocking it', async () => {
    const holder = devRun();
    const other = devRun();
    const otherToken = tokens.create({ scope: `run:${other.id}` }).secret;
    const t = heldTask(holder.id);

    await call('POST', `/tasks/${t.key}/block`, { note: 'blocked by a sibling run' }, otherToken);

    const holders = [holder.id, other.id].filter((id) => mdb.repos.runs.get(id)?.task_ids.includes(t.id));
    expect(holders).toEqual([holder.id]);
  });

  it('cannot block it by filing a blocking inbox item linked to it', async () => {
    const holder = devRun();
    const other = devRun();
    const otherToken = tokens.create({ scope: `run:${other.id}` }).secret;
    const t = heldTask(holder.id);

    await call('POST', '/inbox', { type: 'blocked', title: 'Checkout needs a decision', task_ids: [t.key] }, otherToken);

    expect(mdb.repos.tasks.get(t.id)?.status).toBe('in_progress');
  });
});
