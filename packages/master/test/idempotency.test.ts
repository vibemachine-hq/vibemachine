// Idempotency keys (task 150, SPEC §17.2): POST creates/actions accept `Idempotency-Key`; the master stores the first
// successful response per principal + key for 24 h and replays it; the key with another request → 422.
import { createClient, type FetchLike, type Project, type Task } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import { createMasterDatabase, type MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider } from '../src/git/index.js';
import { listenOnTestPort } from './ports.js';

let mdb: MasterDatabase;
let app: FastifyInstance;
let tokens: TokenService;
let owner: string;
let clock: number;

beforeEach(async () => {
  clock = Date.parse('2026-11-25T10:00:00.000Z');
  mdb = createMasterDatabase({ path: ':memory:', clock: () => clock });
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

async function post<T = Record<string, unknown>>(url: string, payload: object, key?: string, bearer = owner) {
  const res = await app.inject({
    method: 'POST',
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${bearer}`, ...(key !== undefined ? { 'idempotency-key': key } : {}) },
    payload,
  });
  return { status: res.statusCode, body: res.json() as T, headers: res.headers };
}
const taskCount = () => mdb.repos.tasks.list(mdb.repos.projects.getBySlug('sync-music')!.id).length;

describe('Idempotency-Key', () => {
  it('a replayed create returns the same task (status 201) without creating a duplicate', async () => {
    const first = await post<Task>('/projects/sync-music/tasks', { title: 'once' }, 'k-1');
    expect(first.status).toBe(201);
    expect(first.headers['idempotent-replayed']).toBeUndefined();
    const again = await post<Task>('/projects/sync-music/tasks', { title: 'once' }, 'k-1');
    expect(again.status).toBe(201);
    expect(again.headers['idempotent-replayed']).toBe('true');
    expect(again.headers.etag).toBe('"1"');
    expect(again.body).toEqual(first.body);
    expect(taskCount()).toBe(1);
  });

  it('body key order does not matter; a different body → 422 idempotency_mismatch', async () => {
    await post('/projects/sync-music/tasks', { title: 'a', priority: 1 }, 'k-2');
    const same = await post('/projects/sync-music/tasks', { priority: 1, title: 'a' }, 'k-2');
    expect(same.status).toBe(201);
    const other = await post<{ error: { code: string } }>('/projects/sync-music/tasks', { title: 'b' }, 'k-2');
    expect(other.status).toBe(422);
    expect(other.body.error.code).toBe('idempotency_mismatch');
    const otherRoute = await post<{ error: { code: string } }>('/projects', { name: 'Other' }, 'k-2');
    expect(otherRoute.status).toBe(422);
    expect(taskCount()).toBe(1);
  });

  it('keys are per principal: another token with the same key runs its own request', async () => {
    const second = tokens.create({ scope: 'owner' }).secret;
    await post('/projects/sync-music/tasks', { title: 'x' }, 'shared');
    const r = await post('/projects/sync-music/tasks', { title: 'x', allow_duplicate: true }, 'shared', second);
    expect(r.headers['idempotent-replayed']).toBeUndefined();
    expect(taskCount()).toBe(2);
  });

  it('actions are idempotent too: a retried start does not fail with invalid_transition', async () => {
    const t = (await post<Task>('/projects/sync-music/tasks', { title: 't' })).body;
    const first = await post<Task>(`/tasks/${t.key}/start`, {}, 'start-1');
    const retry = await post<Task>(`/tasks/${t.key}/start`, {}, 'start-1');
    expect(retry.status).toBe(200);
    expect(retry.body).toEqual(first.body);
    expect((await post(`/tasks/${t.key}/start`, {}, 'start-2')).status).toBe(409);
  });

  it('failed requests are not stored: the same key may be retried after fixing the cause', async () => {
    const bad = await post('/projects/nope/tasks', { title: 't' }, 'k-3');
    expect(bad.status).toBe(404);
    expect((await post('/projects/nope/tasks', { title: 't' }, 'k-3')).status).toBe(404);
    expect(taskCount()).toBe(0);
  });

  it('entries expire after 24 h and expired rows are purged', async () => {
    await post('/projects/sync-music/tasks', { title: 'day1' }, 'k-4');
    clock += 24 * 60 * 60 * 1000 + 1;
    const next = await post('/projects/sync-music/tasks', { title: 'day1', allow_duplicate: true }, 'k-4');
    expect(next.headers['idempotent-replayed']).toBeUndefined();
    expect(taskCount()).toBe(2);
    await post('/projects/sync-music/tasks', { title: 'x' }, 'k-5');
    clock += 24 * 60 * 60 * 1000 + 1;
    expect(mdb.repos.idempotency.purgeExpired()).toBe(2);
  });

  it('malformed keys → 400; a token create stores no secret and does not replay it (VM-325)', async () => {
    expect((await post('/projects/sync-music/tasks', { title: 't' }, 'has space')).status).toBe(400);
    expect((await post('/projects/sync-music/tasks', { title: 't' }, 'x'.repeat(256))).status).toBe(400);
    const t1 = await post<{ secret: string }>('/tokens', { scope: 'owner' }, 'tok');
    const t2 = await post<{ error: { code: string } }>('/tokens', { scope: 'owner' }, 'tok');
    expect(t2.status).toBe(409);
    expect(t2.body.error.code).toBe('idempotent_secret');
    const stored = JSON.stringify(mdb.sqlite.prepare('SELECT * FROM idempotency_keys').all());
    expect(stored).not.toContain(t1.body.secret);
  });

  it('a project create replays (no second project, no second repo provisioning)', async () => {
    const a = await post<Project>('/projects', { name: 'Music App' }, 'proj-1');
    const b = await post<Project>('/projects', { name: 'Music App' }, 'proj-1');
    expect(b.body.id).toBe(a.body.id);
    expect(mdb.repos.projects.list().filter((p) => p.name === 'Music App')).toHaveLength(1);
  });

  it('a streamed body is not fingerprinted: the header changes nothing (VM-2412)', async () => {
    const project = mdb.repos.projects.getBySlug('sync-music')!;
    const run = mdb.repos.runs.create({
      project_id: project.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
    });
    const bearer = tokens.create({ scope: `run:${run.id}` }).secret;
    // Over real HTTP: only a socket's request object refers to itself, `inject()` hides the endless recursion.
    const port = await listenOnTestPort((p) => app.listen({ port: p, host: '127.0.0.1' }));
    const send = async (method: 'POST' | 'PUT', url: string, key?: string) => {
      const res = await fetch(`http://127.0.0.1:${port}/api/v1${url}`, {
        method,
        headers: {
          authorization: `Bearer ${bearer}`,
          'content-type': 'application/x-tar',
          connection: 'close',
          ...(key ? { 'idempotency-key': key } : {}),
        },
        body: 'a file',
      });
      const body = (await res.json()) as { error?: { code: string } };
      return { status: res.status, code: body.error?.code };
    };
    const copy = `/runs/${run.id}/test-machines/abcdef-1/files?path=/tmp`;
    const plain = await send('PUT', copy);
    expect(plain.status).toBe(404); // no such machine: the handler was reached
    expect(await send('PUT', copy, 's-1')).toEqual(plain);
    expect((await send('POST', '/uploads?name=a.txt', 's-2')).status).toBe(201);
    expect((await send('POST', `/runs/${run.id}/artifacts?name=a.txt&kind=log`, 's-3')).status).toBe(201);
  });

  it('typed client: retries with idempotencyKeys auto reuse one key per call', async () => {
    const seen: string[] = [];
    let failFirst = true;
    const fetch: FetchLike = async (url, init) => {
      seen.push(init.headers['idempotency-key'] ?? '');
      const res = await app.inject({
        method: 'POST',
        url: url.replace('http://master', ''),
        headers: init.headers,
        ...(init.body ? { payload: init.body } : {}),
      });
      if (failFirst) {
        // Simulate a lost response: the master did the work, the client never saw it.
        failFirst = false;
        throw new Error('socket hang up');
      }
      return { status: res.statusCode, ok: res.statusCode < 400, statusText: '', text: async () => res.body };
    };
    const client = createClient({ baseUrl: 'http://master', token: owner, fetch });
    const key = 'cli-invocation-1';
    const body = { title: 'retry me' };
    await expect(
      client.ops.createTask({ params: { id: 'sync-music' }, body }, { idempotencyKey: key }),
    ).rejects.toThrow();
    const task = await client.ops.createTask({ params: { id: 'sync-music' }, body }, { idempotencyKey: key });
    expect(task.title).toBe('retry me');
    expect(taskCount()).toBe(1);
    expect(seen).toEqual([key, key]);

    const auto = createClient({ baseUrl: 'http://master', token: owner, fetch, idempotencyKeys: 'auto' });
    await auto.ops.createTask({ params: { id: 'sync-music' }, body: { title: 'a' } });
    await auto.ops.createTask({ params: { id: 'sync-music' }, body: { title: 'a', allow_duplicate: true } });
    expect(seen[2]).toMatch(/^[0-9a-f-]{36}$/);
    expect(seen[3]).not.toBe(seen[2]);
    expect(taskCount()).toBe(3);
  });
});

describe('Idempotency-Key after a request that fails validation (task 187)', () => {
  // Bug 187 (fixed): the in-flight slot used to be taken before parsing and a parse error skipped the release,
  // so every retry with the key gets 409 "still in progress" until the master restarts.
  it('a key whose first request failed validation can be retried (400 again, then a fixed body runs)', async () => {
    const bad = await post<{ error: { code: string } }>('/projects/sync-music/tasks', { title: '' }, 'k-187');
    expect(bad.status).toBe(400);
    const again = await post<{ error: { code: string } }>('/projects/sync-music/tasks', { title: '' }, 'k-187');
    expect(again.body.error.code).toBe('validation_failed');
    const fixed = await post<Task>('/projects/sync-music/tasks', { title: 'fixed' }, 'k-187');
    expect(fixed.status).toBe(201);
    expect(taskCount()).toBe(1);
  });
});
