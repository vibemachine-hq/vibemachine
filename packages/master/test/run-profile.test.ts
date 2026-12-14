// Run profiles of tasks and lanes (VM-1910): `run_profile` {account, model, effort, allow_fallback} round-trips through
// the API (create, patch, null clears, empty clears), is validated against the accounts and the provider's models and
// efforts (400 validation_failed with the path), is the owner's/controllers' choice (a run gets 403) and lands in the
// task history.
import type { LaneView, Project, Task } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider } from '../src/git/index.js';
import { memoryDb } from './db.js';

let mdb: MasterDatabase;
let app: FastifyInstance;
let tokens: TokenService;
let owner: string;
let ctl: string;
let project: Project;

beforeAll(async () => {
  mdb = memoryDb(Date.now());
  tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  project = mdb.repos.projects.create({ slug: 'prof', name: 'Prof' });
  ctl = tokens.create({ scope: `controller:${project.id}` }).secret;
  mdb.repos.accounts.create({ name: 'claude-max', provider: 'claude', kind: 'subscription' } as never);
  mdb.repos.accounts.create({ name: 'codex-pro', provider: 'codex', kind: 'subscription' } as never);
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens,
    git: new FakeGitProvider(),
  });
  const cfg = await call('PATCH', '/projects/prof/config', { workflow: { max_dev_runs: 3 } });
  expect(cfg.status, JSON.stringify(cfg.body)).toBe(200);
});
afterAll(async () => {
  await app.close();
  mdb.close();
});

interface ErrorBody {
  error?: { code: string; message: string; details?: { path: string; message: string }[] };
}

async function call<T = Task>(method: 'GET' | 'POST' | 'PATCH', url: string, payload?: object, bearer = owner) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${bearer}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as T & ErrorBody };
}

const create = (run_profile: unknown, bearer = owner) =>
  call('POST', '/projects/prof/tasks', { title: `Task ${Math.random()}`, run_profile }, bearer);

/** The 400 of an invalid profile: its path and message. */
function refused(res: { status: number; body: ErrorBody }, path: string, message: RegExp) {
  expect(res.status, JSON.stringify(res.body)).toBe(400);
  expect(res.body.error?.code).toBe('validation_failed');
  const issue = res.body.error?.details?.find((d) => d.path === path);
  expect(issue, JSON.stringify(res.body.error)).toBeDefined();
  expect(issue!.message).toMatch(message);
}

