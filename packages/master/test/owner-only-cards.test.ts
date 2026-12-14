// Every owner-only refusal of a controller or chat session becomes an owner_action card (task VM-1767): config keys
// and fields a handler refuses name the exact call like route-level refusals, the master files the card in the
// session's chat (the call, the session's why, a diff) — over the API (the CLI) and vibem-mcp alike — and names it in
// the 403. One card per call; Apply makes the call once as the owner, Reject returns the reason. Credentials, secret
// values, logins, tokens and danger switches never become cards.
import { CALL_CONTEXT_HEADER, encodeCallContext, type ChatRequest, type Run } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { withOwnerOnlyCall } from '../src/auth/owner-only-call.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { HttpError } from '../src/errors.js';
import type { Principal } from '../src/auth/routes.js';
import { ChatOwnerActions, type OwnerCall } from '../src/runs/chat-owner-actions.js';
import { ChatRequests } from '../src/runs/chat-requests.js';
import { OwnerOnlyCards, refusedCallDiff } from '../src/runs/owner-only-cards.js';
import { memoryDb } from './db.js';

let db: MasterDatabase;
let app: FastifyInstance;
let tokens: TokenService;
let owner: string;

beforeAll(async () => {
  db = memoryDb();
  tokens = new TokenService({ repos: db.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  app = await buildApp({ env: loadEnv({ VIBEM_ROLE: 'master' }), logger: pino({ level: 'silent' }), db, tokens });
});
afterAll(async () => {
  await app.close();
  db.close();
});

type ErrorBody = { error: { code: string; message: string; details?: Record<string, unknown> } };

async function call<T = ErrorBody>(
  method: string,
  url: string,
  token: string,
  payload?: object,
  headers: Record<string, string> = {},
) {
  const res = await app.inject({
    method: method as never,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${token}`, ...headers },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as T };
}

/** A live session of `mode` in a fresh project, with the token the master gives it (controllers: `run <id>`). */
function session(slug: string, mode: 'controller' | 'chat' | 'dev' = 'controller') {
  const project = db.repos.projects.create({ slug, name: slug });
  const run = db.repos.runs.create({
    project_id: project.id,
    mode,
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
  } as never) as Run;
  const scope = mode === 'controller' ? `controller:${project.id}` : `run:${run.id}`;
  return { project, run, token: tokens.create({ scope, name: `run ${run.id}` }).secret };
}

const why = (text: string, command?: string) => ({
  [CALL_CONTEXT_HEADER]: encodeCallContext({ why: text, ...(command ? { command, title: 'config set' } : {}) })!,
});

const cards = (run: Run) => db.repos.chatRequests.listByRun(run.id).filter((r) => r.kind === 'owner_action');

describe('owner-only refusals become owner_action cards (VM-1767)', () => {
  it('a controller setting workflow.max_dev_runs (CLI): one card with the exact call, the why and a diff', async () => {
    const { run, token } = session('cards-cli');
    const body = { workflow: { max_dev_runs: 4 } };
    const headers = why(
      'the owner asked for 4 parallel dev runs',
      'vibem config set workflow.max_dev_runs 4 -p cards-cli',
    );
    const res = await call('PATCH', '/projects/cards-cli/config', token, body, headers);
    expect(res.status).toBe(403);
    expect(res.body.error.message).toMatch(/^only the owner can change workflow\.max_dev_runs; the owner was asked/);
    const [card] = cards(run);
    expect(res.body.error.details).toMatchObject({
      paths: ['workflow.max_dev_runs'],
      reason: 'owner_only',
      operation: 'patchProjectConfig',
      method: 'PATCH',
      path: '/projects/cards-cli/config',
      body,
      owner_action: true,
      owner_action_request: card!.id,
    });
    expect(card).toMatchObject({
      state: 'pending',
      spec: {
        title: 'config set: PATCH /projects/cards-cli/config',
        method: 'PATCH',
        path: '/projects/cards-cli/config',
        body,
        what: '`vibem config set workflow.max_dev_runs 4 -p cards-cli` (patchProjectConfig, owner only)',
        why: 'the owner asked for 4 parallel dev runs',
        diff: '- workflow.max_dev_runs: (not set)\n+ workflow.max_dev_runs: 4',
      },
    });
    // The same call again (a retry): the same card, not a second one.
    const again = await call('PATCH', '/projects/cards-cli/config', token, body, headers);
    expect(again.body.error.details).toMatchObject({ owner_action_request: card!.id });
    expect(cards(run)).toHaveLength(1);
  });

  it('Apply makes the call once as the owner and answers the session with its result', async () => {
    const { project, run, token } = session('cards-apply');
    db.repos.projects.update(project.id, { config_overrides: { workflow: { max_dev_runs: 2 } } } as never);
    const res = await call('PATCH', '/projects/cards-apply/config', token, { workflow: { max_dev_runs: 3 } });
    const id = res.body.error.details!.owner_action_request as string;
    expect(cards(run)[0]!.spec).toMatchObject({
      diff: '- workflow.max_dev_runs: 2\n+ workflow.max_dev_runs: 3',
      why: expect.stringContaining('no reason was given'),
    });
    const applied = await call<ChatRequest>('POST', `/chat-requests/${id}/answer`, owner, {
      answer: { decision: 'apply' },
    });
    expect(applied.status, JSON.stringify(applied.body)).toBe(200);
    expect(applied.body).toMatchObject({
      state: 'answered',
      summary: 'applied: PATCH /projects/cards-apply/config → 200',
      answer: { decision: 'applied', status: 200 },
    });
    expect(db.repos.projects.get(project.id)!.config_overrides).toMatchObject({ workflow: { max_dev_runs: 3 } });
    // Once: a second Apply is refused, and the session reads the result on its card.
    const twice = await call('POST', `/chat-requests/${id}/answer`, owner, { answer: { decision: 'apply' } });
    expect(twice.status).toBe(409);
    const seen = await call<ChatRequest>('GET', `/chat-requests/${id}`, token);
    expect(seen.body.answer).toMatchObject({ decision: 'applied', status: 200 });
  });

  it('Apply runs the call once and delivers its result to the session; Reject delivers the reason', async () => {
    // The card filer over a chat with a reachable session (a fake delivery) and the owner's API access (a fake call).
    const delivered: string[] = [];
    const requests = new ChatRequests({
      repos: db.repos,
      ownerActions: new ChatOwnerActions(),
      deliver: async (run, _project, text) => {
        delivered.push(text);
        return run;
      },
    });
    const filer = new OwnerOnlyCards({ repos: db.repos, requests });
    const { run } = session('cards-deliver');
    const principal = {
      via: 'token',
      scope: `controller:${run.project_id}`,
      grant: { kind: 'controller', project: run.project_id },
      token: { name: `run ${run.id}` },
    } as unknown as Principal;
    const refused = (devRuns: number) => ({
      operation: 'patchProjectConfig',
      method: 'PATCH',
      path: '/projects/cards-deliver/config',
      body: { workflow: { max_dev_runs: devRuns } },
      owner_action: true,
      paths: ['workflow.max_dev_runs'],
    });
    const calls: unknown[] = [];
    const ownerCall: OwnerCall = async (c) => {
      calls.push(c);
      return { status: 200, body: { workflow: { max_dev_runs: 4 } } };
    };
    const apply = filer.offer(principal, refused(4), { why: 'more parallel work' })!;
    expect(filer.offer(principal, refused(4))!.id).toBe(apply.id); // one card per call
    const applied = await requests.answer(apply.id, { decision: 'apply' }, 'owner', { ownerCall });
    expect(applied.answer).toMatchObject({ decision: 'applied', status: 200 });
    await expect(requests.answer(apply.id, { decision: 'apply' }, 'owner', { ownerCall })).rejects.toThrow();
    expect(calls).toEqual([
      { method: 'PATCH', url: '/projects/cards-deliver/config', body: { workflow: { max_dev_runs: 4 } } },
    ]);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toContain(apply.id);
    expect(delivered[0]).toContain('"decision": "applied"');

    const reject = filer.offer(principal, refused(6))!;
    expect(reject.id).not.toBe(apply.id);
    const rejected = await requests.answer(reject.id, { decision: 'reject', reason: 'not on this node' }, 'owner', {
      ownerCall,
    });
    expect(rejected.answer).toEqual({ decision: 'rejected', reason: 'not on this node' });
    expect(calls).toHaveLength(1);
    expect(delivered[1]).toContain(reject.id);
    expect(delivered[1]).toContain('not on this node');
  });

  it('a route-level refusal is filed too; vibem-mcp passes the tool’s why', async () => {
    const { run, token } = session('cards-mcp');
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/vibem-mcp',
      headers: { authorization: `Bearer ${token}`, accept: 'application/json, text/event-stream' },
      payload: {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'patch_project_config',
          arguments: {
            id: 'cards-mcp',
            body: { security: { secret_scan_allow: ['fixtures/a.json'] } },
            why: 'a fixture is a false positive',
          },
        },
      },
    });
    const out = res.json() as { result: { isError?: boolean; content: { text: string }[] } };
    expect(out.result.isError, JSON.stringify(out)).toBe(true);
    const [card] = cards(run);
    expect(out.result.content[0]!.text).toContain(`owner_action ${card!.id}`);
    expect(card!.spec).toMatchObject({
      title: 'patch_project_config: PATCH /projects/cards-mcp/config',
      method: 'PATCH',
      body: { security: { secret_scan_allow: ['fixtures/a.json'] } },
      why: 'a fixture is a false positive',
      diff: '- security.secret_scan_allow: (not set)\n+ security.secret_scan_allow: ["fixtures/a.json"]',
    });
    // Owner-only routes are filed as well (here: creating a project).
    const made = await call('POST', '/projects', token, { slug: 'cards-new', name: 'New' }, why('a new project'));
    expect(made.body.error.details).toMatchObject({ reason: 'owner_only', operation: 'createProject' });
    expect(cards(run).map((c) => (c.spec as { path: string }).path)).toEqual([
      '/projects/cards-mcp/config',
      '/projects',
    ]);
  });

  it('secrets, tokens, logins and danger switches never become cards; nor calls outside a session', async () => {
    const { run, token } = session('cards-excluded');
    const refused = [
      await call('PATCH', '/projects/cards-excluded/config', token, {
        permissions_presets: { allow_all: '2099-01-01T00:00:00.000Z' },
      }),
      await call('PATCH', '/config', token, {
        permissions_presets: { allow_security_changes: '2099-01-01T00:00:00.000Z' },
      }),
      await call('POST', '/secrets', token, { name: 'GH', value: 'not-a-real-value-123' }),
      await call('POST', '/tokens', token, { scope: 'owner' }),
      await call('POST', '/accounts/acc1/login', token, {}),
      await call('POST', '/config/danger', token, { switch: 'allow_all', on: true }),
    ];
    for (const r of refused) {
      expect(r.status, JSON.stringify(r.body)).toBeGreaterThanOrEqual(400);
      expect(r.body.error.details?.owner_action_request).toBeUndefined();
    }
    expect(cards(run)).toEqual([]);
    // A dev run and an owner-made controller token (no session) keep the plain 403 with the call.
    const dev = session('cards-dev', 'dev');
    const fromDev = await call('POST', '/projects', dev.token, { slug: 'x-dev', name: 'X' });
    expect(fromDev.body.error.details).toMatchObject({ reason: 'owner_only', owner_action: true });
    expect(fromDev.body.error.details).not.toHaveProperty('owner_action_request');
    const plain = tokens.create({ scope: `controller:${dev.project.id}` }).secret;
    const fromPlain = await call('PATCH', '/projects/cards-dev/config', plain, { workflow: { max_dev_runs: 5 } });
    expect(fromPlain.body.error.details).toMatchObject({ reason: 'owner_only', owner_action: true });
    expect(fromPlain.body.error.details).not.toHaveProperty('owner_action_request');
    expect(db.repos.chatRequests.listByRun(dev.run.id)).toEqual([]);
  });

  it('refused credential fields and danger switches are named but not offerable', () => {
    const credential = withOwnerOnlyCall(
      new HttpError(403, 'forbidden', 'only the owner can change url, token_secret', {
        fields: ['url', 'token_secret'],
      }),
      'patchGitProvider',
      'PATCH',
      '/api/v1/git/providers/main',
      { url: 'https://gitea.example.com', token_secret: 'GITEA_TOKEN' },
    ) as HttpError;
    expect(credential.details).toMatchObject({
      fields: ['url', 'token_secret'],
      reason: 'owner_only',
      owner_action: false,
    });
    // A credential field without a secret value in the body (a vault ref) is still not offerable.
    const ref = withOwnerOnlyCall(
      new HttpError(403, 'forbidden', 'only the owner can change auth', { fields: ['auth'] }),
      'patchIntegration',
      'PATCH',
      '/api/v1/integrations/ntfy',
      { auth: { ref: 'NTFY' } },
    ) as HttpError;
    expect(ref.details).toMatchObject({ owner_action: false, why: expect.stringContaining('credentials') });
    const plain = withOwnerOnlyCall(
      new HttpError(403, 'forbidden', 'only the owner can change run_modes', { fields: ['run_modes'] }),
      'patchIntegration',
      'PATCH',
      '/api/v1/integrations/ai1',
      { run_modes: ['dev'] },
    ) as HttpError;
    expect(plain.details).toMatchObject({
      owner_action: true,
      path: '/integrations/ai1',
      body: { run_modes: ['dev'] },
    });
    const danger = withOwnerOnlyCall(
      new HttpError(403, 'forbidden', 'only the owner can change permissions_presets.allow_all', {
        paths: ['permissions_presets.allow_all'],
      }),
      'patchConfig',
      'PATCH',
      '/api/v1/config',
      { permissions_presets: { allow_all: '2099-01-01T00:00:00.000Z' } },
    ) as HttpError;
    expect(danger.details).toMatchObject({ owner_action: false, owner_page: expect.stringContaining('danger') });
    // Other errors pass through untouched.
    const other = HttpError.conflict('busy');
    expect(withOwnerOnlyCall(other, 'patchConfig', 'PATCH', '/api/v1/config', {})).toBe(other);
  });

  it('diffs: a config patch shows stored → proposed per refused key; other calls their fields', () => {
    const stored = (k: string) => (k === 'mirrors.enabled' ? true : undefined);
    expect(
      refusedCallDiff(
        {
          operation: 'patchConfig',
          method: 'PATCH',
          path: '/config',
          body: { mirrors: { enabled: false } },
          owner_action: true,
          paths: ['mirrors.enabled'],
        },
        stored,
      ),
    ).toBe('- mirrors.enabled: true\n+ mirrors.enabled: false');
    expect(
      refusedCallDiff(
        {
          operation: 'patchNode',
          method: 'PATCH',
          path: '/nodes/n1',
          body: { settings: { x: 1 } },
          owner_action: true,
        },
        stored,
      ),
    ).toBe('+ settings: {"x":1}');
    expect(
      refusedCallDiff(
        { operation: 'deleteProject', method: 'DELETE', path: '/projects/p', owner_action: true },
        stored,
      ),
    ).toBe('- /projects/p');
  });
});
