// Task notes (task VM-879, SPEC §4.3 "Task notes"): append-only, signed notes on any task of the project for every
// run type, controllers and the owner; other projects 403; redacted like other text; shown by `tasks/next`; audited as
// `task.note` and filterable by actor; `permissions.<role>.tasks.note` deny closes it.
import { allMcpTools, mcpCallerAllowed, type Project, type Task, type TaskNote, type TaskNext } from '@vibem/shared';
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
let other: Project;

beforeEach(async () => {
  db = memoryDb();
  tokens = new TokenService({ repos: db.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  project = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
  // One test session (the default is 2 since VM-1723): test runs keep the role test and claim nothing.
  db.repos.projects.update(project.id, { config_overrides: { workflow: { max_merge_test_runs: 1 } } } as never);
  other = db.repos.projects.create({ slug: 'blog', name: 'Blog' });
  app = await buildApp({ env: loadEnv({ VIBEM_ROLE: 'master' }), logger: pino({ level: 'silent' }), db, tokens });
});
afterEach(async () => {
  await app.close();
  db.close();
});

async function call<T = unknown>(token: string, method: string, url: string, payload?: object) {
  const res = await app.inject({
    method: method as never,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${token}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as T & { error?: { code: string; details?: object } } };
}

function runToken(
  mode: 'dev' | 'test' | 'merge' | 'research' | 'design' | 'chat',
  p = project,
  taskIds: string[] = [],
) {
  const run = db.repos.runs.create({
    project_id: p.id,
    mode,
    provider: 'claude',
    model: 'm',
    effort: 'low',
    task_ids: taskIds,
  });
  return { run, token: tokens.create({ scope: `run:${run.id}` }).secret };
}

const task = (p: Project, extra: Partial<Parameters<MasterDatabase['repos']['tasks']['create']>[0]> = {}): Task =>
  db.repos.tasks.create({ project_id: p.id, title: 'Owner task', created_by: 'owner', ...extra });

describe('task notes (VM-879)', () => {
  it('every run type notes any task of its project: signed, the task unchanged; other projects 403', async () => {
    const t = task(project, { status: 'review' });
    for (const mode of ['dev', 'test', 'merge', 'research', 'design', 'chat'] as const) {
      const { run, token } = runToken(mode);
      const r = await call<TaskNote>(token, 'POST', `/tasks/${t.key}/notes`, { text: `evidence from ${mode}` });
      expect(r.status, mode).toBe(200);
      expect(r.body).toMatchObject({
        task_id: t.id,
        actor: `run:${run.id}`,
        run_id: run.id,
        run_mode: mode,
        text: `evidence from ${mode}`,
      });
      expect(r.body.created_at).toMatch(/^\d{4}-/);
    }
    // A note is not an edit: same version, same fields.
    expect(db.repos.tasks.get(t.id)).toMatchObject({ version: t.version, status: 'review', handoff: null });
    const ctl = tokens.create({ scope: `controller:${project.id}` }).secret;
    expect(
      (await call<TaskNote>(ctl, 'POST', `/tasks/${t.id}/notes`, { text: 'from the controller' })).body,
    ).toMatchObject({ actor: `controller:${project.id}`, run_id: null, run_mode: null });
    expect((await call<TaskNote>(owner, 'POST', `/tasks/${t.id}/notes`, { text: 'mine' })).body).toMatchObject({
      actor: 'owner',
      run_id: null,
    });

    // Newest first, readable by the runs of the project.
    const { token: reader } = runToken('dev');
    const list = await call<{ items: TaskNote[] }>(reader, 'GET', `/tasks/${t.id}/notes`);
    expect(list.status).toBe(200);
    expect(list.body.items.map((n) => n.text)).toEqual([
      'mine',
      'from the controller',
      'evidence from chat',
      'evidence from design',
      'evidence from research',
      'evidence from merge',
      'evidence from test',
      'evidence from dev',
    ]);

    // Another project's task: refused, nothing written.
    const foreign = task(other);
    expect((await call(reader, 'POST', `/tasks/${foreign.id}/notes`, { text: 'x' })).status).toBe(403);
    expect((await call(reader, 'GET', `/tasks/${foreign.id}/notes`)).status).toBe(403);
    expect(db.repos.taskNotes.list(foreign.id)).toEqual([]);
    // A project controller of the other project, too.
    const otherCtl = tokens.create({ scope: `controller:${other.id}` }).secret;
    expect((await call(otherCtl, 'POST', `/tasks/${t.id}/notes`, { text: 'x' })).status).toBe(403);
  });

  it('rejects empty notes, redacts vault values, and the notes go with their task', async () => {
    const t = task(project);
    const { token } = runToken('dev');
    expect((await call(token, 'POST', `/tasks/${t.id}/notes`, { text: '   ' })).status).toBe(400);
    expect((await call(token, 'POST', `/tasks/${t.id}/notes`, {})).status).toBe(400);
    const value = 'sekret-value-0123456789';
    expect((await call(owner, 'POST', '/secrets', { name: 'SHOP_TOKEN', value })).status).toBeLessThan(300);
    const r = await call<TaskNote>(token, 'POST', `/tasks/${t.id}/notes`, { text: `curl -H "x: ${value}" failed` });
    expect(r.status).toBe(200);
    expect(r.body.text).not.toContain(value);
    expect(db.repos.taskNotes.list(t.id)[0]!.text).toContain('[REDACTED]');
    // Deleting the task removes its notes (FK cascade).
    expect((await call(owner, 'DELETE', `/tasks/${t.id}`)).status).toBeLessThan(300);
    expect(db.repos.taskNotes.count(t.id)).toBe(0);
  });

  it('tasks/next carries the newest notes (capped) and their total', async () => {
    const t = task(project, { status: 'in_progress' });
    const { run, token } = runToken('dev', project, [t.id]);
    const peer = runToken('test');
    for (let i = 1; i <= 12; i++) {
      expect((await call(peer.token, 'POST', `/tasks/${t.id}/notes`, { text: `note ${i}` })).status).toBe(200);
    }
    const next = await call<TaskNext>(token, 'GET', `/projects/${project.id}/tasks/next`);
    expect(next.status).toBe(200);
    expect(next.body.task?.id).toBe(t.id);
    expect(next.body.notes_total).toBe(12);
    expect(next.body.notes?.map((n) => n.text)).toEqual(Array.from({ length: 10 }, (_, i) => `note ${12 - i}`));
    expect(next.body.notes?.[0]).toMatchObject({ actor: `run:${peer.run.id}`, run_mode: 'test' });
    // A task without notes: no notes field.
    db.repos.tasks.update(t.id, { status: 'done' });
    const fresh = task(project, { status: 'in_progress' });
    db.repos.runs.update(run.id, { task_ids: [fresh.id] } as never);
    const next2 = await call<TaskNext>(token, 'GET', `/projects/${project.id}/tasks/next`);
    expect(next2.body.task?.id).toBe(fresh.id);
    expect(next2.body).not.toHaveProperty('notes');
  });

  it('audited as task.note, filterable by actor', async () => {
    const t = task(project);
    const { run, token } = runToken('research');
    await call(token, 'POST', `/tasks/${t.id}/notes`, { text: 'found the cause in scheduler.ts:42' });
    await call(owner, 'POST', `/tasks/${t.id}/notes`, { text: 'owner remark' });
    const feed = await call<{ items: { type: string; actor: string; task_id?: string; data: unknown }[] }>(
      owner,
      'GET',
      `/activity?project=${project.id}&type=task.note&actor=${encodeURIComponent(`run:${run.id}`)}`,
    );
    expect(feed.status).toBe(200);
    expect(feed.body.items).toHaveLength(1);
    expect(feed.body.items[0]).toMatchObject({
      type: 'task.note',
      actor: `run:${run.id}`,
      task_id: t.id,
      data: { task: { id: t.id, key: t.key }, note: { text: 'found the cause in scheduler.ts:42', run_id: run.id } },
    });
  });

  it('MCP: add_task_note and get_task_notes are tools every session may call', () => {
    const tools = new Map(allMcpTools().map((t) => [t.name, t]));
    for (const name of ['add_task_note', 'get_task_notes']) {
      const tool = tools.get(name);
      expect(tool, name).toBeDefined();
      for (const caller of ['run', 'controller', 'global_controller', 'owner'] as const) {
        expect(mcpCallerAllowed(caller, tool!.scopes), `${name} / ${caller}`).toBe(true);
      }
    }
    expect(tools.get('add_task_note')!.operationId).toBe('addTaskNote');
  });

  it('permissions.<role>.tasks.note: deny closes it for that role only', async () => {
    const t = task(project);
    expect(
      (
        await call(owner, 'PATCH', `/projects/${project.id}/config`, {
          permissions: { test: { tasks: { note: 'deny' } } },
        })
      ).status,
    ).toBe(200);
    const tester = runToken('test');
    const denied = await call(tester.token, 'POST', `/tasks/${t.id}/notes`, { text: 'x' });
    expect(denied.status).toBe(403);
    expect(denied.body.error?.details).toMatchObject({ reason: 'permission_denied', capability: 'tasks.note' });
    expect((await call(runToken('dev').token, 'POST', `/tasks/${t.id}/notes`, { text: 'x' })).status).toBe(200);
  });
});