describe('task run_profile (VM-1910)', () => {
  it('is null by default, set on create, replaced and cleared on patch', async () => {
    const plain = await call('POST', '/projects/prof/tasks', { title: 'Plain' });
    expect(plain.body.run_profile).toBeNull();

    const t = await create({ account: 'claude-max', model: 'claude-opus-5-5', effort: 'high' });
    expect(t.status, JSON.stringify(t.body)).toBe(201);
    expect(t.body.run_profile).toEqual({
      account: 'claude-max',
      model: 'claude-opus-5-5',
      effort: 'high',
      allow_fallback: false,
    });
    expect((await call('GET', `/tasks/${t.body.key}`)).body.run_profile).toEqual(t.body.run_profile);

    const any = await call('PATCH', `/tasks/${t.body.id}`, {
      run_profile: { account: 'provider:codex', effort: 'ultra', allow_fallback: true },
    });
    expect(any.status, JSON.stringify(any.body)).toBe(200);
    expect(any.body.run_profile).toEqual({ account: 'provider:codex', effort: 'ultra', allow_fallback: true });

    const cleared = await call('PATCH', `/tasks/${t.body.id}`, { run_profile: null });
    expect(cleared.body.run_profile).toBeNull();
    await call('PATCH', `/tasks/${t.body.id}`, { run_profile: { model: 'gpt-5.5' } });
    // A profile setting nothing is no profile.
    const empty = await call('PATCH', `/tasks/${t.body.id}`, { run_profile: { allow_fallback: false } });
    expect(empty.body.run_profile).toBeNull();
    // Unknown model names (custom or future models) are taken as they are.
    const custom = await create({ account: 'claude-max', model: 'my-finetune', effort: 'max' });
    expect(custom.status).toBe(201);
  });

  it('a controller sets it; a run cannot (403)', async () => {
    const t = await create({ account: 'provider:claude' }, ctl);
    expect(t.status, JSON.stringify(t.body)).toBe(201);
    const run = mdb.repos.runs.create({
      project_id: project.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
      task_ids: [t.body.id],
    } as never);
    const runToken = tokens.create({ scope: `run:${run.id}` }).secret;
    const filed = await create({ effort: 'low' }, runToken);
    expect(filed.status).toBe(403);
    expect(filed.body.error?.message).toBe('a run cannot set run_profile');
    // An empty profile from a run sets nothing: allowed.
    expect((await create(null, runToken)).status).toBe(201);
    const patched = await call('PATCH', `/tasks/${t.body.id}`, { run_profile: null }, runToken);
    expect(patched.status).toBe(403);
    expect(patched.body.error?.message).toMatch(/a run cannot change run_profile/);
  });

  it('refuses an unknown account, an unknown provider, a model of the other provider, an effort it does not take', async () => {
    refused(await create({ account: 'nobody' }), 'body.run_profile.account', /^no account named nobody$/);
    refused(await create({ account: 'provider:gemini' }), 'body.run_profile.account', /provider:claude/);
    refused(
      await create({ account: 'claude-max', model: 'gpt-5.5' }),
      'body.run_profile.model',
      /^gpt-5\.5 is a Codex model; claude-max runs Claude$/,
    );
    refused(
      await create({ account: 'provider:codex', model: 'opus' }),
      'body.run_profile.model',
      /is a Claude model; provider:codex runs Codex/,
    );
    refused(
      await create({ account: 'claude-max', effort: 'ultra' }),
      'body.run_profile.effort',
      /^Claude does not accept effort ultra \(one of low, medium, high, xhigh, max\)$/,
    );
    // No account: the model's provider decides the efforts.
    refused(await create({ model: 'claude-opus-5-5', effort: 'none' }), 'body.run_profile.effort', /Claude/);
    refused(await create({ effort: 'huge' }), 'body.run_profile.effort', /./);
    const t = (await create(null)).body;
    refused(
      await call('PATCH', `/tasks/${t.id}`, { run_profile: { account: 'codex-pro', effort: 'minimal' } }),
      'body.run_profile.effort',
      /Codex does not accept effort minimal/,
    );
    expect((await call('GET', `/tasks/${t.id}`)).body.run_profile).toBeNull();
  });

  it('is recorded in the task history and the task.updated fields', async () => {
    const t = (await create(null)).body;
    const set = await call('PATCH', `/tasks/${t.id}`, { run_profile: { account: 'codex-pro' }, reason: 'codex fits' });
    expect(set.status).toBe(200);
    const history = await call<{ items: { version: number; data: Task }[] }>('GET', `/history?entity=task&id=${t.id}`);
    expect(history.status, JSON.stringify(history.body)).toBe(200);
    const latest = history.body.items.find((i) => i.version === set.body.version);
    expect(latest?.data.run_profile).toEqual({ account: 'codex-pro', allow_fallback: false });
    const [event] = mdb.repos.events.list({ type: 'task.updated', task_id: t.id, limit: 1 });
    expect(event?.data).toMatchObject({ fields: ['run_profile'], note: 'codex fits' });
  });
});

describe('lane run_profile (VM-1910)', () => {
  const why = 'the docs pages share no files or dependencies with the rest';
  let n = 0;
  const open = async (run_profile: unknown) => {
    const t = (await create(null)).body;
    return call<LaneView>(
      'POST',
      '/projects/prof/lanes',
      { name: `Lane ${++n}`, tasks: [t.key], owned_paths: [`area${n}/**`], justification: why, run_profile },
      ctl,
    );
  };

  it('is set on open, replaced and cleared on patch, null by default', async () => {
    const lane = await open({ account: 'provider:claude', effort: 'xhigh', allow_fallback: true });
    expect(lane.status, JSON.stringify(lane.body)).toBe(201);
    expect(lane.body.run_profile).toEqual({ account: 'provider:claude', effort: 'xhigh', allow_fallback: true });
    const url = `/projects/prof/lanes/${lane.body.key}`;
    expect((await call<LaneView>('GET', url)).body.run_profile).toEqual(lane.body.run_profile);
    const set = await call<LaneView>('PATCH', url, { run_profile: { model: 'gpt-5.5' } }, ctl);
    expect(set.status, JSON.stringify(set.body)).toBe(200);
    expect(set.body.run_profile).toEqual({ model: 'gpt-5.5', allow_fallback: false });
    const cleared = await call<LaneView>('PATCH', url, { run_profile: null }, ctl);
    expect(cleared.body.run_profile).toBeNull();
    // The existing lane model preference is a separate field.
    expect(cleared.body.model).toBeNull();
    const plain = await open(undefined);
    expect(plain.body.run_profile).toBeNull();
  });

  it('is validated like a task profile', async () => {
    refused(await open({ account: 'nobody' }), 'body.run_profile.account', /^no account named nobody$/);
    refused(await open({ account: 'codex-pro', model: 'sonnet' }), 'body.run_profile.model', /Claude model/);
    const lane = await open(null);
    refused(
      await call<LaneView>(
        'PATCH',
        `/projects/prof/lanes/${lane.body.key}`,
        { run_profile: { account: 'claude-max', effort: 'none' } },
        ctl,
      ),
      'body.run_profile.effort',
      /Claude does not accept effort none/,
    );
  });
});
