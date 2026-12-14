// VM-1940: a run files a task and starts it for itself in one step (`POST /projects/:id/tasks` with `start`), so no
// other run is handed it in between; the filer of a task another run holds gets 409 taken_by_run over the API too.
import type { Project, Run, Task } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import { TokenService } from '../auth/tokens.js';
import type { MasterDatabase } from '../db/index.js';
import { loadEnv } from '../env.js';
import { memoryDb } from '../../test/db.js';

let mdb: MasterDatabase;
let project: Project;
let app: FastifyInstance;
let tokens: TokenService;

beforeEach(async () => {
  mdb = memoryDb();
  project = mdb.repos.projects.create({ slug: 'p', name: 'P' });
  tokens = new TokenService({ repos: mdb.repos });
  app = await buildApp({ env: loadEnv({ VIBEM_ROLE: 'master' }), logger: pino({ level: 'silent' }), db: mdb, tokens });
});
afterEach(async () => {
  await app.close();
  mdb.close();
});

function devRun(): { run: Run; token: string } {
  const r = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    task_ids: [],
  } as never);
  const run = mdb.repos.runs.update(r.id, { status: 'running' } as never) as Run;
  return { run, token: tokens.create({ scope: `run:${run.id}` }).secret };
}

const call = async (token: string, method: 'POST', url: string, payload: Record<string, unknown> = {}) => {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${token}` },
    payload,
  });
  return { status: res.statusCode, body: res.json() as Task & { error?: { code: string; details?: unknown } } };
};

describe('file and claim in one step (VM-1940)', () => {
  it('a run creates a task in progress that it holds; next gives it to no other run', async () => {
    const filer = devRun();
    const other = devRun();
    const res = await call(filer.token, 'POST', `/projects/${project.id}/tasks`, {
      title: 'Follow-up fix',
      start: true,
    });
    expect(res.status).toBe(201);
    expect(res.body.status).toBe('in_progress');
    expect(mdb.repos.runs.get(filer.run.id)!.task_ids).toContain(res.body.id);
    const next = await call(other.token, 'POST', `/projects/${project.id}/tasks/next`);
    expect(next.status).toBe(200);
    expect((next.body as unknown as { task: Task | null }).task).toBeNull();
    // The filer reviews it as its own.
    expect((await call(filer.token, 'POST', `/tasks/${res.body.id}/review`)).body.status).toBe('review');
  });

  it('start is for runs; without it the task is ready; the filer of a task another run took gets 409', async () => {
    const owner = tokens.create({ scope: 'owner' }).secret;
    const refused = await call(owner, 'POST', `/projects/${project.id}/tasks`, { title: 'Owner task', start: true });
    expect(refused.status).toBe(400);
    const filer = devRun();
    const plain = await call(filer.token, 'POST', `/projects/${project.id}/tasks`, { title: 'Left for others' });
    expect(plain.body.status).toBe('ready');
    const taker = devRun();
    expect((await call(taker.token, 'POST', `/tasks/${plain.body.id}/start`)).body.status).toBe('in_progress');
    const review = await call(filer.token, 'POST', `/tasks/${plain.body.id}/review`);
    expect(review.status).toBe(409);
    expect(review.body.error?.code).toBe('taken_by_run');
  });
});
