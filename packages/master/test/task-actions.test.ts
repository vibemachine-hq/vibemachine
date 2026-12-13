// Task actions for runs (task VM-885, VM-803 T-actions, SPEC §12.1): a run releases a task it holds (in_progress →
// ready with a note, out of run.task_ids, `task.released`); merge, research and design runs start only their mode's
// tasks; a run cancels any backlog/ready duplicate no other run holds, and the owner gets a notice with Reopen.
import type { ActivityEvent, InboxItem, Project, RunMode, Task, TaskType } from '@vibem/shared';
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
let clock: number;

beforeEach(async () => {
  clock = Date.parse('2026-12-06T12:00:00Z');
  mdb = memoryDb();
  tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  project = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens,
    now: () => clock,
  });
  // The cycle gate would answer 409 cycle_full to starts and hide the rights behind it.
  await call('PATCH', `/projects/${project.id}/config`, { cycle: { size: 100 } });
});
afterEach(async () => {
  await app.close();
  mdb.close();
});

type Err = { error?: { code: string; message: string; details?: Record<string, unknown> } };
async function call<T = Record<string, unknown>>(method: string, url: string, payload?: object, bearer = owner) {
  const res = await app.inject({
    method: method as 'GET',
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${bearer}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as T & Err };
}

function newRun(mode: RunMode, taskIds: string[] = [], status: 'running' | 'queued' = 'running') {
  const run = mdb.repos.runs.create({
    project_id: project.id,
    mode,
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status,
    task_ids: taskIds,
  });
  return { id: run.id, token: tokens.create({ scope: `run:${run.id}` }).secret };
}

let seq = 0;
const newTask = (extra: { status?: Task['status']; type?: TaskType; created_by?: string } = {}) =>
  mdb.repos.tasks.create({ project_id: project.id, title: `Task ${++seq}`, created_by: 'owner', ...extra });
const events = (type: string) =>
  (mdb.repos.events.list({ order: 'asc' }) as ActivityEvent[]).filter((e) => e.type === type);
const taskIds = (runId: string) => mdb.repos.runs.get(runId)!.task_ids;

describe('release (tasks.release)', () => {
  it('a run gives back its own in_progress task with a note: ready, out of task_ids, task.released', async () => {
    const t = newTask({ status: 'in_progress' });
    const dev = newRun('dev', [t.id]);
    const noNote = await call('POST', `/tasks/${t.key}/release`, {}, dev.token);
    expect(noNote.status).toBe(400);
    expect(noNote.body.error?.message).toMatch(/needs a reason/);

    const res = await call<Task>('POST', `/tasks/${t.key}/release`, { note: 'needs the owner first' }, dev.token);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.status).toBe('ready');
    expect(res.body.handoff).toContain(`Released by dev run ${dev.id}: needs the owner first`);
    expect(taskIds(dev.id)).not.toContain(t.id);
    const ev = events('task.released');
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ task_id: t.id, actor: `run:${dev.id}` });
    expect(ev[0]!.data).toMatchObject({ note: 'needs the owner first', task: { status: 'ready' } });
    // Released once: it is ready now (409) and no longer the run's (the 403 check comes first for a run).
    expect((await call('POST', `/tasks/${t.key}/release`, { note: 'again' })).status).toBe(409);
  });

  it("others' tasks are refused with 403; owners and controllers release any in_progress task", async () => {
    const t = newTask({ status: 'in_progress' });
    const holder = newRun('dev', [t.id], 'queued');
    const other = newRun('merge');
    const refused = await call('POST', `/tasks/${t.key}/release`, { note: 'not mine' }, other.token);
    expect(refused.status).toBe(403);
    expect(refused.body.error?.message).toMatch(/releases only a task it holds.*held by dev run/);
    expect(mdb.repos.tasks.get(t.id)!.status).toBe('in_progress');
    // A ready task is not released (only in_progress).
    const r = newTask({ status: 'ready' });
    const own = newRun('dev', [r.id]);
    expect((await call('POST', `/tasks/${r.key}/release`, { note: 'x' }, own.token)).status).toBe(409);
    // The owner releases it; a holder not running yet drops it (VM-344's steer path).
    const res = await call<Task>('POST', `/tasks/${t.key}/release`, { note: 'parked by the owner' });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ready');
    expect(taskIds(holder.id)).not.toContain(t.id);
  });

  it('a config layer can deny it', async () => {
    const t = newTask({ status: 'in_progress' });
    const dev = newRun('dev', [t.id]);
    await call('PATCH', `/projects/${project.id}/config`, { permissions: { dev: { tasks: { release: 'deny' } } } });
    const res = await call('POST', `/tasks/${t.key}/release`, { note: 'x' }, dev.token);
    expect(res.status).toBe(403);
  });
});

