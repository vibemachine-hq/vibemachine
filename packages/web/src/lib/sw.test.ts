/**
 * The shipped service worker (`public/sw.js`, VM-2177) run in a sandbox: its `fetch` listener with fake `caches` and
 * network. The API (the controller chat's `GET /api/v1/controller` above all) and app paths fetched as data are never
 * answered by the worker — the browser fetches them as if there were no worker — and an answer the worker cannot
 * serve falls back to the network.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

const SOURCE = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../../public/sw.js'), 'utf8');
const ORIGIN = 'https://vibem.example.com';

interface FetchEvent {
  request: Request;
  respondWith(r: Promise<Response> | Response): void;
}

/** A cache that always misses and records what is put (or throws, as a broken Cache API does). */
function fakeCaches(broken = false) {
  const put: string[] = [];
  const cache = {
    match: async () => {
      if (broken) throw new Error('cache broken');
      return undefined;
    },
    put: async (req: Request | string) => void put.push(typeof req === 'string' ? req : req.url),
    keys: async () => [],
    delete: async () => true,
    addAll: async () => undefined,
  };
  return { put, caches: { open: async () => cache, keys: async () => [], delete: async () => true } };
}

function worker(opts: { broken?: boolean } = {}) {
  const listeners: Record<string, (e: unknown) => void> = {};
  const network: string[] = [];
  const { put, caches } = fakeCaches(opts.broken);
  const fetchFn = async (input: Request | string) => {
    const url = typeof input === 'string' ? input : input.url;
    network.push(url);
    const json = new URL(url).pathname.startsWith('/api/');
    return new Response(json ? '{"id":"run-1"}' : '<html></html>', {
      status: 200,
      headers: { 'content-type': json ? 'application/json' : 'text/html' },
    });
  };
  const self = {
    location: new URL(`${ORIGIN}/sw.js`),
    addEventListener: (type: string, fn: (e: unknown) => void) => (listeners[type] = fn),
    skipWaiting: async () => undefined,
    clients: { claim: async () => undefined },
    registration: {},
  };
  runInNewContext(SOURCE.replaceAll('__VIBEM_WEB_BUILD__', 'test'), {
    self,
    caches,
    fetch: fetchFn,
    Response,
    Request,
    URL,
    Promise,
    Error,
    JSON,
    Math,
    Date,
    setTimeout,
    clearTimeout,
  });
  /** Dispatches a fetch event: the worker's answer, or null when it let the browser fetch it. */
  const dispatch = async (path: string, init: RequestInit & { mode?: RequestMode } = {}) => {
    const { mode, cache, ...rest } = init;
    const request = new Request(`${ORIGIN}${path}`, rest);
    // Node's Request refuses mode 'navigate' (and 'only-if-cached' outside it): the worker reads only `url`, `method`, `mode`, `cache` and `headers`.
    const req = {
      url: request.url,
      method: request.method,
      mode: mode ?? 'cors',
      cache: cache ?? 'default',
      headers: request.headers,
    } as Request;
    let answered: Promise<Response> | Response | null = null;
    const event: FetchEvent = { request: req, respondWith: (r) => (answered = r) };
    listeners.fetch!(event);
    return answered === null ? null : await (answered as Promise<Response>);
  };
  return { dispatch, network, put };
}

describe('service worker fetch routing (VM-2177)', () => {
  it('never answers /api/** — the controller endpoints go to the network untouched', async () => {
    const sw = worker();
    for (const path of [
      '/api/v1/controller',
      '/api/v1/controller?chat=01CHAT',
      '/api/v1/projects/p1/controller',
      '/api/v1/events',
      '/api',
    ]) {
      expect(await sw.dispatch(path), path).toBeNull();
      expect(await sw.dispatch(path, { cache: 'no-store' }), path).toBeNull();
    }
    expect(await sw.dispatch('/api/v1/controller', { method: 'POST', body: '{}' })).toBeNull();
    expect(sw.put).toEqual([]);
  });

  it('does not answer app paths fetched as data, only-if-cached or range requests', async () => {
    const sw = worker();
    expect(await sw.dispatch('/controller')).toBeNull();
    expect(await sw.dispatch('/projects/shop/controller')).toBeNull();
    expect(await sw.dispatch('/favicon.svg', { cache: 'only-if-cached', mode: 'same-origin' })).toBeNull();
    expect(await sw.dispatch('/icons/icon-192.png', { headers: { range: 'bytes=0-10' } })).toBeNull();
    expect(await sw.dispatch('/sw.js')).toBeNull();
    expect(sw.network).toEqual([]);
  });

  it('answers navigations, bundles and static files', async () => {
    const sw = worker();
    expect((await sw.dispatch('/controller', { mode: 'navigate' }))?.status).toBe(200);
    expect((await sw.dispatch('/assets/index-abc.js'))?.status).toBe(200);
    expect((await sw.dispatch('/favicon.svg'))?.status).toBe(200);
    expect((await sw.dispatch('/about/licenses.json'))?.status).toBe(200);
    expect(sw.put).toContain(`${ORIGIN}/assets/index-abc.js`);
    expect(sw.put).toContain(`${ORIGIN}/favicon.svg`);
  });

  it('falls back to the network when its own answer fails', async () => {
    const sw = worker({ broken: true });
    const res = await sw.dispatch('/assets/index-abc.js');
    expect(res?.status).toBe(200);
    expect(sw.network).toEqual([`${ORIGIN}/assets/index-abc.js`]);
    expect((await sw.dispatch('/icons/icon-192.png'))?.status).toBe(200);
  });
});
