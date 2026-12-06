// Narrowed run edits (task VM-886, SPEC §12.1): runs edit title/description/acceptance/type/labels/depends_on only on
// related tasks (held or filed, their parent, subtasks and asking task) and the priority only on tasks they filed —
// others 403 with a hint to `vibem task note`; a run's handoff write appends a signed section to a handoff someone
// else wrote; `POST /tasks/:id/revert` undoes the caller's own last write and refuses when others wrote since.
import type { HistoryEntry, Project, Task } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { memoryDb } from './db.js';

let db: MasterDatabase;
let app: FastifyInstance;
let tokens: TokenService;
let owner: string;
let project: Project;

beforeEach(async () => {
  db = memoryDb();
  tokens = new TokenService({ repos: db.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  project = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
  app = await buildApp({ env: loadEnv({ VIBEM_ROLE: 'master' }), logger: pino({ level: 'silent' }), db, tokens });
});
afterEach(async () => {
  await app.close();
  db.close();
});

type ErrorBody = { error?: { code: string; message: string; details?: Record<string, unknown> } };

async function call<T = unknown>(token: string, method: string, url: string, payload?: object) {
  const res = await app.inject({
    method: method as never,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${token}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as T & ErrorBody };
}

function runToken(mode: 'dev' | 'test' | 'research' = 'dev', taskIds: string[] = []) {
  const run = db.repos.runs.create({
    project_id: project.id,
    mode,
    provider: 'claude',
    model: 'm',
    effort: 'low',
    task_ids: taskIds,
  });
  return { run, token: tokens.create({ scope: `run:${run.id}` }).secret, actor: `run:${run.id}` };
}

const task = (extra: Partial<Parameters<MasterDatabase['repos']['tasks']['create']>[0]> = {}): Task =>
  db.repos.tasks.create({ project_id: project.id, title: 'Owner task', created_by: 'owner', ...extra });

const get = (t: Task) => db.repos.tasks.get(t.id)!;

describe('run edits are narrowed to related tasks (VM-886)', () => {
  it('edits related tasks: held, filed, their parent, subtasks and asking task', async () => {
    const parent = task();
    const held = task({ status: 'in_progress', parent_id: parent.id });
    const sub = task({ parent_id: held.id });
    const asking = task();
    const dev = runToken('dev', [held.id]);
    const filed = task({ created_by: dev.actor, for_task_id: asking.id });
    for (const t of [held, parent, sub, filed, asking]) {
      const r = await call(dev.token, 'PATCH', `/tasks/${t.id}`, {
        title: `edited ${t.key}`,
        description: 'd',
        acceptance: ['a'],
        type: 'bug',
        labels: ['x'],
        depends_on: [],
      });
      expect(r.status, t.key).toBe(200);
      expect(get(t)).toMatchObject({ title: `edited ${t.key}`, description: 'd', type: 'bug', labels: ['x'] });
    }
  });

  it('other tasks: 403 with a hint to vibem task note; nothing changes', async () => {
    const unrelated = task({ description: 'owner words', acceptance: ['works'], priority: 2 });
    const otherRun = runToken('dev');
    const byOtherRun = task({ created_by: otherRun.actor });
    const dev = runToken('dev', [task({ status: 'in_progress' }).id]);
    for (const t of [unrelated, byOtherRun]) {
      for (const patch of [
        { title: 'x' },
        { description: 'rewritten' },
        { acceptance: ['changed'] },
        { type: 'chore' },
        { labels: ['y'] },
        { depends_on: [byOtherRun.id === t.id ? unrelated.id : byOtherRun.id] },
      ]) {
        const r = await call(dev.token, 'PATCH', `/tasks/${t.id}`, patch);
        expect(r.status, JSON.stringify(patch)).toBe(403);
        expect(r.body.error?.message).toContain(`vibem task note ${t.key}`);
        expect(r.body.error?.details).toMatchObject({ fields: Object.keys(patch), hint: `vibem task note ${t.key}` });
      }
      expect(get(t).version).toBe(t.version);
    }
    expect(get(unrelated)).toMatchObject({ description: 'owner words', acceptance: ['works'] });
  });

  it('priority only on tasks the run filed (not on held or related ones)', async () => {
    const held = task({ status: 'in_progress', priority: 2 });
    const dev = runToken('dev', [held.id]);
    const filed = task({ created_by: dev.actor, priority: 2 });
    expect((await call(dev.token, 'PATCH', `/tasks/${filed.id}`, { priority: 0 })).status).toBe(200);
    expect(get(filed).priority).toBe(0);
    const refused = await call(dev.token, 'PATCH', `/tasks/${held.id}`, { priority: 0 });
    expect(refused.status).toBe(403);
    expect(refused.body.error?.details).toMatchObject({ fields: ['priority'], capability: 'tasks.priority' });
    // An unchanged priority next to an allowed edit is not a priority change.
    expect((await call(dev.token, 'PATCH', `/tasks/${held.id}`, { priority: 2, description: 'ok' })).status).toBe(200);
  });

  it('owner and controllers keep project-wide edits', async () => {
    const t = task();
    const ctl = tokens.create({ scope: `controller:${project.id}` }).secret;
    for (const token of [owner, ctl]) {
      expect((await call(token, 'PATCH', `/tasks/${t.id}`, { description: 'x', priority: 0 })).status).toBe(200);
    }
  });

  it("an explicit allow in permissions.<role> widens a run's edits back to the project", async () => {
    const t = task();
    const dev = runToken('dev');
    expect((await call(dev.token, 'PATCH', `/tasks/${t.id}`, { description: 'x' })).status).toBe(403);
    const set = await call(owner, 'PATCH', `/projects/${project.id}/config`, {
      permissions: { dev: { tasks: { edit: 'allow', priority: 'allow' } } },
    });
    expect(set.status).toBe(200);
    expect((await call(dev.token, 'PATCH', `/tasks/${t.id}`, { description: 'x', priority: 0 })).status).toBe(200);
    // depends_on was not widened.
    expect((await call(dev.token, 'PATCH', `/tasks/${t.id}`, { depends_on: [] })).status).toBe(403);
  });
});

describe('handoffs of others are appended to (VM-886)', () => {
  it("a test run appends a signed section to a dev run's handoff, then replaces only its own section", async () => {
    const t = task({ status: 'review' });
    const dev = runToken('dev', [t.id]);
    expect((await call(dev.token, 'POST', `/tasks/${t.id}/handoff`, { text: 'dev: done A, left B' })).status).toBe(200);
    // The dev run's own handoff: replaced.
    await call(dev.token, 'POST', `/tasks/${t.id}/handoff`, { text: 'dev: done A and B' });
    expect(get(t).handoff).toBe('dev: done A and B');

    const tester = runToken('test', [t.id]);
    const r = await call<Task>(tester.token, 'POST', `/tasks/${t.id}/handoff`, { text: 'test: B fails on phone' });
    expect(r.status).toBe(200);
    const after = r.body.handoff!;
    expect(after.startsWith('dev: done A and B\n\n')).toBe(true);
    expect(after).toMatch(
      new RegExp(`--- handoff by ${tester.actor} \\(test run, \\d{4}-[^)]+\\) ---\\ntest: B fails on phone$`),
    );
    // Its second write replaces its own section, never the dev text.
    const again = await call<Task>(tester.token, 'POST', `/tasks/${t.id}/handoff`, { text: 'test: B fixed' });
    expect(again.body.handoff!.startsWith('dev: done A and B\n\n')).toBe(true);
    expect(again.body.handoff).toContain('test: B fixed');
    expect(again.body.handoff).not.toContain('B fails on phone');
    expect(again.body.handoff!.match(/--- handoff by /g)).toHaveLength(1);

    // The dev run writes again: the test run wrote last, so the dev run appends its own section.
    const back = await call<Task>(dev.token, 'POST', `/tasks/${t.id}/handoff`, { text: 'dev: rework done' });
    expect(back.body.handoff).toContain('test: B fixed');
    expect(back.body.handoff).toContain(`--- handoff by ${dev.actor} (dev run, `);
  });

  it('an empty handoff is replaced; the owner and controllers replace as before', async () => {
    const t = task({ status: 'review' });
    const tester = runToken('test', [t.id]);
    await call(tester.token, 'POST', `/tasks/${t.id}/handoff`, { text: 'first' });
    expect(get(t).handoff).toBe('first');
    const ctl = tokens.create({ scope: `controller:${project.id}` }).secret;
    await call(ctl, 'POST', `/tasks/${t.id}/handoff`, { text: 'controller rewrite' });
    expect(get(t).handoff).toBe('controller rewrite');
  });
});

describe('vibem task revert: a run undoes its own last write (VM-886)', () => {
  it('restores the version before its own last write', async () => {
    const t = task({ status: 'review', description: 'original' });
    const tester = runToken('test', [t.id]);
    await call(tester.token, 'PATCH', `/tasks/${t.id}`, { description: 'oops' });
    const before = get(t).version;
    const r = await call<HistoryEntry>(tester.token, 'POST', `/tasks/${t.key}/revert`);
    expect(r.status).toBe(200);
    expect(r.body.actor).toBe(tester.actor);
    expect(r.body.version).toBe(before + 1);
    expect(get(t)).toMatchObject({ description: 'original', status: 'review' });
  });

  it("undoes an appended handoff section (the #45 case: the run's own mistake)", async () => {
    const t = task({ status: 'review' });
    const dev = runToken('dev', [t.id]);
    await call(dev.token, 'POST', `/tasks/${t.id}/handoff`, { text: 'dev handoff' });
    const tester = runToken('test', [t.id]);
    await call(tester.token, 'POST', `/tasks/${t.id}/handoff`, { text: 'wrong task' });
    expect(get(t).handoff).toContain('wrong task');
    expect((await call(tester.token, 'POST', `/tasks/${t.id}/revert`)).status).toBe(200);
    expect(get(t).handoff).toBe('dev handoff');
  });

  it('refuses when someone else wrote since, when it never wrote, and when its write created the task', async () => {
    const t = task({ status: 'in_progress' });
    const dev = runToken('dev', [t.id]);
    await call(dev.token, 'PATCH', `/tasks/${t.id}`, { description: 'by the run' });
    await call(owner, 'PATCH', `/tasks/${t.id}`, { description: 'by the owner' });
    const since = await call(dev.token, 'POST', `/tasks/${t.id}/revert`);
    expect(since.status).toBe(409);
    expect(since.body.error?.details).toMatchObject({ reason: 'changed_since', actor: 'owner' });
    expect(get(t).description).toBe('by the owner');

    const stranger = runToken('dev');
    const none = await call(stranger.token, 'POST', `/tasks/${t.id}/revert`);
    expect(none.status).toBe(409);
    expect(none.body.error?.details).toMatchObject({ reason: 'none' });

    const created = await call<Task>(dev.token, 'POST', `/projects/${project.id}/tasks`, { title: 'filed by the run' });
    expect(created.status).toBe(201);
    const first = await call(dev.token, 'POST', `/tasks/${created.body.id}/revert`);
    expect(first.status).toBe(409);
    expect(first.body.error?.details).toMatchObject({ reason: 'created' });
  });

  it('a task of another project is refused', async () => {
    const other = db.repos.projects.create({ slug: 'blog', name: 'Blog' });
    const t = db.repos.tasks.create({ project_id: other.id, title: 'x', created_by: 'owner' });
    expect((await call(runToken('dev').token, 'POST', `/tasks/${t.id}/revert`)).status).toBe(403);
  });
});
