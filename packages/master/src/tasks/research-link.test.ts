import type { ActivityEvent, Project, Task } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { buildApp } from '../app.js';
import { TokenService } from '../auth/tokens.js';
import type { MasterDatabase } from '../db/index.js';
import { loadEnv } from '../env.js';

/** Research tasks filed for an asking task, findings flowing back, the allow_tasks gate (VM-225). */
let mdb: MasterDatabase;
let app: FastifyInstance;
let tokens: TokenService;
let owner: string;
let project: Project;

beforeEach(async () => {
  mdb = memoryDb();
  tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  project = mdb.repos.projects.create({ slug: 'sync-music', name: 'Sync Music' });
  app = await buildApp({ env: loadEnv({ VIBEM_ROLE: 'master' }), logger: pino({ level: 'silent' }), db: mdb, tokens });
});
afterEach(async () => {
  await app.close();
  mdb.close();
});

type Reply = Task & { error?: { code: string; message: string } };
async function call(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: object, bearer = owner) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${bearer}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as Reply };
}
const add = async (payload: object, bearer = owner) => {
  const r = await call('POST', '/projects/sync-music/tasks', payload, bearer);
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body;
};
function run(mode: 'dev' | 'research' | 'design', taskIds: string[] = []) {
  const r = mdb.repos.runs.create({ project_id: project.id, mode, provider: 'claude', model: 'm', effort: 'low' });
  if (taskIds.length) mdb.repos.runs.update(r.id, { task_ids: taskIds });
  return tokens.create({ scope: `run:${r.id}` }).secret;
}

describe('research tasks linked to the asking task (VM-225)', () => {
  it('a dev run files a research task for its task; the findings land in the asking task’s handoff at review', async () => {
    const asking = await add({ title: 'Pick a deploy method' });
    await call('POST', `/tasks/${asking.key}/start`);
    const dev = run('dev', [asking.id]);
    expect(
      (await call('POST', `/tasks/${asking.key}/handoff`, { text: 'Started on the env model.' }, dev)).status,
    ).toBe(200);
    const research = await add({ title: 'Compare deploy methods', type: 'research', for_task_id: asking.key }, dev);
    expect(research).toMatchObject({ for_task_id: asking.id, allow_tasks: false, status: 'ready' });

    const rr = run('research');
    expect((await call('POST', `/tasks/${research.key}/start`, {}, rr)).status).toBe(200);
    await call('POST', `/tasks/${research.key}/handoff`, { text: 'Proposal in docs/proposals/x.md: compose.' }, rr);
    const reviewed = await call('POST', `/tasks/${research.key}/review`, {}, rr);
    expect(reviewed.status, JSON.stringify(reviewed.body)).toBe(200);

    const after = mdb.repos.tasks.get(asking.id)!;
    expect(after.handoff).toBe(
      `Findings of ${research.key} (Compare deploy methods): Proposal in docs/proposals/x.md: compose.\n\nStarted on the env model.`,
    );
    const ev = (mdb.repos.events.list({ order: 'asc' }) as ActivityEvent[]).find(
      (e) => e.task_id === asking.id && (e.data as { action?: string }).action === 'findings',
    );
    expect(ev?.summary).toBe(`${asking.key}: findings of ${research.key} added to the handoff`);
  });

  it('the link is validated, editable and detachable; deleting the asking task clears it', async () => {
    const asking = await add({ title: 'Asking' });
    const other = mdb.repos.projects.create({ slug: 'other', name: 'Other' });
    const foreign = mdb.repos.tasks.create({ project_id: other.id, title: 'Foreign' });
    const bad = await call('POST', '/projects/sync-music/tasks', {
      title: 'R',
      type: 'research',
      for_task_id: foreign.key,
    });
    expect(bad.status).toBe(400);
    expect(bad.body.error?.message).toContain('is not a task of this project');

    const r = await add({ title: 'R', type: 'research' });
    expect(r.for_task_id).toBeNull();
    const self = await call('PATCH', `/tasks/${r.key}`, { for_task_id: r.key });
    expect(self.status).toBe(400);
    expect((await call('PATCH', `/tasks/${r.key}`, { for_task_id: asking.key, allow_tasks: true })).body).toMatchObject(
      { for_task_id: asking.id, allow_tasks: true },
    );
    expect((await call('PATCH', `/tasks/${r.key}`, { for_task_id: null })).body.for_task_id).toBeNull();
    await call('PATCH', `/tasks/${r.key}`, { for_task_id: asking.key });
    expect((await call('DELETE', `/tasks/${asking.key}`)).status).toBe(200);
    expect(mdb.repos.tasks.get(r.id)?.for_task_id).toBeNull();
  });

  it('a review without a link, or a run without a handoff, writes what it has', async () => {
    const asking = await add({ title: 'Asking' });
    const r = await add({ title: 'R', type: 'research', for_task_id: asking.key });
    await call('POST', `/tasks/${r.key}/start`);
    await call('POST', `/tasks/${r.key}/review`);
    expect(mdb.repos.tasks.get(asking.id)?.handoff).toBe(`Findings of ${r.key} (R): (no handoff written)`);
  });
});

