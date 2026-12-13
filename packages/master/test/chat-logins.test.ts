// Login cards (task VM-1005): a controller or chat session posts a card for an account sign-in; the owner starts it
// from the card (a Codex device login on a node, or a Claude setup-token), the card shows URL, code, node and status,
// and the session is told the account once it is confirmed. Fake nodes and setup-tokens here (no provider calls); the
// routes through the app.
import type { Account, ChatRequest, ChatRequestLoginSpec, Project, Run, SetupTokenFinish } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { HttpError } from '../src/errors.js';
import { FakeGitProvider } from '../src/git/index.js';
import { ChatLogins } from '../src/runs/chat-logins.js';
import { ChatRequests } from '../src/runs/chat-requests.js';
import { memoryDb } from './db.js';

let mdb: MasterDatabase;
let project: Project;

beforeEach(() => {
  mdb = memoryDb();
  project = mdb.repos.projects.create({ name: 'Login', slug: 'login' } as never) as Project;
});
afterEach(() => mdb.close());

function session(mode: string, status = 'running'): Run {
  return mdb.repos.runs.create({
    project_id: project.id,
    mode,
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status,
  } as never) as Run;
}

const CODE = 'paste-me-0123456789-abcdef';
const NODE = { id: '01M97Z000000000000000000N1', name: 'node-a' };

