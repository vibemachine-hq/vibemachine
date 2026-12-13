// A research run raises its own tasks_created guard once (VM-445): 10 → n (≤ 50), then exactly n tasks.
import type { Project, Run } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { memoryDb } from './db.js';

let mdb: MasterDatabase;
let app: FastifyInstance;
let tokens: TokenService;
let owner: string;
let project: Project;

beforeEach(async () => {
  mdb = memoryDb();
  tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  project = mdb.repos.projects.create({ slug: 'audit', name: 'Audit' });
  app = await buildApp({ env: loadEnv({ VIBEM_ROLE: 'master' }), logger: pino({ level: 'silent' }), db: mdb, tokens });
});
afterEach(async () => {
  await app.close();
  mdb.close();
});

function run(mode: 'research' | 'dev', taskIds: string[] = []) {
  const r = mdb.repos.runs.create({
    project_id: project.id,
    mode,
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
    task_ids: taskIds,
  } as never);
  return { id: r.id, token: tokens.create({ scope: `run:${r.id}` }).secret };
}
async function call(method: 'GET' | 'POST', url: string, payload: object | undefined, bearer: string) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${bearer}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as Record<string, unknown> & { error?: { message: string } } };
}
const raise = (id: string, to: number, bearer: string, reason = '36 findings in the audit') =>
  call('POST', `/runs/${id}/guards/raise`, { key: 'tasks_created', to, reason }, bearer);
const addTask = (bearer: string, i: number) =>
  call('POST', '/projects/audit/tasks', { title: `Finding ${i}`, type: 'research' }, bearer);

describe('a research run raises its own task limit once (VM-445)', () => {
  it('raises 10 → 12, then creates exactly 12 tasks; task 13 is refused, the run goes on', async () => {
    const r = run('research');
    const res = await raise(r.id, 12, r.token);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({ run_id: r.id, key: 'tasks_created', from: 10, to: 12 });
    const stamped = mdb.repos.runs.get(r.id) as Run;
    expect(stamped.stamps.guard_raise).toMatchObject({ key: 'tasks_created', from: 10, to: 12 });
    for (let i = 1; i <= 12; i++) expect((await addTask(r.token, i)).status, `task ${i}`).toBe(201);
    const over = await addTask(r.token, 13);
    expect(over.status).toBe(429);
    // Raised once already: the hint no longer offers a raise (VM-1309).
    expect(JSON.stringify(over.body)).not.toContain('raise_run_guard');
    expect(mdb.repos.runs.get(r.id)).toMatchObject({ status: 'running' });
    // Visible: an event and a low-urgency info item.
    const ev = mdb.repos.events.list({ type: 'run.guard_raised' });
    expect(ev.map((e) => e.summary)).toEqual(['research run raised its task limit 10 → 12: 36 findings in the audit']);
    const item = mdb.repos.inbox
      .list({ project_id: project.id, type: 'proposal' })
      .find((i) => i.run_id === r.id && i.urgency === 'low');
    expect(item?.title).toBe('Research run raised its task limit to 12');
    expect(item?.blocking).toBe(false);
  });

  it('a research run over its task limit without a raise is told it may raise once (VM-1309)', async () => {
    const r = run('research');
    for (let i = 1; i <= 10; i++) expect((await addTask(r.token, i)).status, `task ${i}`).toBe(201);
    const over = await addTask(r.token, 11);
    expect(over.status).toBe(429);
    const hint = (over.body.error as { details?: { hint?: string } }).details?.hint;
    expect(hint).toContain('raise_run_guard');
    expect(hint).toContain('at most 50');
    expect(mdb.repos.runs.get(r.id)?.status).not.toBe('stopped');
    // The raise still works after the refusal, and the run files on.
    expect((await raise(r.id, 11, r.token)).status).toBe(200);
    expect((await addTask(r.token, 11)).status).toBe(201);
  });

  it('refuses a second raise, n > 50, n ≤ the current limit and other modes (409); other tokens (403)', async () => {
    const r = run('research');
    expect((await raise(r.id, 10, r.token)).status).toBe(409);
    const big = await raise(r.id, 51, r.token);
    expect(big.status).toBe(409);
    expect(big.body.error?.message).toContain('at most 50');
    expect((await raise(r.id, 50, r.token)).status).toBe(200);
    const again = await raise(r.id, 50, r.token);
    expect(again.status).toBe(409);
    expect(again.body.error?.message).toContain('once per run');
    const dev = run('dev');
    const devRes = await raise(dev.id, 60, dev.token);
    expect(devRes.status).toBe(409);
    expect(devRes.body.error?.message).toContain('dev runs cannot raise');
    const other = run('research');
    expect((await raise(other.id, 20, r.token)).status).toBe(403);
    expect((await raise(other.id, 20, owner)).status).toBe(403);
    const ctl = tokens.create({ scope: `controller:${project.id}` }).secret;
    expect((await raise(other.id, 20, ctl)).status).toBe(403);
  });

  it('self_raise_max null turns it off for research too', async () => {
    mdb.repos.config.put({ guards: { run: { research: { self_raise_max: null } } } } as never);
    const r = run('research');
    expect((await raise(r.id, 20, r.token)).status).toBe(409);
  });
});

describe('a dev run of research work counts against task_types.research.guards (VM-1839, VM-1840)', () => {
  it('raises its task limit like a research run and files other types to the backlog', async () => {
    const question = mdb.repos.tasks.create({ project_id: project.id, title: 'Audit', type: 'research' } as never);
    const r = run('dev', [question.id]);
    const res = await raise(r.id, 12, r.token);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ from: 10, to: 12 });
    expect((await raise(r.id, 13, r.token)).body.error?.message).toContain('once per run');
    // Research follow-ups as asked; implementation tasks wait in the backlog (VM-880).
    expect((await addTask(r.token, 1)).body).toMatchObject({ status: 'ready', type: 'research' });
    const impl = await call('POST', '/projects/audit/tasks', { title: 'Fix it', type: 'bug' }, r.token);
    expect(impl.body).toMatchObject({ status: 'backlog', type: 'bug' });
    // A dev run of dev work: no raise, files as asked.
    const feature = mdb.repos.tasks.create({ project_id: project.id, title: 'Build' } as never);
    const dev = run('dev', [feature.id]);
    expect((await raise(dev.id, 12, dev.token)).body.error?.message).toContain('dev runs cannot raise');
    const bug = await call('POST', '/projects/audit/tasks', { title: 'Another bug', type: 'bug' }, dev.token);
    expect(bug.body).toMatchObject({ status: 'ready' });
  });
});
