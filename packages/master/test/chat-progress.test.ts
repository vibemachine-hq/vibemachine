// Progress cards (task VM-1001): a controller or chat session posts a card following a job or run; the master answers
// it with the outcome when that ends and the session gets a finish message. The service with a fake delivery here
// (finish on the event, a job over already, project scoping, no owner answer, Retry of a job and of a run); the routes
// through the app (status for the card, Retry with the owner's rights). Real delivery: scenarios-chat-requests.e2e.
import type { ChatProgressStatus, ChatRequest, Job, Project, Run } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider } from '../src/git/index.js';
import { ChatProgress } from '../src/runs/chat-progress.js';
import { ChatRequests } from '../src/runs/chat-requests.js';
import type { OwnerCall } from '../src/runs/chat-owner-actions.js';
import { memoryDb } from './db.js';

let mdb: MasterDatabase;
let project: Project;

beforeEach(() => {
  mdb = memoryDb();
  project = mdb.repos.projects.create({ name: 'Prog', slug: 'prog' } as never) as Project;
});
afterEach(() => mdb.close());

function session(mode: string, status = 'running', projectId = project.id): Run {
  return mdb.repos.runs.create({
    project_id: projectId,
    mode,
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status,
  } as never) as Run;
}

function job(projectId: string | null = project.id, runsOn: 'master' | 'node' = 'master'): Job {
  return mdb.repos.jobs.create({
    kind: 'package_sync',
    scope: 'project',
    project_id: projectId,
    runs_on: runsOn,
    created_by: 'owner',
  });
}

const tick = () => new Promise((r) => setTimeout(r, 0));

