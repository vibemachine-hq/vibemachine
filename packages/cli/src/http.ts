// `fetch` for the CLI over node:http/https (task 227): undici's global fetch adds ~10 ms to every start on the Pi,
// and the CLI makes one or two plain JSON requests per invocation. Implements the client's `FetchLike` plus
// `headers.get` (used by `vibem login` for the session cookie).
import type { FetchInit, FetchResponseLike } from '@vibem/shared/light';

export interface NodeFetchResponse extends FetchResponseLike {
  headers: { get(name: string): string | null };
}

export async function nodeFetch(url: string, init: FetchInit): Promise<NodeFetchResponse> {
  const u = new URL(url);
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new TypeError(`unsupported protocol ${u.protocol}`);
  const mod = u.protocol === 'https:' ? await import('node:https') : await import('node:http');
  const body = init.body === undefined ? undefined : Buffer.from(init.body, 'utf8');
  const headers: Record<string, string> = { ...init.headers };
  if (body) headers['content-length'] = String(body.length);
  return new Promise((resolve, reject) => {
    const req = mod.request(
      u,
      // No connection pooling: one or two requests per CLI run, and no idle socket outlives them.
      { method: init.method, headers, agent: false, ...(init.signal ? { signal: init.signal } : {}) },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('error', reject);
        res.on('end', () => {
          const status = res.statusCode ?? 0;
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({
            status,
            ok: status >= 200 && status < 300,
            statusText: res.statusMessage ?? '',
            text: () => Promise.resolve(text),
            headers: {
              get: (name) => {
                const v = res.headers[name.toLowerCase()];
                return v === undefined ? null : Array.isArray(v) ? v.join(', ') : String(v);
              },
            },
          });
        });
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}