describe('side runs file any task type, as backlog unless their task allows ready ones (VM-225, VM-880)', () => {
  it('without allow_tasks a research run files a feature or a bug into backlog; its own types as asked', async () => {
    const r = await add({ title: 'Investigate', type: 'research' });
    const rr = run('research', [r.id]);
    expect((await add({ title: 'Sub-question', type: 'research' }, rr)).status).toBe('ready');
    const feature = await add({ title: 'Build it', status: 'ready', priority: 0 }, rr);
    expect(feature).toMatchObject({ status: 'backlog', type: 'feature', priority: 0, source: 'agent' });
    const bug = await add({ title: 'Fix the header', type: 'bug' }, rr);
    expect(bug).toMatchObject({ status: 'backlog', type: 'bug' });
    const grant = await call(
      'POST',
      '/projects/sync-music/tasks',
      { title: 'X', type: 'research', allow_tasks: true },
      rr,
    );
    expect(grant.status).toBe(403);
    const grantImpl = await call('POST', '/projects/sync-music/tasks', { title: 'Y', allow_tasks: true }, rr);
    expect(grantImpl.status).toBe(403);
  });

  it('a design run files implementation tasks into backlog and cannot set allow_tasks', async () => {
    const d = await add({ title: 'Draw the page', type: 'design' });
    const dr = run('design', [d.id]);
    expect(await add({ title: 'Build the page', type: 'feature' }, dr)).toMatchObject({ status: 'backlog' });
    expect(await add({ title: 'Broken button', type: 'bug', status: 'ready' }, dr)).toMatchObject({
      status: 'backlog',
    });
    const grant = await call('POST', '/projects/sync-music/tasks', { title: 'Z', allow_tasks: true }, dr);
    expect(grant.status).toBe(403);
    expect((await call('PATCH', `/tasks/${d.key}`, { allow_tasks: true }, dr)).status).toBe(403);
  });

  it('with allow_tasks the follow-ups are filed with the status asked (ready follow-ups, VM-803 Q5)', async () => {
    const r = await add({ title: 'Audit', type: 'research', allow_tasks: true });
    const rr = run('research', [r.id]);
    expect(await add({ title: 'Fix the header', type: 'bug', status: 'ready' }, rr)).toMatchObject({
      status: 'ready',
      type: 'bug',
      source: 'agent',
    });
    expect(await add({ title: 'Later', type: 'feature', status: 'backlog' }, rr)).toMatchObject({ status: 'backlog' });
  });

  it('a research run files in bulk: creates as single creates (backlog), update/delete/action ops refused', async () => {
    const r = await add({ title: 'Investigate', type: 'research' });
    const other = await add({ title: 'Someone else', type: 'feature' });
    const rr = run('research', [r.id]);
    const res = await call(
      'POST',
      '/tasks/bulk',
      {
        ops: [
          { op: 'create', project_id: project.id, ref: 'a', task: { title: 'Step 1', type: 'feature', priority: 1 } },
          { op: 'create', project_id: project.id, task: { title: 'Step 2', type: 'bug', depends_on: ['a'] } },
          { op: 'create', project_id: project.id, task: { title: 'Grant', type: 'feature', allow_tasks: true } },
          { op: 'update', id: other.key, patch: { title: 'Renamed' } },
          { op: 'delete', id: other.key },
          { op: 'action', id: other.key, action: 'start' },
        ],
      },
      rr,
    );
    expect(res.status).toBe(200);
    const results = (res.body as unknown as { results: { ok: boolean; task?: Task; error?: { code: string } }[] })
      .results;
    expect(results.map((x) => x.ok)).toEqual([true, true, false, false, false, false]);
    expect(results[0]!.task).toMatchObject({ status: 'backlog', type: 'feature', priority: 1 });
    expect(results[1]!.task).toMatchObject({ status: 'backlog', type: 'bug', depends_on: [results[0]!.task!.id] });
    for (const x of results.slice(2)) expect(x.error?.code).toBe('forbidden');
    expect(mdb.repos.tasks.get(other.id)).toMatchObject({ title: 'Someone else', status: 'ready' });
  });

  it('a run cannot widen allow_tasks on an existing task; dev runs may file with it', async () => {
    const r = await add({ title: 'Audit', type: 'research' });
    const dev = run('dev');
    expect((await call('PATCH', `/tasks/${r.key}`, { allow_tasks: true }, dev)).status).toBe(403);
    expect((await add({ title: 'Audit 2', type: 'research', allow_tasks: true }, dev)).allow_tasks).toBe(true);
    // Dev runs file implementation tasks as before.
    expect((await add({ title: 'Impl' }, dev)).status).toBe('ready');
  });
});