describe('progress cards: the service (VM-1001)', () => {
  let delivered: { run: string; text: string; actor: string }[];
  let svc: ChatRequests;
  beforeEach(() => {
    delivered = [];
    svc = new ChatRequests({
      repos: mdb.repos,
      progress: new ChatProgress({ repos: mdb.repos }),
      deliver: async (run, _project, text, actor) => {
        delivered.push({ run: run.id, text, actor });
        return run;
      },
    });
  });

  it('follows a job: pending while it runs, answered with the outcome and a finish message when it ends', async () => {
    const chat = session('controller');
    const j = job();
    const grant = { kind: 'run' as const, run: chat.id, project: project.id };
    const req = svc.create(chat.id, { kind: 'progress', spec: { ref: { type: 'job', id: j.id } } }, grant, 'x');
    expect(req).toMatchObject({
      state: 'pending',
      spec: { title: 'Job package_sync', ref: { type: 'job', id: j.id } },
    });
    await tick();
    expect(svc.get(req.id, undefined).state).toBe('pending');

    // The card's view: status, progress, log tail, Stop applies.
    mdb.repos.jobs.update(j.id, { status: 'running', started_at: '2026-12-07T01:00:00.000Z' });
    mdb.repos.jobs.update(j.id, { progress: { percent: 40, message: 'nix profile' } });
    for (let i = 1; i <= 15; i++) mdb.repos.jobs.appendLog(j.id, 1, `line ${i}`);
    const status = svc.progressStatus(req.id, grant);
    expect(status).toMatchObject({
      status: 'running',
      ended: false,
      percent: 40,
      message: 'nix profile',
      can_stop: true,
      can_retry: false,
      open_path: `/jobs?job=${j.id}`,
    });
    expect(status.log).toHaveLength(12);
    expect(status.log.at(-1)).toBe('line 15');
    expect(status.log[0]).toBe('line 4');

    // The owner cannot answer it; another event changes nothing.
    await expect(svc.answer(req.id, { text: 'x' }, 'owner')).rejects.toThrow(/answered by the master/);
    svc.onEvent({ type: 'job.finished', data: { job: { id: '01M96Z00000000000000000000' } } });
    await tick();
    expect(delivered).toEqual([]);

    const ended = mdb.repos.jobs.update(j.id, {
      status: 'failed',
      error: 'nix: download failed',
      ended_at: '2026-12-07T01:02:05.000Z',
    })!;
    svc.onEvent({ type: 'job.finished', data: { job: ended } });
    await tick();
    const done = svc.get(req.id, undefined);
    expect(done).toMatchObject({
      state: 'answered',
      resolved_by: 'system',
      delivered_to: chat.id,
      summary: 'failed after 2m 5s: nix: download failed',
      answer: { ref: { type: 'job', id: j.id }, status: 'failed', ok: false, duration_s: 125, retries: 0 },
    });
    expect(delivered).toHaveLength(1);
    expect(delivered[0]!.text).toMatch(
      new RegExp(`^\\[chat request ${req.id} finished\\] Job package_sync → failed after 2m 5s`),
    );
    expect(delivered[0]!.text).toContain('"kind": "progress"');
    // Once: a repeated event does not send it again.
    svc.onEvent({ type: 'job.finished', data: { job: ended } });
    await tick();
    expect(delivered).toHaveLength(1);
  });

  it('a job that is over already is answered right away; the start sweep finishes missed ones', async () => {
    const chat = session('chat');
    const j = job();
    mdb.repos.jobs.update(j.id, { status: 'succeeded', ended_at: new Date().toISOString() });
    const grant = { kind: 'run' as const, run: chat.id, project: project.id };
    const req = svc.create(
      chat.id,
      { kind: 'progress', spec: { ref: { type: 'job', id: j.id }, title: 'Sync' } },
      grant,
      'x',
    );
    await tick();
    expect(svc.get(req.id, undefined)).toMatchObject({ state: 'answered', answer: { ok: true, status: 'succeeded' } });
    expect(delivered[0]!.text).toMatch(/finished\] Sync → succeeded/);

    // Missed while the master was down: a run that ended without an event.
    const dev = session('dev');
    const card = svc.create(chat.id, { kind: 'progress', spec: { ref: { type: 'run', id: dev.id } } }, grant, 'x');
    await tick();
    expect(svc.get(card.id, undefined)).toMatchObject({ state: 'pending', spec: { title: 'Run dev' } });
    mdb.repos.runs.update(dev.id, { status: 'stopped', reason: 'stopped by the owner' } as never);
    await svc.sweepProgress();
    expect(svc.get(card.id, undefined)).toMatchObject({
      state: 'answered',
      answer: { status: 'stopped', ok: false, error: 'stopped by the owner' },
    });
  });

  it("refuses another project's job or run, a missing one, and a set retries count", async () => {
    const chat = session('controller');
    const grant = { kind: 'run' as const, run: chat.id, project: project.id };
    const other = mdb.repos.projects.create({ name: 'Other', slug: 'other' } as never) as Project;
    const spec = (type: string, id: string) => ({ kind: 'progress' as const, spec: { ref: { type, id } } });
    expect(() => svc.create(chat.id, spec('job', job(other.id).id), grant, 'x')).toThrow(/not of this project/);
    expect(() => svc.create(chat.id, spec('job', job(null).id), grant, 'x')).toThrow(/not of this project/);
    expect(() => svc.create(chat.id, spec('run', session('dev', 'running', other.id).id), grant, 'x')).toThrow(
      /not of this project/,
    );
    expect(() => svc.create(chat.id, spec('job', '01M96Z00000000000000000000'), grant, 'x')).toThrow(/not found/);
    expect(() => svc.create(chat.id, spec('task', job().id), grant, 'x')).toThrow(/invalid progress request/);
    const forged = svc.create(
      chat.id,
      { kind: 'progress', spec: { ref: { type: 'job', id: job().id }, retries: 9 } },
      grant,
      'x',
    );
    expect(forged.spec).not.toHaveProperty('retries');
  });

  it("Retry with the owner's rights: the job again, or a new run like the ended one; the card follows it", async () => {
    const chat = session('controller');
    const grant = { kind: 'run' as const, run: chat.id, project: project.id };
    const j = job();
    const calls: { method: string; url: string; body?: unknown }[] = [];
    let next: Run | undefined;
    const ownerCall: OwnerCall = async (call) => {
      calls.push(call);
      if (call.url.endsWith('/retry')) {
        mdb.repos.jobs.update(j.id, { status: 'queued', ended_at: null, error: null });
        return { status: 202, body: {} };
      }
      next = session('dev', 'queued');
      return { status: 201, body: next };
    };
    const req = svc.create(chat.id, { kind: 'progress', spec: { ref: { type: 'job', id: j.id } } }, grant, 'x');
    await expect(svc.retry(req.id, 'owner', ownerCall)).rejects.toThrow(/only a finished card retries/);
    mdb.repos.jobs.update(j.id, { status: 'failed', error: 'boom', ended_at: new Date().toISOString() });
    svc.onEvent({ type: 'job.finished', data: { job: { id: j.id } } });
    await tick();
    expect(svc.progressStatus(req.id, grant)).toMatchObject({ can_retry: true, can_stop: false });
    const reopened = await svc.retry(req.id, 'owner', ownerCall);
    expect(calls[0]).toEqual({ method: 'POST', url: `/jobs/${j.id}/retry` });
    expect(reopened).toMatchObject({ state: 'pending', answer: null, spec: { ref: { id: j.id }, retries: 1 } });
    mdb.repos.jobs.update(j.id, { status: 'succeeded', ended_at: new Date().toISOString() });
    svc.onEvent({ type: 'job.finished', data: { job: { id: j.id } } });
    await tick();
    expect(svc.get(req.id, undefined).summary).toMatch(/^succeeded .*· retried 1×$/);
    expect(delivered).toHaveLength(2);
    await expect(svc.retry(req.id, 'owner', ownerCall)).rejects.toThrow(/only one that ended without success/);

    // A run: a new run with the same mode and task; the card follows the new one.
    const dev = mdb.repos.runs.create({
      project_id: project.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'failed',
      task_ids: ['01M96Z0000000000000000TASK'],
    } as never) as Run;
    mdb.repos.runs.update(dev.id, { reason: 'exit 1' } as never);
    const card = svc.create(chat.id, { kind: 'progress', spec: { ref: { type: 'run', id: dev.id } } }, grant, 'x');
    await tick();
    expect(svc.get(card.id, undefined).summary).toMatch(/^failed.*: exit 1$/);
    const followed = await svc.retry(card.id, 'owner', ownerCall);
    expect(calls[1]).toEqual({
      method: 'POST',
      url: `/projects/${project.id}/runs`,
      body: { mode: 'dev', task: '01M96Z0000000000000000TASK' },
    });
    expect(followed.spec).toMatchObject({ ref: { type: 'run', id: next!.id }, retries: 1, title: 'Run dev' });

    // A refused retry keeps the card answered and says why.
    const refusing: OwnerCall = async () => ({
      status: 409,
      body: { error: { code: 'conflict', message: 'no ready node', details: { reason: 'no_placement' } } },
    });
    mdb.repos.runs.update(next!.id, { status: 'lost', reason: 'node lost' } as never);
    svc.onEvent({ type: 'run.ended', data: { run: { id: next!.id } } });
    await tick();
    await expect(svc.retry(card.id, 'owner', refusing)).rejects.toThrow(/retry failed: no ready node/);
    expect(svc.get(card.id, undefined).state).toBe('answered');
  });
});

