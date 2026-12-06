// Optimistic concurrency (task 149, SPEC §17.1): every mutable entity has an integer `version`, responses carry
// `ETag: "<version>"`, writes accept `If-Match` and answer `409 version_conflict` with the current entity when stale.
import { createClient, ApiError, type FetchLike, type Project, type Task, type TaskBulkResult } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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

beforeEach(async () => {
  mdb = memoryDb();
  tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  mdb.repos.projects.create({ slug: 'sync-music', name: 'Sync Music' });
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
  mdb.close();
});

type Method = 'GET' | 'POST' | 'PATCH' | 'DELETE';
async function call<T = Record<string, unknown>>(
  method: Method,
  url: string,
  payload?: object,
  ifMatch?: string,
  bearer = owner,
) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${bearer}`, ...(ifMatch !== undefined ? { 'if-match': ifMatch } : {}) },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as T, etag: res.headers.etag };
}
type Conflict = { error: { code: string; details: { current: { version: number } & Record<string, unknown> } } };
// Same title on purpose: the duplicate check (VM-1021) is confirmed with allow_duplicate.
const newTask = async () =>
  (await call<Task>('POST', '/projects/sync-music/tasks', { title: 't', allow_duplicate: true })).body;

describe('versions and ETags', () => {
  it('new entities start at version 1 and every change increments it', async () => {
    const created = await call<Task>('POST', '/projects/sync-music/tasks', { title: 't' });
    expect(created.body.version).toBe(1);
    expect(created.etag).toBe('"1"');
    const patched = await call<Task>('PATCH', `/tasks/${created.body.key}`, { priority: 0 });
    expect(patched.body.version).toBe(2);
    expect(patched.etag).toBe('"2"');
    const started = await call<Task>('POST', `/tasks/${created.body.key}/start`, {});
    expect(started.body.version).toBe(3);
    const got = await call<Task>('GET', `/tasks/${created.body.key}`);
    expect(got.etag).toBe('"3"');
    expect(got.body.version).toBe(3);
  });

  it('lists carry versions per item but no ETag', async () => {
    await newTask();
    const list = await call<{ items: Task[] }>('GET', '/projects/sync-music/tasks');
    expect(list.etag).toBeUndefined();
    expect(list.body.items[0]?.version).toBe(1);
  });

  it('a task deletion bumps the version of tasks that depended on it', async () => {
    const dep = await newTask();
    const t = (await call<Task>('POST', '/projects/sync-music/tasks', { title: 'u', depends_on: [dep.key] })).body;
    await call('DELETE', `/tasks/${dep.key}`);
    const after = (await call<Task>('GET', `/tasks/${t.key}`)).body;
    expect(after.depends_on).toEqual([]);
    expect(after.version).toBe(t.version + 1);
  });
});

describe('If-Match on tasks', () => {
  it('matching If-Match applies the write; a stale one → 409 with the current task and its ETag', async () => {
    const t = await newTask();
    const ok = await call<Task>('PATCH', `/tasks/${t.key}`, { title: 'new' }, '"1"');
    expect(ok.status).toBe(200);
    expect(ok.body.version).toBe(2);
    const stale = await call<Conflict>('PATCH', `/tasks/${t.key}`, { title: 'lost update' }, '"1"');
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('version_conflict');
    expect(stale.body.error.details.current).toMatchObject({ version: 2, title: 'new' });
    expect(stale.etag).toBe('"2"');
    expect((await call<Task>('GET', `/tasks/${t.key}`)).body.title).toBe('new');
  });

  it('accepts weak tags, bare numbers, lists and *; malformed → 400', async () => {
    const t = await newTask();
    expect((await call('PATCH', `/tasks/${t.key}`, { priority: 1 }, 'W/"1"')).status).toBe(200);
    expect((await call('PATCH', `/tasks/${t.key}`, { priority: 0 }, '2')).status).toBe(200);
    expect((await call('PATCH', `/tasks/${t.key}`, { priority: 1 }, '"1", "3"')).status).toBe(200);
    expect((await call('PATCH', `/tasks/${t.key}`, { priority: 0 }, '*')).status).toBe(200);
    for (const bad of ['', 'abc', '"x"', '"1",,']) {
      const r = await call<{ error: { code: string } }>('PATCH', `/tasks/${t.key}`, { priority: 3 }, bad);
      expect(r.status, bad).toBe(400);
    }
    expect((await call<Task>('GET', `/tasks/${t.key}`)).body.priority).toBe(0);
  });

  it('state actions, handoff, assumptions and delete honour If-Match', async () => {
    const t = await newTask();
    const run = mdb.repos.runs.create({
      project_id: t.project_id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
    });
    const dev = tokens.create({ scope: `run:${run.id}` }).secret;
    expect((await call('POST', `/tasks/${t.key}/start`, {}, '"9"')).status).toBe(409);
    expect((await call<Task>('GET', `/tasks/${t.key}`)).body.status).toBe('ready');
    expect((await call('POST', `/tasks/${t.key}/start`, {}, '"1"')).status).toBe(200);
    expect((await call('POST', `/tasks/${t.key}/handoff`, { text: 'x' }, '"1"', dev)).status).toBe(409);
    expect((await call('POST', `/tasks/${t.key}/handoff`, { text: 'x' }, '"2"', dev)).status).toBe(200);
    expect((await call('POST', `/tasks/${t.key}/assumptions`, { text: 'y' }, '"2"', dev)).status).toBe(409);
    expect((await call('POST', `/tasks/${t.key}/assumptions`, { text: 'y' }, '"3"', dev)).status).toBe(200);
    expect((await call('DELETE', `/tasks/${t.key}`, undefined, '"3"')).status).toBe(409);
    expect((await call('DELETE', `/tasks/${t.key}`, undefined, '"4"')).status).toBe(200);
  });

  it('without If-Match the write applies (last writer wins)', async () => {
    const t = await newTask();
    await call('PATCH', `/tasks/${t.key}`, { title: 'a' });
    expect((await call<Task>('PATCH', `/tasks/${t.key}`, { title: 'b' })).body).toMatchObject({ version: 3 });
  });

  it('concurrent read-modify-write with the same version: exactly one wins', async () => {
    const t = await newTask();
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) => call<Task>('PATCH', `/tasks/${t.key}`, { title: `w${i}` }, '"1"')),
    );
    const statuses = results.map((r) => r.status).sort();
    expect(statuses.filter((s) => s === 200)).toHaveLength(1);
    expect(statuses.filter((s) => s === 409)).toHaveLength(7);
    const winner = results.find((r) => r.status === 200)!.body;
    expect((await call<Task>('GET', `/tasks/${t.key}`)).body).toMatchObject({ title: winner.title, version: 2 });
  });

  it('bulk ops take expected_version per op', async () => {
    const t = await newTask();
    const u = await newTask();
    const r = await call<TaskBulkResult>('POST', '/tasks/bulk', {
      ops: [
        { op: 'update', id: t.key, patch: { title: 'ok' }, expected_version: 1 },
        { op: 'update', id: u.key, patch: { title: 'stale' }, expected_version: 5 },
        { op: 'action', id: t.key, action: 'start', expected_version: 1 },
        { op: 'delete', id: u.key, expected_version: 5 },
      ],
    });
    expect(r.body.results.map((x) => x.ok)).toEqual([true, false, false, false]);
    expect(r.body.results[1]?.error?.code).toBe('version_conflict');
    expect(r.body.results[2]?.error?.code).toBe('version_conflict');
    expect((await call<Task>('GET', `/tasks/${u.key}`)).body.title).toBe('t');
  });
});

describe('If-Match on projects, secrets and tokens', () => {
  it('project PATCH and status actions', async () => {
    const p = (await call<Project>('GET', '/projects/sync-music')).body;
    expect(p.version).toBe(1);
    expect((await call('PATCH', '/projects/sync-music', { description: 'd' }, '"2"')).status).toBe(409);
    const ok = await call<Project>('PATCH', '/projects/sync-music', { description: 'd' }, '"1"');
    expect(ok.body.version).toBe(2);
    expect(ok.etag).toBe('"2"');
    const stale = await call<Conflict>('POST', '/projects/sync-music/pause', undefined, '"1"');
    expect(stale.status).toBe(409);
    expect(stale.body.error.details.current).toMatchObject({ version: 2, status: 'active' });
    expect((await call<Project>('POST', '/projects/sync-music/pause', undefined, '"2"')).body).toMatchObject({
      status: 'paused',
      version: 3,
    });
  });

  it('secret metadata versions: replace and delete with If-Match', async () => {
    const s1 = await call<{ version: number }>('POST', '/secrets', { name: 'API_KEY', value: 'v1' });
    expect(s1.body.version).toBe(1);
    expect((await call('POST', '/secrets', { name: 'API_KEY', value: 'v2' }, '"1"')).body).toMatchObject({
      version: 2,
    });
    const stale = await call<Conflict>('POST', '/secrets', { name: 'API_KEY', value: 'v3' }, '"1"');
    expect(stale.status).toBe(409);
    expect(JSON.stringify(stale.body)).not.toContain('v2');
    expect((await call('POST', '/secrets', { name: 'NEW', value: 'x' }, '"1"')).status).toBe(404);
    expect((await call('DELETE', '/secrets/API_KEY', undefined, '"1"')).status).toBe(409);
    expect((await call('DELETE', '/secrets/API_KEY', undefined, '"2"')).status).toBe(200);
  });

  it('token revoke with a stale If-Match → 409', async () => {
    const created = (await call<{ token: { id: string; version: number } }>('POST', '/tokens', { scope: 'owner' }))
      .body;
    expect(created.token.version).toBe(1);
    expect((await call('DELETE', `/tokens/${created.token.id}`, undefined, '"2"')).status).toBe(409);
    expect((await call('DELETE', `/tokens/${created.token.id}`, undefined, '"1"')).status).toBe(200);
  });
});

describe('typed client ifVersion', () => {
  it('sends If-Match and surfaces version_conflict as ApiError with the current entity', async () => {
    const fetch: FetchLike = async (url, init) => {
      const res = await app.inject({
        method: init.method as Method,
        url: url.replace('http://master', ''),
        headers: init.headers,
        ...(init.body ? { payload: init.body } : {}),
      });
      return { status: res.statusCode, ok: res.statusCode < 400, statusText: '', text: async () => res.body };
    };
    const client = createClient({ baseUrl: 'http://master', token: owner, fetch });
    const t = await newTask();
    const updated = await client.ops.updateTask({ params: { id: t.key }, body: { title: 'x' } }, { ifVersion: 1 });
    expect(updated.version).toBe(2);
    const err = await client.ops
      .updateTask({ params: { id: t.key }, body: { title: 'y' } }, { ifVersion: 1 })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).code).toBe('version_conflict');
    expect((err as ApiError).details).toMatchObject({ current: { version: 2, title: 'x' } });
  });
});
