// Task paths (VM-1643, proposal VM-1592 §4.2): the optional globs a task will change round-trip through the API,
// normalized, validated like lane globs; runs may set them on the tasks they file.
import type { Project, Task } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { buildApp } from '../app.js';
import { TokenService } from '../auth/tokens.js';
import type { MasterDatabase } from '../db/index.js';
import { loadEnv } from '../env.js';
import { TaskService } from './service.js';

let mdb: MasterDatabase;
let app: FastifyInstance;
let tokens: TokenService;
let owner: string;
let project: Project;

beforeAll(async () => {
  mdb = memoryDb();
  tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  project = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
  app = await buildApp({ env: loadEnv({ VIBEM_ROLE: 'master' }), logger: pino({ level: 'silent' }), db: mdb, tokens });
});
afterAll(async () => {
  await app.close();
  mdb.close();
});

type Reply = Task & { error?: { code: string; message: string } };
async function call(method: 'GET' | 'POST' | 'PATCH', url: string, payload?: object, bearer = owner) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${bearer}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as Reply };
}

describe('task paths (VM-1643)', () => {
  it('created normalized, read back, replaced and cleared by a patch', async () => {
    const created = await call('POST', '/projects/shop/tasks', {
      title: 'Board scroller',
      paths: ['./packages/web/src/pages/', 'packages/{web,cli}/src/**', 'packages/web/src/pages'],
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.paths).toEqual(['packages/web/src/pages', 'packages/{web,cli}/src/**']);
    expect((await call('GET', `/tasks/${created.body.key}`)).body.paths).toEqual(created.body.paths);
    const patched = await call('PATCH', `/tasks/${created.body.key}`, { paths: ['docs/SPEC.md'] });
    expect(patched.body.paths).toEqual(['docs/SPEC.md']);
    expect((await call('PATCH', `/tasks/${created.body.key}`, { paths: [] })).body.paths).toEqual([]);
    // A task without them reads [].
    expect((await call('POST', '/projects/shop/tasks', { title: 'Plain' })).body.paths).toEqual([]);
  });

  it('refuses absolute and parent paths and more than 50', async () => {
    for (const paths of [['/etc/**'], ['packages/../x'], ['a\\b'], Array.from({ length: 51 }, (_, i) => `p${i}`)]) {
      const r = await call('POST', '/projects/shop/tasks', { title: 'Bad', paths });
      expect(r.status, JSON.stringify(paths)).toBe(400);
    }
  });

  it('a dev run sets them on a task it files and on its own task', async () => {
    const own = mdb.repos.tasks.create({ project_id: project.id, title: 'Own', status: 'in_progress' });
    const run = mdb.repos.runs.create({
      project_id: project.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
    });
    mdb.repos.runs.update(run.id, { task_ids: [own.id] });
    const bearer = tokens.create({ scope: `run:${run.id}` }).secret;
    const filed = await call(
      'POST',
      '/projects/shop/tasks',
      { title: 'Follow-up', paths: ['packages/cli/**'] },
      bearer,
    );
    expect(filed.status, JSON.stringify(filed.body)).toBe(201);
    expect(filed.body.paths).toEqual(['packages/cli/**']);
    const set = await call('PATCH', `/tasks/${own.key}`, { paths: ['packages/master/src/tasks/**'] }, bearer);
    expect(set.status, JSON.stringify(set.body)).toBe(200);
    expect(set.body.paths).toEqual(['packages/master/src/tasks/**']);
  });
});

describe('the auto stream filter of tasks/next (VM-1644)', () => {
  const svc = () => new TaskService({ db: mdb });
  const make = (title: string, priority: number, extra: object = {}) =>
    mdb.repos.tasks.create({ project_id: auto.id, title, status: 'ready', priority, ...extra } as never);
  let auto: Project;
  /** A dev run of the project holding `task` in progress. */
  const holding = (task: Task) => {
    mdb.repos.tasks.update(task.id, { status: 'in_progress' } as never);
    const r = mdb.repos.runs.create({
      project_id: auto.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
    });
    mdb.repos.runs.update(r.id, { task_ids: [task.id], status: 'running' } as never);
    return r;
  };

  beforeAll(() => {
    auto = mdb.repos.projects.create({ slug: 'auto', name: 'Auto' });
    mdb.repos.projects.update(auto.id, {
      config_overrides: { workflow: { mode: 'parallel', max_dev_runs: 3 } },
    } as never);
  });

  it('skips tasks overlapping or linked to another run’s task in progress and says why; max_dev_runs 1 does not', () => {
    const web = make('Web', 0, { paths: ['packages/web/**'] });
    const child = make('Web part', 1, { parent_id: web.id });
    const overlap = make('Fix packages/web/src/pages/board/BoardPage.tsx', 2);
    // `later` depends on `prereq` and was started by the owner: `prereq` must not run beside it.
    const prereq = make('Prereq', 3);
    const later = make('Later', 9, { depends_on: [prereq.id] });
    const free = make('CLI', 4, { paths: ['packages/cli/**'] });
    holding(web);
    holding(later);
    const run = mdb.repos.runs.create({
      project_id: auto.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
    });
    expect(svc().next(auto.id, 'dev', { runId: run.id }).task?.id).toBe(free.id);
    expect(svc().next(auto.id, 'dev', { lane: null }).task?.id).toBe(free.id);
    mdb.repos.tasks.update(free.id, { status: 'done' } as never);
    const why = svc().next(auto.id, 'dev', { lane: null, explain: true });
    expect(why.task).toBeNull();
    expect(why.reason).toContain(`${child.key} is linked to ${web.key} in progress in another run (parent/subtask)`);
    expect(why.reason).toContain(
      `${overlap.key} overlaps ${web.key} in progress (packages/web/src/pages/** / packages/web/**)`,
    );
    expect(why.reason).toContain(`${prereq.key} is linked to ${later.key} in progress in another run (depends_on)`);
    // The owner's unscoped `vibem next` and max_dev_runs 1 apply no filter.
    expect(svc().next(auto.id, 'dev').task?.id).toBe(child.id);
    mdb.repos.projects.update(auto.id, { config_overrides: { workflow: { max_dev_runs: 1 } } } as never);
    expect(svc().next(auto.id, 'dev', { runId: run.id }).task?.id).toBe(child.id);
  });

  it('learns a footprint from related merged tasks and leaves hot files out (VM-1610)', () => {
    const proj = mdb.repos.projects.create({ slug: 'learn', name: 'Learn' });
    mdb.repos.projects.update(proj.id, {
      config_overrides: { workflow: { mode: 'parallel', max_dev_runs: 3 } },
    } as never);
    const add = (title: string, priority: number, extra: object = {}) =>
      mdb.repos.tasks.create({ project_id: proj.id, title, status: 'ready', priority, ...extra } as never);
    const rec = (paths: string[], at: string) => ({ workspace: { sha: 'a', at, run_id: null, base: 'b', paths } });
    // 12 merged tasks: every one changed docs/SPEC.md (hot), the `board` ones the board page.
    for (let i = 0; i < 12; i++) {
      const at = `2026-12-10T10:${String(i).padStart(2, '0')}:00.000Z`;
      const paths = ['docs/SPEC.md', i < 3 ? 'packages/web/src/pages/board/Lanes.tsx' : `scripts/s${i}.mjs`];
      const t = add(`old ${i}`, 5, { labels: i < 3 ? ['board'] : ['misc'] });
      mdb.repos.tasks.update(t.id, { status: 'done', merged: rec(paths, at) } as never);
    }
    const held = add('Board lanes polish', 0, { labels: ['board'] });
    const learned = add('More board work', 1, { labels: ['board'] });
    const spec = add('Write the spec section', 2, { paths: ['docs/SPEC.md'] });
    const run = mdb.repos.runs.create({
      project_id: proj.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
    });
    const other = mdb.repos.runs.create({
      project_id: proj.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
    });
    mdb.repos.tasks.update(held.id, { status: 'in_progress' } as never);
    mdb.repos.runs.update(other.id, { task_ids: [held.id], status: 'running' } as never);
    const why = svc().next(proj.id, 'dev', { runId: run.id, explain: true });
    // The SPEC task's only path is hot: it runs beside the board task, the learned one waits.
    expect(why.task?.id).toBe(spec.id);
    mdb.repos.tasks.update(spec.id, { status: 'done' } as never);
    const none = svc().next(proj.id, 'dev', { runId: run.id, explain: true });
    expect(none.task).toBeNull();
    expect(none.reason).toContain(
      `${learned.key} overlaps ${held.key} in progress (packages/web/src/pages/board/Lanes.tsx, learned from merged tasks)`,
    );
  });

  it('a learned bracketed route file is a literal path: a sibling runs beside it, the same file waits (VM-1973)', () => {
    const proj = mdb.repos.projects.create({ slug: 'routes', name: 'Routes' });
    mdb.repos.projects.update(proj.id, {
      config_overrides: { workflow: { mode: 'parallel', max_dev_runs: 3 } },
    } as never);
    const add = (title: string, priority: number, extra: object = {}) =>
      mdb.repos.tasks.create({ project_id: proj.id, title, status: 'ready', priority, ...extra } as never);
    const old = add('Previous post work', 5, { labels: ['posts'] });
    mdb.repos.tasks.update(old.id, {
      status: 'done',
      merged: {
        workspace: { sha: 'a', at: '2026-12-10T00:00:00Z', run_id: null, base: 'b', paths: ['pages/[slug].tsx'] },
      },
    } as never);
    const contact = add('Contact page', 3, { paths: ['pages/contact.tsx'] });
    const runOf = () =>
      mdb.repos.runs.create({ project_id: proj.id, mode: 'dev', provider: 'claude', model: 'm', effort: 'low' });
    const other = runOf();
    mdb.repos.tasks.update(contact.id, { status: 'in_progress' } as never);
    mdb.repos.runs.update(other.id, { task_ids: [contact.id], status: 'running' } as never);
    const post = add('Post page', 1, { labels: ['posts'] });
    expect(svc().next(proj.id, 'dev', { runId: runOf().id }).task?.id).toBe(post.id);
    // The same route file in progress elsewhere still holds it back.
    const slug = add('Slug route', 2, { paths: ['pages/[slug].tsx'] });
    mdb.repos.tasks.update(slug.id, { status: 'in_progress' } as never);
    mdb.repos.runs.update(runOf().id, { task_ids: [slug.id], status: 'running' } as never);
    const why = svc().next(proj.id, 'dev', { runId: runOf().id, explain: true });
    expect(why.task).toBeNull();
    expect(why.reason).toContain(
      `${post.key} overlaps ${slug.key} in progress (pages/[slug].tsx, learned from merged tasks)`,
    );
    expect(why.reason).not.toContain(`${post.key} overlaps ${contact.key}`);
  });

  it('the skip reason names every P0–P1 task, then five others (VM-1899)', () => {
    const proj = mdb.repos.projects.create({ slug: 'skips', name: 'Skips' });
    mdb.repos.projects.update(proj.id, {
      config_overrides: { workflow: { mode: 'parallel', max_dev_runs: 3 } },
    } as never);
    const add = (title: string, priority: number) =>
      mdb.repos.tasks.create({
        project_id: proj.id,
        title,
        status: 'ready',
        priority,
        paths: ['src/shared.ts'],
      } as never);
    const held = add('Held', 2);
    const low = Array.from({ length: 8 }, (_, i) => add(`Low ${i}`, 3));
    const urgent = Array.from({ length: 7 }, (_, i) => add(`Urgent ${i}`, i % 2));
    const runOf = () =>
      mdb.repos.runs.create({ project_id: proj.id, mode: 'dev', provider: 'claude', model: 'm', effort: 'low' });
    const other = runOf();
    mdb.repos.tasks.update(held.id, { status: 'in_progress' } as never);
    mdb.repos.runs.update(other.id, { task_ids: [held.id], status: 'running' } as never);
    const why = svc().next(proj.id, 'dev', { runId: runOf().id, explain: true });
    expect(why.task).toBeNull();
    for (const t of urgent) expect(why.reason).toContain(`${t.key} overlaps ${held.key} in progress`);
    expect(low.filter((t) => why.reason?.includes(`${t.key} overlaps`))).toHaveLength(5);
    expect(why.reason).toMatch(/; 3 more$/);
  });
});
