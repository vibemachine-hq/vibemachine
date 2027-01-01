// Chat requests (task VM-994): a controller or chat session sends a structured request into its chat; the owner's
// answer reaches the session as a message. Routes and access here (run tokens: their own run, controllers: their
// project's controller sessions); the service with a fake delivery for answers, dismissals, expiry and ended chats.
// The real delivery (a running and a sleeping session) is in scenarios-chat-requests.e2e.test.ts.
import { parseChatRequestMessage, type ChatRequest, type Project, type Run } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { HttpError } from '../src/errors.js';
import { FakeGitProvider } from '../src/git/index.js';
import { ChatRequests, type ChatRequestLink } from '../src/runs/chat-requests.js';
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
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens,
    git: new FakeGitProvider(),
  });
  project = (await call<Project>('POST', '/projects', { name: 'Req', slug: 'req' }, owner)).body;
});
afterEach(async () => {
  await app.close();
  mdb.close();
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

const TEXT = { kind: 'text', spec: { title: 'Which region?', options: ['eu-west', 'us-east'] } } as const;

describe('chat requests: routes and access (task VM-994)', () => {
  it('a chat session sends a request for its own run, lists and reads it, and withdraws it', async () => {
    const chat = session('chat');
    const token = tokens.create({ scope: `run:${chat.id}` }).secret;
    const created = await call<ChatRequest>('POST', `/runs/${chat.id}/chat-requests`, TEXT, token);
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body).toMatchObject({
      run_id: chat.id,
      project_id: project.id,
      kind: 'text',
      state: 'pending',
      answer: null,
      created_by: `run:${chat.id}`,
    });
    // Seven days by default.
    const ttl = Date.parse(created.body.expires_at) - Date.parse(created.body.created_at);
    expect(Math.round(ttl / 3600_000)).toBe(7 * 24);
    const id = created.body.id;
    expect(
      (await call<{ items: ChatRequest[] }>('GET', `/runs/${chat.id}/chat-requests`, undefined, owner)).body.items,
    ).toHaveLength(1);
    expect((await call<ChatRequest>('GET', `/chat-requests/${id}`, undefined, token)).body.state).toBe('pending');
    const pending = await call<{ items: ChatRequest[] }>(
      'GET',
      `/runs/${chat.id}/chat-requests?state=answered`,
      undefined,
      token,
    );
    expect(pending.body.items).toEqual([]);
    // The session withdraws it: no message to itself.
    const cancelled = await call<ChatRequest>('POST', `/chat-requests/${id}/cancel`, {}, token);
    expect(cancelled.body).toMatchObject({
      state: 'cancelled',
      summary: 'withdrawn by the session',
      delivered_to: null,
    });
    const again = await call<{ error: { details: { reason: string } } }>(
      'POST',
      `/chat-requests/${id}/cancel`,
      {},
      token,
    );
    expect(again.status).toBe(409);
    expect(again.body.error.details.reason).toBe('not_pending');
  });

  it("refuses other runs' requests, non-interactive runs, bad specs and answers from sessions", async () => {
    const chat = session('chat');
    const other = session('chat');
    const dev = session('dev');
    const otherToken = tokens.create({ scope: `run:${other.id}` }).secret;
    expect((await call('POST', `/runs/${chat.id}/chat-requests`, TEXT, otherToken)).status).toBe(403);
    const devToken = tokens.create({ scope: `run:${dev.id}` }).secret;
    const refused = await call<{ error: { details: { reason: string } } }>(
      'POST',
      `/runs/${dev.id}/chat-requests`,
      TEXT,
      devToken,
    );
    expect(refused.status).toBe(409);
    expect(refused.body.error.details.reason).toBe('not_interactive');
    const token = tokens.create({ scope: `run:${chat.id}` }).secret;
    const bad = await call<{ message: string }>(
      'POST',
      `/runs/${chat.id}/chat-requests`,
      { kind: 'text', spec: { title: 'x', extra: 1 } },
      token,
    );
    expect(bad.status).toBe(400);
    const made = (await call<ChatRequest>('POST', `/runs/${chat.id}/chat-requests`, TEXT, token)).body;
    expect((await call('GET', `/chat-requests/${made.id}`, undefined, otherToken)).status).toBe(403);
    // Only the owner answers.
    expect((await call('POST', `/chat-requests/${made.id}/answer`, { answer: { text: 'eu' } }, token)).status).toBe(
      403,
    );
  });

  it("a project controller's token reaches its controller sessions, not another project's", async () => {
    const ctl = session('controller');
    const token = tokens.create({ scope: `controller:${project.id}` }).secret;
    expect((await call('POST', `/runs/${ctl.id}/chat-requests`, TEXT, token)).status).toBe(201);
    const other = (await call<Project>('POST', '/projects', { name: 'Other', slug: 'other' }, owner)).body;
    const foreign = session('controller', 'running', other.id);
    expect((await call('POST', `/runs/${foreign.id}/chat-requests`, TEXT, token)).status).toBe(403);
  });
});

describe('chat requests: answers and their delivery (task VM-994)', () => {
  let delivered: { run: string; text: string; actor: string; link?: ChatRequestLink | undefined }[];
  let clock: number;
  let failNext: boolean;
  let svc: ChatRequests;
  beforeEach(() => {
    delivered = [];
    clock = Date.parse('2026-12-06T12:00:00Z');
    failNext = false;
    svc = new ChatRequests({
      repos: mdb.repos,
      now: () => clock,
      deliver: async (run, _project, text, actor, _attachments, link) => {
        if (failNext) throw new HttpError(503, 'unavailable', 'node unreachable');
        delivered.push({ run: run.id, text, actor, link });
        // An ended controller session's answer goes into the current one (RunService.sendAnswer).
        const live = mdb.repos.runs.list({ project_id: run.project_id, mode: 'controller', status: 'running' });
        return run.status === 'lost' ? (live[0] as Run) : run;
      },
    });
  });

  it('an answer goes to the session as a summary line plus JSON, once', async () => {
    const chat = session('chat', 'idle');
    const req = svc.create(chat.id, TEXT, { kind: 'run', run: chat.id, project: project.id }, `run:${chat.id}`);
    // A failed delivery leaves it answerable.
    failNext = true;
    await expect(svc.answer(req.id, { text: 'eu-west' }, 'owner')).rejects.toThrow('node unreachable');
    expect(svc.get(req.id, undefined).state).toBe('pending');
    failNext = false;
    await expect(svc.answer(req.id, { text: '' }, 'owner')).rejects.toThrow(/invalid answer/);
    const done = await svc.answer(req.id, { text: 'eu-west' }, 'owner');
    expect(done).toMatchObject({
      state: 'answered',
      answer: { text: 'eu-west' },
      summary: 'eu-west',
      delivered_to: chat.id,
    });
    expect(delivered).toHaveLength(1);
    expect(delivered[0]!.text.split('\n')[0]).toBe(`[chat request ${req.id} answered] Which region? → eu-west`);
    expect(delivered[0]!.text).toContain('"answer": {\n    "text": "eu-west"\n  }');
    // The input is linked to its request by data, so the chat shows an answer row (VM-1150).
    expect(delivered[0]!.link).toEqual({ chat_request_id: req.id, chat_request_kind: 'text' });
    await expect(svc.answer(req.id, { text: 'again' }, 'owner')).rejects.toMatchObject({ statusCode: 409 });
  });

  it("the owner's note goes with the answer: stored in it and delivered (task VM-1417)", async () => {
    const chat = session('chat', 'idle');
    const req = svc.create(chat.id, TEXT, undefined, `run:${chat.id}`);
    const done = await svc.answer(req.id, { text: 'eu-west' }, 'owner', { note: '  and keep the old bucket  ' });
    expect(done).toMatchObject({ answer: { text: 'eu-west', note: 'and keep the old bucket' }, summary: 'eu-west' });
    const text = delivered[0]!.text;
    expect(text.split('\n')[0]).toBe(
      `[chat request ${req.id} answered] Which region? → eu-west · owner's note: and keep the old bucket`,
    );
    expect(parseChatRequestMessage(text)?.answer).toEqual({ text: 'eu-west', note: 'and keep the old bucket' });
  });

  it('the answer route takes the note; an empty or too long one is refused (task VM-1417)', async () => {
    const chat = session('chat', 'idle');
    const token = tokens.create({ scope: `run:${chat.id}` }).secret;
    const made = (await call<ChatRequest>('POST', `/runs/${chat.id}/chat-requests`, TEXT, token)).body;
    expect(
      (await call('POST', `/chat-requests/${made.id}/answer`, { answer: { text: 'eu' }, note: '' }, owner)).status,
    ).toBe(400);
    expect(
      (
        await call(
          'POST',
          `/chat-requests/${made.id}/answer`,
          { answer: { text: 'eu' }, note: 'x'.repeat(4001) },
          owner,
        )
      ).status,
    ).toBe(400);
  });

  it('the owner dismissing a request tells the session', async () => {
    const ctl = session('controller');
    const req = svc.create(ctl.id, TEXT, undefined, 'owner');
    const done = await svc.cancel(req.id, 'not now', undefined, 'owner');
    expect(done).toMatchObject({ state: 'cancelled', summary: 'not now', delivered_to: ctl.id });
    expect(delivered[0]!.text).toBe(
      `[chat request ${req.id} dismissed] Which region? — the owner dismissed it: not now`,
    );
  });

  it('expires unanswered, and a chat that ended cancels its requests; a refreshed controller keeps them', async () => {
    const chat = session('chat');
    const short = svc.create(chat.id, { ...TEXT, expires_in_s: 60 }, undefined, 'owner');
    const long = svc.create(chat.id, TEXT, undefined, 'owner');
    clock += 61_000;
    expect(svc.get(short.id, undefined)).toMatchObject({ state: 'expired', summary: 'expired unanswered' });
    mdb.repos.runs.update(chat.id, { status: 'stopped' } as never);
    expect(svc.list(chat.id, undefined).items.map((r) => r.state)).toEqual(['expired', 'cancelled']);
    expect(svc.get(long.id, undefined).summary).toBe('the chat ended');
    const ctl = session('controller');
    const kept = svc.create(ctl.id, TEXT, undefined, 'owner');
    mdb.repos.runs.update(ctl.id, { status: 'stopped' } as never);
    expect(svc.get(kept.id, undefined).state).toBe('pending');
  });

  it("a lost controller session's pending requests wait in the project's next session and carry what was asked (VM-1265)", async () => {
    const lost = session('controller');
    const asked = svc.create(lost.id, TEXT, undefined, 'owner');
    const other = svc.create(lost.id, { kind: 'text', spec: { title: 'Which name?' } }, undefined, 'owner');
    mdb.repos.runs.update(lost.id, { status: 'lost' } as never);
    // Still pending: answerable into the current session.
    expect(svc.get(asked.id, undefined).state).toBe('pending');
    const next = session('controller');
    const listed = svc.list(next.id, undefined).items;
    expect(listed.map((r) => r.id)).toEqual([asked.id, other.id]);
    expect(listed.map((r) => r.run_id)).toEqual([lost.id, lost.id]);
    // Another project's controller gets none of them.
    const elsewhere = (await call<Project>('POST', '/projects', { name: 'Other', slug: 'other' }, owner)).body;
    expect(svc.list(session('controller', 'running', elsewhere.id).id, undefined).items).toEqual([]);
    // A live (not ended) other controller session keeps its own requests.
    const live = session('controller', 'idle');
    const own = svc.create(live.id, TEXT, undefined, 'owner');
    expect(svc.list(next.id, undefined).items.map((r) => r.id)).not.toContain(own.id);
    // The answer tells the session that receives it what the earlier one asked.
    await svc.answer(asked.id, { text: 'eu-west' }, 'owner');
    const msg = delivered.at(-1)!.text;
    expect(msg.split('\n')[0]).toBe(`[chat request ${asked.id} answered] Which region? → eu-west`);
    expect(msg).toContain(`An earlier controller session (${lost.id}) asked this before it ended`);
    expect(msg).toContain('"options": [\n    "eu-west",');
    // The answer row still reads the answer, not the carried request (VM-1150).
    expect(parseChatRequestMessage(msg)?.answer).toEqual({ text: 'eu-west' });
    // A live session's own answer has no such note.
    await svc.answer(own.id, { text: 'eu-west' }, 'owner');
    expect(delivered.at(-1)!.text).not.toContain('earlier controller session');
    expect(svc.list(next.id, undefined, 'pending').items.map((r) => r.id)).toEqual([other.id]);
    // The answered one is listed where its answer went, so that chat shows it on the widget (VM-3158).
    expect(svc.list(next.id, undefined).items.map((r) => r.id)).toEqual([asked.id, other.id]);
  });
});
