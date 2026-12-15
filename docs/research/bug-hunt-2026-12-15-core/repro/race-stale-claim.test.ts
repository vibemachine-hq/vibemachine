// VM-1993 (race-): a run that once acted on a task keeps it in `run.task_ids`, and that membership alone counts as a
// claim: `tasks/next` hands the task back as the run's own, `start` answers it idempotently, and `checkClaim` lets the
// run review, hand off and release it although another live run has taken it since. Expected (SPEC §17.35 "Parallel
// test sessions", VM-1772 acceptance 4, VM-1940): a run's start, review, handoff or release of a task another active
// work run holds is refused 409 `taken_by_run` naming the holder, and `vibem next` never hands out such a task.
import type { Project, Run, Task, TaskNext } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from '../../../../packages/master/node_modules/pino/pino.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { FakeGitProvider } from '../../../../packages/master/src/git/index.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let mdb: MasterDatabase;
let app: FastifyInstance;
let tokens: TokenService;
let owner: string;
let project: Project;
let n = 0;

beforeAll(async () => {
  mdb = memoryDb();
  tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens,
    git: new FakeGitProvider(),
  });
});
afterAll(async () => {
  await app.close();
  mdb.close();
});
beforeEach(async () => {
  n += 1;
  const made = (await call<Project>('POST', '/projects', { name: `Race ${n}`, slug: `race-${n}` })).body;
  // Work cycle v2 parallel mode: dev runs beside each other and beside test sessions.
  project = mdb.repos.projects.update(made.id, {
    config_overrides: { workflow: { mode: 'parallel' }, cycle: { max_hours: 10_000 } },
  } as never)!;
});

type Err = { error: { code: string; message: string; details?: { run_id?: string; reason?: string } } };

async function call<T>(method: 'GET' | 'POST', url: string, payload?: object, bearer = owner) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${bearer}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as T };
}
const create = async (title: string) =>
  (await call<Task>('POST', `/projects/${project.slug}/tasks`, { title, acceptance: ['works'] })).body;
const act = (t: Task, action: string, bearer: string, body: object = {}) =>
  call<Task & Err>('POST', `/tasks/${t.key}/${action}`, body, bearer);
const next = (bearer: string) => call<TaskNext>('GET', `/projects/${project.slug}/tasks/next`, undefined, bearer);
const take = (bearer: string) =>
  call<TaskNext & { started: boolean }>('POST', `/projects/${project.slug}/tasks/next`, {}, bearer);
const fresh = (t: Task) => mdb.repos.tasks.get(t.id)!;

function startRun(mode: Run['mode'], extra: Partial<Run> = {}): { id: string; token: string } {
  const run = mdb.repos.runs.create({
    project_id: project.id,
    mode,
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
  } as never);
  mdb.repos.runs.update(run.id, { started_at: new Date().toISOString(), ...extra } as never);
  return { id: run.id, token: tokens.create({ scope: `run:${run.id}` }).secret };
}

/**
 * Dev run D builds T and reviews it; a test run rejects it (back to ready, D keeps running on other work); dev run E
 * takes T with `vibem next --start`. D still lists T in its task_ids.
 */
async function steeredOff() {
  const t = await create('Rejected work');
  const d = startRun('dev');
  expect((await act(t, 'start', d.token)).status).toBe(200);
  expect((await act(t, 'review', d.token)).status).toBe(200);
  const x = startRun('test');
  expect((await act(t, 'reject', x.token, { note: 'acceptance 1 fails: the button does nothing' })).status).toBe(200);
  expect(fresh(t).status).toBe('ready');
  const e = startRun('dev');
  const taken = await take(e.token);
  expect(taken.body).toMatchObject({ started: true, task: { key: t.key, status: 'in_progress' } });
  expect(mdb.repos.runs.get(d.id)!.task_ids).toContain(t.id); // the stale entry
  return { t, d, e };
}

