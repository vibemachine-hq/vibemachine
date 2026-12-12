// Guided first run (VM-1657): a template's sample task on project create, and the time from setup to the install's
// first succeeded run, recorded once and shown to the owner only.
import type { AuthMe, Project, Run, Task } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider } from '../src/git/index.js';
import type { RunService } from '../src/runs/index.js';
import { memoryDb } from './db.js';

let mdb: MasterDatabase;
let app: FastifyInstance;
let owner: string;
let ctl: string;
let clock: number;

beforeAll(async () => {
  clock = Date.parse('2026-12-12T10:00:00.000Z');
  mdb = memoryDb(clock);
  const tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  ctl = tokens.create({ scope: 'controller:global' }).secret;
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens,
    git: new FakeGitProvider(),
    now: () => clock,
  });
});
afterAll(async () => {
  await app.close();
  mdb.close();
});

async function call<T>(method: 'GET' | 'POST', url: string, payload?: object, bearer = owner) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${bearer}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as T };
}

describe('sample tasks (VM-1657)', () => {
  it('every built-in template has one; a project asks for it with sample_task', async () => {
    const templates = (
      await call<{ items: { name: string; sample_task?: { title: string } | null }[] }>('GET', '/templates')
    ).body.items;
    const builtins = templates.filter((t) =>
      ['generic', 'node-ts', 'python-uv', 'rust', 'android', 'docs-only'].includes(t.name),
    );
    expect(builtins).toHaveLength(6);
    for (const t of builtins) expect(t.sample_task?.title, t.name).toBeTruthy();

    const made = await call<Project>('POST', '/projects', {
      name: 'First app',
      template: 'node-ts',
      sample_task: true,
    });
    expect(made.status).toBe(201);
    const tasks = mdb.repos.tasks.list(made.body.id) as Task[];
    expect(tasks.map((t) => [t.title, t.status, t.labels])).toEqual([
      ['Run the tests and fix one failure', 'ready', ['sample']],
    ]);
    // Without the flag, no task.
    const plain = await call<Project>('POST', '/projects', { name: 'Plain app' });
    expect(mdb.repos.tasks.list(plain.body.id)).toHaveLength(0);
    const generic = await call<Project>('POST', '/projects', { name: 'Notes', sample_task: true });
    expect((mdb.repos.tasks.list(generic.body.id) as Task[]).map((t) => t.title)).toEqual(['Add a README section']);
  });
});

describe('first succeeded run (VM-1657)', () => {
  it('is recorded once, for work runs only, and shown to the owner in /auth/me', async () => {
    mdb.repos.owner.initialize('hash');
    const project = mdb.repos.projects.create({ slug: 'timing', name: 'Timing' });
    const runs = (app as unknown as { runs: RunService }).runs;
    const make = (mode: Run['mode']) =>
      mdb.repos.runs.create({
        project_id: project.id,
        mode,
        provider: 'claude',
        model: 'm',
        effort: 'low',
        status: 'running',
      } as never) as Run;
    const me = async (bearer = owner) => (await call<AuthMe>('GET', '/auth/me', undefined, bearer)).body;
    const before = (await me()).first_run;
    expect(before).toMatchObject({ run_id: null, run_at: null, seconds: null });
    // The owner row's clock is the database's; the runs end on the app's clock, counted from setup.
    clock = Date.parse(before!.setup_at);
    clock += 5 * 60_000;
    runs.end(make('controller'), 'succeeded', 'done', 'system');
    runs.end(make('dev'), 'failed', 'broke', 'system');
    expect((await me()).first_run?.run_id).toBeNull();
    clock += 37 * 60_000;
    const first = make('dev');
    runs.end(first, 'succeeded', 'done', 'system');
    clock += 60_000;
    runs.end(make('test'), 'succeeded', 'done', 'system');
    expect((await me()).first_run).toMatchObject({ run_id: first.id, seconds: 42 * 60 });
    // Nobody else sees it.
    expect((await me(ctl)).first_run).toBeUndefined();
  });
});
