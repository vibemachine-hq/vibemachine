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
import { ATTACHMENT_MAX_FILES } from '@vibem/shared';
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
  const bodies = new Map<string, Response>();
  const cache = {
    match: async () => {
      if (broken) throw new Error('cache broken');
      return undefined;
    },
    put: async (req: Request | string, res: Response) => {
      const key = typeof req === 'string' ? req : req.url;
      put.push(key);
      bodies.set(key, res);
    },
    keys: async () => [],
    delete: async () => true,
    addAll: async () => undefined,
  };
  return { put, bodies, caches: { open: async () => cache, keys: async () => [], delete: async () => true } };
}

function worker(opts: { broken?: boolean } = {}) {
  const listeners: Record<string, (e: unknown) => void> = {};
  const network: string[] = [];
  const { put, bodies, caches } = fakeCaches(opts.broken);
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
      formData: () => request.formData(),
    } as Request;
    let answered: Promise<Response> | Response | null = null;
    const event: FetchEvent = { request: req, respondWith: (r) => (answered = r) };
    listeners.fetch!(event);
    return answered === null ? null : await (answered as Promise<Response>);
  };
  return { dispatch, network, put, bodies };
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

describe('share target files (VM-2717)', () => {
  const post = async (files: File[]) => {
    const body = new FormData();
    body.append('text', 'see photos');
    for (const f of files) body.append('files', f);
    const sw = worker();
    const res = await sw.dispatch('/share', { method: 'POST', body });
    const id = new URL(res!.headers.get('location')!).searchParams.get('id');
    const meta = (await sw.bodies.get(`/__share/${id}`)!.json()) as { files: { name: string }[]; left_out: unknown };
    return { meta, stored: sw.put.filter((k) => k.startsWith(`/__share/${id}/`)).length };
  };
  const photos = (n: number) => Array.from({ length: n }, (_, i) => new File(['x'], `photo-${i + 1}.png`));

  it('keeps as many files as the setting can allow and counts the rest', async () => {
    const all = await post(photos(ATTACHMENT_MAX_FILES));
    expect(all.stored).toBe(ATTACHMENT_MAX_FILES);
    expect(all.meta.left_out).toEqual({ over: 0, empty: 0 });
    const more = await post([...photos(ATTACHMENT_MAX_FILES + 3), new File([], 'gone.png')]);
    expect(more.stored).toBe(ATTACHMENT_MAX_FILES);
    expect(more.meta.files.at(-1)!.name).toBe(`photo-${ATTACHMENT_MAX_FILES}.png`);
    expect(more.meta.left_out).toEqual({ over: 3, empty: 1 });
  });

  it('a share without files left nothing out', async () => {
    expect((await post([new File([], '')])).meta).toMatchObject({ files: [], left_out: { over: 0, empty: 0 } });
  });
});