describe('a run steered off a task keeps acting on it after another run took it (VM-1993 race-stale-claim)', () => {
  it("the steered-off run's `vibem next` does not hand back the task another run holds", async () => {
    const { t, d } = await steeredOff();
    const answer = await next(d.token);
    expect(answer.body.task?.key ?? null).not.toBe(t.key);
  });

  it("the steered-off run's start is refused 409 taken_by_run naming the holder", async () => {
    const { t, d, e } = await steeredOff();
    const res = await act(fresh(t), 'start', d.token);
    expect({ status: res.status, holder: res.body.error?.details?.run_id }).toEqual({ status: 409, holder: e.id });
  });

  it("the steered-off run's review is refused and the task stays with its holder", async () => {
    const { t, d, e } = await steeredOff();
    const res = await act(fresh(t), 'review', d.token);
    expect({ status: res.status, holder: res.body.error?.details?.run_id }).toEqual({ status: 409, holder: e.id });
    expect(fresh(t).status).toBe('in_progress');
  });

  it("the steered-off run's handoff write is refused", async () => {
    const { t, d, e } = await steeredOff();
    const res = await call<Task & Err>('POST', `/tasks/${t.key}/handoff`, { text: 'stale notes of D' }, d.token);
    expect({ status: res.status, holder: res.body.error?.details?.run_id }).toEqual({ status: 409, holder: e.id });
    expect(fresh(t).handoff ?? '').not.toContain('stale notes of D');
  });

  it("the steered-off run's release does not send the task another run holds back to ready", async () => {
    const { t, d, e } = await steeredOff();
    const res = await act(fresh(t), 'release', d.token, { note: 'the test run rejected it, leaving it' });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(fresh(t).status).toBe('in_progress');
    // …and a third run could not take it a second time.
    const f = startRun('dev');
    expect((await take(f.token)).body.task?.key ?? null).not.toBe(t.key);
    expect(mdb.repos.runs.get(e.id)!.task_ids).toContain(t.id);
  });
});

describe('the test run that rejected a task can release it while a dev run reworks it (VM-1993 race-stale-claim)', () => {
  it("the test run's release of the rework another run holds is refused", async () => {
    const t = await create('Rejected, being reworked');
    const d = startRun('dev');
    expect((await act(t, 'start', d.token)).status).toBe(200);
    expect((await act(t, 'review', d.token)).status).toBe(200);
    const x = startRun('test');
    expect((await act(fresh(t), 'reject', x.token, { note: 'acceptance 2 fails' })).status).toBe(200);
    const e = startRun('dev');
    expect((await take(e.token)).body).toMatchObject({ started: true, task: { key: t.key } });
    // X (still verifying other tasks) releases the task E is reworking: `task_ids` exempts it from the claim check.
    const res = await act(fresh(t), 'release', x.token, { note: 'cleaning up my list' });
    expect({ status: res.status, task: fresh(t).status }).toEqual({ status: 403, task: 'in_progress' });
  });
});

describe('a run started for a task loses it between its dispatch and its own start (VM-1993 race-stale-claim)', () => {
  it('a run started for T (running, not yet begun) and a run that takes T meanwhile never both hold it', async () => {
    const t = await create('Task a run was started for');
    // The run started for T (`POST /projects/:id/runs {task}` by the owner or a controller, the scheduler's dedicated
    // run, an OOM retry): dispatched, its session is booting and has not called `vibem task start` yet.
    const r = startRun('dev', { task_ids: [t.id] } as Partial<Run>);
    // Another dev run asks for work in that window.
    const e = startRun('dev');
    const taken = await take(e.token);
    // R's agent then starts its task: `vibem next` answers it as R's own, `vibem task start` accepts it.
    const own = await next(r.token);
    const started = await act(fresh(t), 'start', r.token);
    const eHolds = taken.body.started === true && taken.body.task?.key === t.key;
    const rHolds = own.body.task?.key === t.key && started.status === 200;
    expect({ eHolds, rHolds, status: fresh(t).status }).not.toEqual({ eHolds: true, rHolds: true, status: 'in_progress' });
  });
});