describe('start limited to the run mode (tasks.start)', () => {
  it('merge runs start only merge tasks, research/design runs only their types, dev runs one kind; chat unchanged', async () => {
    const start = (t: Task, token: string) => call<Task>('POST', `/tasks/${t.key}/start`, {}, token);
    const merge = newRun('merge');
    const research = newRun('research');
    const design = newRun('design');
    const refused = await start(newTask({ status: 'ready' }), merge.token);
    expect(refused.status).toBe(403);
    expect(refused.body.error?.message).toMatch(/a merge run starts only merge tasks/);
    expect(refused.body.error?.details).toMatchObject({ mode: 'merge', types: ['merge'] });
    expect((await start(newTask({ status: 'ready', type: 'merge' }), merge.token)).status).toBe(200);

    const bug = await start(newTask({ status: 'ready', type: 'bug' }), research.token);
    expect(bug.status).toBe(403);
    // The side harnesses' rule (VM-1596): the research run files the code as dev tasks and hands over.
    expect(bug.body.error?.message).toMatch(
      /a research run starts only research tasks; .* is a bug task — take your work with `vibem next`; if your research task needs this work, finish your analysis, file the implementation as dev tasks/,
    );
    expect(bug.body.error?.details).toMatchObject({ hint: expect.stringContaining('implementation filed as <KEYS>') });
    // A merge run gets no such hint.
    expect(refused.body.error?.details).not.toHaveProperty('hint');
    expect((await start(newTask({ status: 'ready', type: 'design' }), research.token)).status).toBe(403);
    expect((await start(newTask({ status: 'ready', type: 'research' }), research.token)).status).toBe(200);
    expect((await start(newTask({ status: 'ready', type: 'feature' }), design.token)).status).toBe(403);
    expect((await start(newTask({ status: 'ready', type: 'design' }), design.token)).status).toBe(200);

    // Dev: any type, one kind of work per run (VM-1839: dev, research or design); chat: any type, as before.
    const dev = newRun('dev');
    const chat = newRun('chat');
    expect((await start(newTask({ status: 'ready', type: 'feature' }), dev.token)).status).toBe(200);
    const mixed = await start(newTask({ status: 'ready', type: 'research' }), dev.token);
    expect(mixed.status).toBe(403);
    expect(mixed.body.error?.message).toMatch(/a dev run that works on dev tasks starts no research task/);
    expect((await start(newTask({ status: 'ready', type: 'research' }), newRun('dev').token)).status).toBe(200);
    expect((await start(newTask({ status: 'ready', type: 'feature' }), chat.token)).status).toBe(200);
    expect((await start(newTask({ status: 'ready', type: 'merge' }), chat.token)).status).toBe(200);
  });

  it('a task the run was started for is its own whatever its type; an explicit allow lifts the limit', async () => {
    const t = newTask({ status: 'ready', type: 'feature' });
    const research = newRun('research', [t.id]);
    expect((await call('POST', `/tasks/${t.key}/start`, {}, research.token)).status).toBe(200);
    const other = newTask({ status: 'ready', type: 'feature' });
    const merge = newRun('merge');
    expect((await call('POST', `/tasks/${other.key}/start`, {}, merge.token)).status).toBe(403);
    await call('PATCH', `/projects/${project.id}/config`, { permissions: { merge: { tasks: { start: 'allow' } } } });
    expect((await call('POST', `/tasks/${other.key}/start`, {}, merge.token)).status).toBe(200);
  });
});