describe('progress cards: routes (VM-1001)', () => {
  let app: FastifyInstance;
  let tokens: TokenService;
  let owner: string;
  beforeEach(async () => {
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
  afterEach(async () => {
    await app.close();
  });

  async function call<T>(method: 'GET' | 'POST', url: string, payload: object | undefined, bearer: string) {
    const res = await app.inject({
      method,
      url: `/api/v1${url}`,
      headers: { authorization: `Bearer ${bearer}` },
      ...(payload ? { payload } : {}),
    });
    return { status: res.statusCode, body: res.json() as T };
  }

  it('the session posts a card and reads its status; the owner retries a failed job through the jobs API', async () => {
    const chat = session('chat');
    const token = tokens.create({ scope: `run:${chat.id}` }).secret;
    // On a node: the master's job worker leaves it alone.
    const j = job(project.id, 'node');
    mdb.repos.jobs.update(j.id, { status: 'running', started_at: new Date().toISOString() });
    const created = await call<ChatRequest>(
      'POST',
      `/runs/${chat.id}/chat-requests`,
      { kind: 'progress', spec: { ref: { type: 'job', id: j.id }, what: 'Installing **jq**' } },
      token,
    );
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const id = created.body.id;
    const status = await call<ChatProgressStatus>('GET', `/chat-requests/${id}/progress`, undefined, token);
    expect(status.status, JSON.stringify(status.body)).toBe(200);
    expect(status.body).toMatchObject({ label: 'package_sync', status: 'running', can_stop: true });
    // Answering is refused; only the owner retries.
    const answered = await call<{ error: { details: { reason: string } } }>(
      'POST',
      `/chat-requests/${id}/answer`,
      { answer: { text: 'x' } },
      owner,
    );
    expect(answered.body.error.details.reason).toBe('not_answerable');
    expect((await call('POST', `/chat-requests/${id}/retry`, undefined, token)).status).toBe(403);

    const early = await call<{ error: { details: { reason: string } } }>(
      'POST',
      `/chat-requests/${id}/retry`,
      undefined,
      owner,
    );
    expect(early.body.error.details.reason).toBe('not_retryable');

    // Stop on the card = the jobs API; its job.finished event answers the card (delivery to a chat without a node
    // fails here, logged; the answer is stored first).
    expect((await call('POST', `/jobs/${j.id}/cancel`, {}, owner)).status).toBe(200);
    let done: ChatRequest | undefined;
    for (let i = 0; i < 50 && done?.state !== 'answered'; i++) {
      await tick();
      done = (await call<ChatRequest>('GET', `/chat-requests/${id}`, undefined, owner)).body;
    }
    expect(done).toMatchObject({ state: 'answered', answer: { status: 'cancelled', ok: false } });
    const retried = await call<ChatRequest>('POST', `/chat-requests/${id}/retry`, undefined, owner);
    expect(retried.status, JSON.stringify(retried.body)).toBe(200);
    expect(retried.body).toMatchObject({ state: 'pending', spec: { ref: { id: j.id }, retries: 1 } });
    expect(mdb.repos.jobs.logs(j.id).some((l) => l.line.startsWith('retried by'))).toBe(true);
  });
});
