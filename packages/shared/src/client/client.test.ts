import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import type { Project, Task, TaskNext } from '../schemas/index.js';
import { ApiError, createClient, type FetchInit, type FetchLike } from './client.js';

const ID = '01JDQ8Z5X3V6M2N4P7R9S0T1W2';

interface Call {
  url: string;
  init: FetchInit;
}

function fakeFetch(status = 200, body: unknown = { ok: true }, raw?: string) {
  const calls: Call[] = [];
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url, init });
    return {
      status,
      ok: status >= 200 && status < 300,
      statusText: status === 200 ? 'OK' : 'Error',
      text: async () => raw ?? (body === undefined ? '' : JSON.stringify(body)),
    };
  };
  return { fetch, calls };
}

describe('createClient', () => {
  it('builds URLs from the registry and sends the token', async () => {
    const { fetch, calls } = fakeFetch(200, { items: [] });
    const client = createClient({ baseUrl: 'http://master:3100/', token: 'tkn', fetch });
    await client.request('listTasks', { params: { id: 'sync music' }, query: { status: 'ready', q: 'a&b' } });
    expect(calls[0]?.url).toBe('http://master:3100/api/v1/projects/sync%20music/tasks?status=ready&q=a%26b');
    expect(calls[0]?.init.method).toBe('GET');
    expect(calls[0]?.init.headers.authorization).toBe('Bearer tkn');
    expect(calls[0]?.init.body).toBeUndefined();
  });

  it('accepts an API root or a same-origin base URL', () => {
    const { fetch } = fakeFetch();
    expect(createClient({ baseUrl: 'http://m:3100/api/v1', fetch }).url('getHealth')).toBe(
      'http://m:3100/api/v1/health',
    );
    expect(createClient({ baseUrl: '', fetch }).url('getTask', { params: { id: 'SM-1' } })).toBe('/api/v1/tasks/SM-1');
  });

  it('skips undefined query values and repeats arrays', () => {
    const { fetch } = fakeFetch();
    const client = createClient({ baseUrl: '', fetch });
    expect(client.url('listInbox', { query: { status: 'open', project: undefined, mine: true } })).toBe(
      '/api/v1/inbox?status=open&mine=true',
    );
  });

  it('sends JSON bodies with the route method', async () => {
    const { fetch, calls } = fakeFetch(201, { id: ID });
    const client = createClient({ baseUrl: 'http://m', fetch, token: () => 'dyn' });
    await client.ops.createTask({ params: { id: ID }, body: { title: 'Add login', acceptance: ['works'] } });
    expect(calls[0]?.url).toBe(`http://m/api/v1/projects/${ID}/tasks`);
    expect(calls[0]?.init.method).toBe('POST');
    expect(calls[0]?.init.headers['content-type']).toBe('application/json');
    expect(calls[0]?.init.headers.authorization).toBe('Bearer dyn');
    expect(JSON.parse(calls[0]?.init.body ?? '')).toEqual({ title: 'Add login', acceptance: ['works'] });

    await client.request('updateTask', { params: { id: 'SM-1' }, body: { priority: 0 } });
    expect(calls[1]?.init.method).toBe('PATCH');
    await client.request('deleteMemory', { params: { id: ID } });
    expect(calls[2]?.init.method).toBe('DELETE');
    expect(calls[2]?.init.body).toBeUndefined();
  });

  it('sends {} for action endpoints called without a body', async () => {
    const { fetch, calls } = fakeFetch(200, {});
    const client = createClient({ baseUrl: '', fetch });
    await client.ops.startTask({ params: { id: 'SM-1' } });
    expect(calls[0]?.url).toBe('/api/v1/tasks/SM-1/start');
    expect(calls[0]?.init.body).toBe('{}');
  });

  it('parses the API error format into ApiError', async () => {
    const { fetch } = fakeFetch(404, {
      error: { code: 'not_found', message: 'no task SM-9', details: { key: 'SM-9' } },
    });
    const client = createClient({ baseUrl: '', fetch });
    const err = await client.request('getTask', { params: { id: 'SM-9' } }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({
      status: 404,
      code: 'not_found',
      message: 'no task SM-9',
      details: { key: 'SM-9' },
      operationId: 'getTask',
    });
  });

  it('maps non-standard error bodies and network failures', async () => {
    const bad = createClient({ baseUrl: '', fetch: fakeFetch(502, undefined, '<html>bad gateway</html>').fetch });
    await expect(bad.request('getHealth')).rejects.toMatchObject({ status: 502, code: 'http_502' });

    const down = createClient({
      baseUrl: '',
      fetch: async () => {
        throw new TypeError('fetch failed');
      },
    });
    await expect(down.request('getHealth')).rejects.toMatchObject({
      status: 0,
      code: 'network_error',
      message: 'fetch failed',
    });
  });

  it('rejects missing path params before fetching', async () => {
    const { fetch, calls } = fakeFetch();
    const client = createClient({ baseUrl: '', fetch });
    // @ts-expect-error params are required for getProject
    await expect(client.request('getProject', {})).rejects.toMatchObject({ code: 'bad_request' });
    expect(calls).toHaveLength(0);
  });

  it('optionally validates responses', async () => {
    const health = { status: 'ok', role: 'master+node', uptime_s: 1 };
    const ok = createClient({ baseUrl: '', fetch: fakeFetch(200, health).fetch, validateResponses: true });
    await expect(ok.request('getHealth')).resolves.toEqual(health);
    const bad = createClient({ baseUrl: '', fetch: fakeFetch(200, { status: 'up' }).fetch, validateResponses: true });
    await expect(bad.request('getHealth')).rejects.toMatchObject({ code: 'invalid_response' });
  });

  it('infers request and response types from the registry', () => {
    const client = createClient({ baseUrl: '', fetch: fakeFetch().fetch });
    expectTypeOf(client.ops.getProject).returns.resolves.toEqualTypeOf<Project>();
    expectTypeOf(client.ops.listTasks).returns.resolves.toEqualTypeOf<{ items: Task[]; next_cursor: string | null }>();
    expectTypeOf(client.ops.getNextTask).returns.resolves.toEqualTypeOf<TaskNext>();
    expectTypeOf(client.request<'createProject'>)
      .parameter(1)
      .toHaveProperty('body');

    // Compile-time checks only (never executed).
    const typeChecks = () => {
      // @ts-expect-error unknown operation
      void client.request('nope');
      // @ts-expect-error body is required for createProject
      void client.request('createProject', {});
      // @ts-expect-error invalid enum value
      void client.request('listTasks', { params: { id: 'p' }, query: { status: 'doing' } });
      void client.request('getHealth');
      void client.ops.listInbox();
    };
    expect(typeof typeChecks).toBe('function');
  });

  it('auto idempotency keys work without crypto.randomUUID (plain-HTTP LAN origin, task 60)', async () => {
    const real = globalThis.crypto;
    vi.stubGlobal('crypto', { getRandomValues: (a: Uint8Array<ArrayBuffer>) => real.getRandomValues(a) });
    try {
      const { fetch, calls } = fakeFetch(201, {});
      const client = createClient({ baseUrl: '', fetch, idempotencyKeys: 'auto' });
      await client.request('createTask', { params: { id: 'p' }, body: { title: 't' } } as never);
      expect(calls[0]?.init.headers['idempotency-key']).toMatch(/^[0-9a-f-]{36}$/);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