describe('cancel a duplicate (tasks.cancel_duplicate)', () => {
  const cancel = (t: Task, body: object, token: string) => call<Task>('POST', `/tasks/${t.key}/cancel`, body, token);

  it('a run cancels a backlog duplicate the owner filed; the owner gets a notice and Reopen puts it back', async () => {
    const original = newTask({ status: 'in_progress' });
    const dup = newTask({ status: 'backlog' });
    const dev = newRun('dev');
    const res = await cancel(dup, { note: 'same scope', duplicate_of: original.key }, dev.token);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.status).toBe('cancelled');

    const notices = mdb.repos.inbox.list({ project_id: project.id }).filter((i) => i.type === 'proposal');
    expect(notices).toHaveLength(1);
    const notice = notices[0]!;
    expect(notice).toMatchObject({
      status: 'open',
      urgency: 'low',
      blocking: false,
      default_option: 'keep',
      task_ids: [dup.id, original.id],
      run_id: dev.id,
      dedup_key: `cancelled-duplicate:backlog:${dup.id}`,
    });
    expect(notice.title).toBe(`${dup.key} cancelled as a duplicate of ${original.key}`);
    expect(notice.options.map((o) => o.key)).toEqual(['keep', 'reopen']);
    // A week (the test database's clock ticks between the two reads).
    expect(Math.abs(Date.parse(notice.auto_resolve_at!) - Date.parse(notice.created_at) - 7 * 86_400_000)).toBeLessThan(
      60_000,
    );
    // Audited: the cancel event names the duplicate and the notice.
    const ev = events('task.updated').find((e) => e.task_id === dup.id && /cancel/.test(e.summary));
    expect(ev?.actor).toBe(`run:${dev.id}`);
    expect(ev?.data).toMatchObject({ action: 'cancel', duplicate_of: original.key, notice_id: notice.id });
    expect(JSON.stringify(ev?.data)).toContain(`Duplicate of ${original.key}: same scope`);
    // Never stale, although its task is cancelled.
    const shown = await call<InboxItem>('GET', `/inbox/${notice.id}`);
    expect(shown.body.stale_reason ?? null).toBeNull();

    // One click: Reopen → back to backlog (the status it had); the notice resolves.
    const answered = await call<InboxItem>('POST', `/inbox/${notice.id}/answer`, { option: 'reopen' });
    expect(answered.status, JSON.stringify(answered.body)).toBe(200);
    expect(answered.body.status).toBe('resolved');
    expect(mdb.repos.tasks.get(dup.id)!.status).toBe('backlog');
  });

  it('Keep leaves it cancelled; after a week the notice resolves itself as keep', async () => {
    const original = newTask({ status: 'done' });
    const a = newTask({ status: 'ready' });
    const b = newTask({ status: 'ready', created_by: 'controller:x' });
    const dev = newRun('research');
    expect((await cancel(a, { note: 'dup', duplicate_of: original.key }, dev.token)).status).toBe(200);
    expect((await cancel(b, { note: 'dup', duplicate_of: original.key }, dev.token)).status).toBe(200);
    const [na, nb] = mdb.repos.inbox
      .list({ project_id: project.id, type: 'proposal' })
      .sort((x, y) => (x.task_ids[0] === a.id ? -1 : y.task_ids[0] === a.id ? 1 : 0));
    expect((await call('POST', `/inbox/${na!.id}/answer`, { option: 'keep' })).body.status).toBe('resolved');
    expect(mdb.repos.tasks.get(a.id)!.status).toBe('cancelled');
    clock += 7 * 86_400_000 + 1000;
    expect(app.inbox!.expireDue()).toBe(1);
    const after = mdb.repos.inbox.get(nb!.id)!;
    expect(after.status).toBe('resolved');
    expect(after.answer?.option).toBe('keep');
    expect(mdb.repos.tasks.get(b.id)!.status).toBe('cancelled');
  });

  it('refuses started tasks, tasks another run holds, a cancelled original and bad input', async () => {
    const original = newTask({ status: 'ready' });
    const dev = newRun('dev');
    const ready = newTask({ status: 'ready' });
    expect((await cancel(ready, { duplicate_of: original.key }, dev.token)).status).toBe(400);
    expect((await cancel(ready, { note: 'dup' }, dev.token)).status).toBe(400);
    expect((await cancel(ready, { note: 'dup', duplicate_of: ready.key }, dev.token)).status).toBe(400);
    expect((await cancel(ready, { note: 'dup', duplicate_of: 'NOPE-9' }, dev.token)).status).toBe(400);
    const gone = newTask({ status: 'cancelled' });
    const viaCancelled = await cancel(ready, { note: 'dup', duplicate_of: gone.key }, dev.token);
    expect(viaCancelled.status).toBe(400);
    expect(viaCancelled.body.error?.message).toMatch(/is cancelled/);

    // Started work is not a run's to cancel (any filer).
    for (const status of ['in_progress', 'review', 'blocked'] as const) {
      const t = newTask({ status, created_by: `run:${dev.id}` });
      const r = await cancel(t, { note: 'dup', duplicate_of: original.key }, dev.token);
      expect(r.status, status).toBe(403);
      expect(r.body.error?.message).toMatch(/only backlog or ready duplicates/);
    }
    // Held by another active run: 403 naming it; held by the run itself: fine.
    const held = newTask({ status: 'ready' });
    const peer = newRun('dev', [held.id]);
    const r = await cancel(held, { note: 'dup', duplicate_of: original.key }, dev.token);
    expect(r.status).toBe(403);
    expect(r.body.error?.details).toMatchObject({ run_id: peer.id });
    expect((await cancel(held, { note: 'dup', duplicate_of: original.key }, peer.token)).status).toBe(200);
    // Already cancelled: 409.
    expect((await cancel(held, { note: 'dup', duplicate_of: original.key }, dev.token)).status).toBe(409);
    expect(mdb.repos.inbox.list({ project_id: project.id, type: 'proposal' })).toHaveLength(1);
  });

  it('owners and controllers cancel without a notice', async () => {
    const t = newTask({ status: 'in_progress' });
    expect((await call<Task>('POST', `/tasks/${t.key}/cancel`, { note: 'gone' })).body.status).toBe('cancelled');
    expect(mdb.repos.inbox.list({ project_id: project.id, type: 'proposal' })).toHaveLength(0);
  });
});