describe('login cards: the service (VM-1005)', () => {
  let delivered: { run: string; text: string; actor: string }[];
  let events: { type: string; summary: string; data?: unknown }[];
  let deviceLogins: { node: string; account: string }[];
  let setupStarts: { node?: string | undefined }[];
  let setupFinishes: { login: string; body: SetupTokenFinish }[];
  let cancelled: string[];
  let refuseCode: boolean;
  let svc: ChatRequests;
  let chat: Run;
  const grant = () => ({ kind: 'run' as const, run: chat.id, project: project.id });

  const load = (ref: string): Account => {
    const a = mdb.repos.accounts.get(ref) ?? mdb.repos.accounts.getByName(ref);
    if (!a) throw HttpError.notFound('account not found');
    return a;
  };

  beforeEach(() => {
    delivered = [];
    events = [];
    deviceLogins = [];
    setupStarts = [];
    setupFinishes = [];
    cancelled = [];
    refuseCode = false;
    let logins = 0;
    const logins_ = new ChatLogins({
      accounts: { load, exists: (name) => mdb.repos.accounts.getByName(name) !== undefined },
      nodes: {
        load: (ref: string) => {
          if (ref !== NODE.id && ref !== NODE.name) throw HttpError.notFound('node not found');
          return NODE as never;
        },
        accountLogin: async (node, account) => {
          deviceLogins.push({ node, account: account.name });
          return { url: 'https://auth.example.com/device', code: 'ABCD-1234', expires_at: '2099-01-01T00:00:00.000Z' };
        },
      },
      setupTokens: {
        start: async (body) => {
          setupStarts.push(body);
          logins++;
          return {
            login_id: `login-${logins}`,
            node_id: NODE.id,
            node_name: NODE.name,
            url: 'https://claude.example.com/oauth',
            expires_at: '2099-01-01T00:00:00.000Z',
          };
        },
        finish: async (login, body) => {
          setupFinishes.push({ login, body });
          if (refuseCode) throw new HttpError(400, 'bad_request', 'the CLI printed no token', { reason: 'bad_code' });
          return body.create
            ? mdb.repos.accounts.create({
                provider: 'claude',
                name: body.create.name,
                kind: 'subscription',
                secret: 'ACCOUNT_X',
              })
            : load(body.account!);
        },
        cancel: async (login) => {
          cancelled.push(login);
          return { ok: true as const };
        },
      },
      events: { publish: (e) => (events.push(e as never), undefined as never) },
    });
    svc = new ChatRequests({
      repos: mdb.repos,
      logins: logins_,
      events: { publish: (e) => (events.push(e as never), undefined as never) },
      deliver: async (run, _project, text, actor) => {
        delivered.push({ run: run.id, text, actor });
        return run;
      },
    });
    chat = session('controller');
    mdb.repos.accounts.create({ provider: 'codex', name: 'cx', kind: 'subscription' });
    mdb.repos.accounts.create({ provider: 'claude', name: 'cl', kind: 'subscription', secret: 'CL_TOKEN' });
  });

  it('checks the card: the account fits the flow, a new name is free, the node exists; session is the master’s', () => {
    const bad = (spec: Record<string, unknown>) => () => svc.create(chat.id, { kind: 'login', spec }, grant(), 'x');
    expect(bad({ flow: 'device' })).toThrow(/names its account/);
    expect(bad({ flow: 'device', account: 'cl' })).toThrow(/vault secret/);
    expect(bad({ flow: 'device', account: 'nope' })).toThrow(/account nope not found/);
    expect(bad({ flow: 'setup_token', account: 'cx' })).toThrow(/signs in Claude subscription/);
    expect(bad({ flow: 'setup_token' })).toThrow(/exactly one/);
    expect(bad({ flow: 'setup_token', create: { name: 'cl' } })).toThrow(/already exists/);
    expect(bad({ flow: 'device', account: 'cx', node: 'node-z' })).toThrow(/node node-z not found/);
    const req = svc.create(
      chat.id,
      {
        kind: 'login',
        spec: {
          flow: 'device',
          account: mdb.repos.accounts.getByName('cx')!.id,
          node: NODE.id,
          session: {
            state: 'waiting',
            node_id: 'x',
            node_name: 'x',
            account_id: null,
            url: 'https://evil.example.com',
            code: 'x',
            login_id: null,
            started_at: '2026-12-07T00:00:00.000Z',
            expires_at: '2099-01-01T00:00:00.000Z',
            error: null,
            attempts: 1,
          },
        },
      },
      grant(),
      'x',
    );
    // Names normalised; a session-supplied sign-in state is dropped.
    expect(req.spec).toEqual({ flow: 'device', account: 'cx', node: 'node-a' });
  });

  it('device login: the owner starts it, the card shows URL and code; a failure shows Start again; done answers', async () => {
    const req = svc.create(chat.id, { kind: 'login', spec: { flow: 'device', account: 'cx' } }, grant(), 'x');
    await expect(svc.startLogin(req.id, undefined, 'owner')).rejects.toMatchObject({
      details: { reason: 'node_required' },
    });
    const started = await svc.startLogin(req.id, 'node-a', 'owner');
    const s = (started.spec as ChatRequestLoginSpec).session!;
    expect(s).toMatchObject({
      state: 'waiting',
      node_name: 'node-a',
      url: 'https://auth.example.com/device',
      code: 'ABCD-1234',
      attempts: 1,
      account_id: mdb.repos.accounts.getByName('cx')!.id,
    });
    expect(deviceLogins).toEqual([{ node: NODE.id, account: 'cx' }]);
    expect(events.some((e) => e.type === 'account.login_started')).toBe(true);
    // Nobody types a code into a device card: the provider page confirms it.
    await expect(svc.answer(req.id, { code: 'x' }, 'owner')).rejects.toMatchObject({
      details: { reason: 'not_answerable' },
    });

    // Another account's or node's report changes nothing; this one's failure shows on the card.
    await svc.loginDone('other-node', { account_id: s.account_id!, ok: true });
    await svc.loginDone(NODE.id, { account_id: 'other', ok: true });
    expect(svc.get(req.id, undefined).state).toBe('pending');
    await svc.loginDone(NODE.id, { account_id: s.account_id!, ok: false, error: 'code expired' });
    const failed = svc.get(req.id, undefined);
    expect(failed.state).toBe('pending');
    expect((failed.spec as ChatRequestLoginSpec).session).toMatchObject({ state: 'failed', error: 'code expired' });
    expect(delivered).toEqual([]);

    const again = await svc.startLogin(req.id, undefined, 'owner');
    expect((again.spec as ChatRequestLoginSpec).session).toMatchObject({ state: 'waiting', attempts: 2 });
    await svc.loginDone(NODE.id, { account_id: s.account_id!, ok: true });
    const done = svc.get(req.id, undefined);
    expect(done).toMatchObject({ state: 'answered', summary: 'cx signed in on node-a', delivered_to: chat.id });
    expect(done.answer).toEqual({
      flow: 'device',
      ok: true,
      account: 'cx',
      account_id: s.account_id,
      node_id: NODE.id,
      node_name: 'node-a',
    });
    expect(delivered).toHaveLength(1);
    expect(delivered[0]!.text).toMatch(
      /^\[chat request \S+ answered\] Sign in cx \(device login\) → cx signed in on node-a/,
    );
  });

  it('setup-token: the pasted code goes to the node and never into the transcript, the request or an event', async () => {
    const req = svc.create(
      chat.id,
      { kind: 'login', spec: { flow: 'setup_token', create: { name: 'claude-2', priority: 3 }, what: 'For reviews' } },
      grant(),
      'x',
    );
    await expect(svc.answer(req.id, { code: CODE }, 'owner')).rejects.toMatchObject({
      details: { reason: 'not_started' },
    });
    const started = await svc.startLogin(req.id, undefined, 'owner');
    expect((started.spec as ChatRequestLoginSpec).session).toMatchObject({
      state: 'waiting',
      url: 'https://claude.example.com/oauth',
      code: null,
      login_id: 'login-1',
    });
    expect(setupStarts).toEqual([{}]);

    // A refused code: the node ended the login, the card says why.
    refuseCode = true;
    await expect(svc.answer(req.id, { code: CODE }, 'owner')).rejects.toThrow(/no token/);
    expect((svc.get(req.id, undefined).spec as ChatRequestLoginSpec).session).toMatchObject({
      state: 'failed',
      error: 'the CLI printed no token',
    });
    await expect(svc.answer(req.id, { code: CODE }, 'owner')).rejects.toMatchObject({
      details: { reason: 'not_started' },
    });

    refuseCode = false;
    await svc.startLogin(req.id, 'node-a', 'owner');
    expect(setupStarts.at(-1)).toEqual({ node: 'node-a' });
    const done = await svc.answer(req.id, { code: `  ${CODE}  ` }, 'owner');
    expect(setupFinishes.at(-1)).toEqual({
      login: 'login-2',
      body: { code: CODE, create: { name: 'claude-2', priority: 3 } },
    });
    expect(done).toMatchObject({
      state: 'answered',
      summary: 'claude-2 created and signed in (setup-token on node-a)',
      answer: { flow: 'setup_token', ok: true, account: 'claude-2', created: true, node_name: 'node-a' },
    });
    const everything = JSON.stringify([svc.list(chat.id, undefined), delivered, events]);
    expect(everything).not.toContain(CODE);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]!.text).toContain('claude-2 created and signed in');
  });

  it('re-login of an existing Claude account; dismissing or restarting stops a waiting setup-token', async () => {
    const req = svc.create(chat.id, { kind: 'login', spec: { flow: 'setup_token', account: 'cl' } }, grant(), 'x');
    await svc.startLogin(req.id, undefined, 'owner');
    // Start again stops the first login on its node.
    await svc.startLogin(req.id, undefined, 'owner');
    expect(cancelled).toEqual(['login-1']);
    const done = await svc.answer(req.id, { code: CODE }, 'owner');
    expect(setupFinishes.at(-1)!.body).toEqual({ code: CODE, account: 'cl' });
    expect(done.summary).toBe('cl signed in again (setup-token on node-a)');

    const other = svc.create(chat.id, { kind: 'login', spec: { flow: 'setup_token', account: 'cl' } }, grant(), 'x');
    await svc.startLogin(other.id, undefined, 'owner');
    const dismissed = await svc.cancel(other.id, undefined, undefined, 'owner');
    expect(dismissed.state).toBe('cancelled');
    expect(cancelled).toEqual(['login-1', 'login-3']);
  });

  it('survives a restart: the card stays, a cut-off sign-in shows Start again', async () => {
    const req = svc.create(
      chat.id,
      { kind: 'login', spec: { flow: 'device', account: 'cx', node: 'node-a' } },
      grant(),
      'x',
    );
    const untouched = svc.create(
      chat.id,
      { kind: 'login', spec: { flow: 'setup_token', account: 'cl' } },
      grant(),
      'x',
    );
    await svc.startLogin(req.id, undefined, 'owner');
    // A new service over the same database (the master restarted).
    const after = new ChatRequests({ repos: mdb.repos, deliver: async (run) => run });
    after.sweepLogins();
    const card = after.get(req.id, undefined);
    expect(card.state).toBe('pending');
    expect((card.spec as ChatRequestLoginSpec).session).toMatchObject({
      state: 'failed',
      error: 'the master restarted during the login; start it again',
    });
    expect((after.get(untouched.id, undefined).spec as ChatRequestLoginSpec).session).toBeUndefined();
  });
});

