// Browser-check gate (task VM-161): a test run verifies a UI task only with a screenshot of the run linked to it, or
// with `no_browser` and a reason (recorded in the task history); non-UI tasks and the owner
// are unaffected. The test run's summary gets a "UI checks" line.
import type { Project, Task } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider } from '../src/git/index.js';
import { RunSummaries } from '../src/runs/summary.js';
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
  project = mdb.repos.projects.create({ slug: 'ui', name: 'UI' });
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

function run(mode: 'dev' | 'test') {
  const r = mdb.repos.runs.create({
    project_id: project.id,
    mode,
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
  });
  return { id: r.id, token: tokens.create({ scope: `run:${r.id}` }).secret };
}
async function call<T>(url: string, payload: object, bearer = owner) {
  const res = await app.inject({
    method: 'POST',
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${bearer}` },
    payload,
  });
  return { status: res.statusCode, body: res.json() as T };
}
async function inReview(title: string, labels: string[] = []): Promise<Task> {
  const t = (await call<Task>('/projects/ui/tasks', { title, labels })).body;
  return mdb.repos.tasks.update(t.id, { status: 'review' })!;
}
function screenshot(runId: string, taskIds: string[], kind: 'screenshot' | 'log' = 'screenshot') {
  mdb.repos.artifacts.create({
    project_id: project.id,
    run_id: runId,
    task_ids: taskIds,
    kind,
    name: 'page.png',
    mime: 'image/png',
    size: 1,
    sha256: 'x',
    store_ref: 'x',
    created_by: `run:${runId}`,
    expires_at: '2099-01-01T00:00:00.000Z',
  });
}
type Err = { error: { code: string; message: string; details: unknown } };

describe('browser-check gate on verify (task VM-161)', () => {
  it('refuses a UI task (label) without a screenshot of the run; accepts it with one', async () => {
    const t = await inReview('Board chips', ['ui']);
    const test = run('test');
    const refused = await call<Err>(`/tasks/${t.id}/verify`, {}, test.token);
    expect(refused.status).toBe(409);
    expect(refused.body.error).toMatchObject({
      code: 'browser_check_missing',
      details: { task: t.key, ui: 'label ui' },
    });
    expect(refused.body.error.message).toContain('--no-browser');
    // A screenshot of another run, or another kind of artifact, does not count.
    screenshot(run('test').id, [t.id]);
    screenshot(test.id, [t.id], 'log');
    expect((await call(`/tasks/${t.id}/verify`, {}, test.token)).status).toBe(409);
    screenshot(test.id, [t.id]);
    const ok = await call<Task>(`/tasks/${t.id}/verify`, {}, test.token);
    expect(ok.status).toBe(200);
    expect(['verified', 'done']).toContain(ok.body.status);
  });

  it('a UI-scoped dev commit naming the key makes a UI task; non-UI tasks verify as before', async () => {
    const ui = await inReview('Filters');
    const api = await inReview('API paging');
    const dev = run('dev');
    mdb.repos.runs.update(dev.id, {
      commits: [
        { repo: 'ws', sha: 'aaaaaaaa11', message: `feat(web): filters (${ui.key})` },
        { repo: 'ws', sha: 'bbbbbbbb22', message: `feat(master): paging (${api.key})` },
      ],
    });
    const test = run('test');
    const refused = await call<Err>(`/tasks/${ui.id}/verify`, {}, test.token);
    expect(refused.status).toBe(409);
    expect(refused.body.error.details).toMatchObject({ ui: 'commit aaaaaaaa (web)' });
    expect((await call(`/tasks/${api.id}/verify`, {}, test.token)).status).toBe(200);
  });

  it('no_browser needs a reason and records it in the task history', async () => {
    const t = await inReview('Dialog', ['web']);
    const test = run('test');
    const bare = await call<Err>(`/tasks/${t.id}/verify`, { no_browser: true }, test.token);
    expect(bare.status).toBe(400);
    const ok = await call<Task>(
      `/tasks/${t.id}/verify`,
      { no_browser: true, note: 'no Chromium in this container' },
      test.token,
    );
    expect(ok.status).toBe(200);
    const ev = mdb.repos.events
      .list({ project_id: project.id, type: 'task.updated', limit: 50 })
      .find((e) => (e.data as { action?: string }).action === 'verify');
    expect((ev?.data as { note?: string }).note).toBe('no browser check: no Chromium in this container');
    expect(ev?.summary).toContain('(verify) — no browser check: no Chromium in this container');
  });

  it('the owner is not gated; a retired browser_checks never no longer switches the gate off (VM-1602)', async () => {
    const t = await inReview('Owner verifies', ['ui']);
    expect((await call(`/tasks/${t.id}/verify`, {})).status).toBe(200);
    mdb.repos.projects.update(project.id, {
      config_overrides: { prompt_builder: { test: { browser_checks: 'never' } } },
    } as never);
    const u = await inReview('Once a no-UI project', ['ui']);
    expect((await call(`/tasks/${u.id}/verify`, {}, run('test').token)).status).toBe(409);
  });

  it('the test run summary gets a UI checks line', async () => {
    const [a, b, c] = [await inReview('A', ['ui']), await inReview('B', ['ui']), await inReview('C')];
    const test = run('test');
    screenshot(test.id, [a.id]);
    expect((await call(`/tasks/${a.id}/verify`, {}, test.token)).status).toBe(200);
    expect(
      (await call(`/tasks/${b.id}/verify`, { no_browser: true, note: 'node has no browser' }, test.token)).status,
    ).toBe(200);
    expect((await call(`/tasks/${c.id}/verify`, {}, test.token)).status).toBe(200);
    const summaries = new RunSummaries({
      repos: mdb.repos,
      memory: { create: () => ({}) as never },
      tasks: { handoff: () => ({}) as never },
    });
    expect(summaries.uiChecksLine(mdb.repos.runs.get(test.id)!)).toBe(
      `**UI checks:** in a browser ${a.key} · skipped ${b.key} (node has no browser) · not UI ${c.key}.`,
    );
    expect(summaries.uiChecksLine(mdb.repos.runs.get(run('dev').id)!)).toBeNull();
  });
});