describe('login cards: routes (VM-1005)', () => {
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

  it('the session posts a card; only the owner starts the sign-in', async () => {
    mdb.repos.accounts.create({ provider: 'codex', name: 'cx', kind: 'subscription' });
    const chat = session('controller');
    const token = tokens.create({ scope: `run:${chat.id}` }).secret;
    const created = await call<ChatRequest>(
      'POST',
      `/runs/${chat.id}/chat-requests`,
      { kind: 'login', spec: { flow: 'device', account: 'cx', what: 'Codex for reviews' } },
      token,
    );
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body).toMatchObject({ kind: 'login', state: 'pending', spec: { flow: 'device', account: 'cx' } });
    const id = created.body.id;
    // The session's refused start is the owner's flow, not an owner_action card (VM-1835).
    const refused = await call<{ error: { details: { owner_action?: boolean } } }>(
      'POST',
      `/chat-requests/${id}/login`,
      {},
      token,
    );
    expect(refused.status).toBe(403);
    expect(refused.body.error.details.owner_action).toBe(false);
    const start = await call<{ error: { details: { reason: string } } }>(
      'POST',
      `/chat-requests/${id}/login`,
      {},
      owner,
    );
    expect(start.status).toBe(400);
    expect(start.body.error.details.reason).toBe('node_required');
    const listed = await call<{ items: ChatRequest[] }>('GET', `/runs/${chat.id}/chat-requests`, undefined, token);
    expect(listed.body.items.map((r) => r.kind)).toEqual(['login']);
  });
});
