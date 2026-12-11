// `fetch` for the CLI over node:http/https (task 227): undici's global fetch adds ~10 ms to every start on the Pi,
// and the CLI makes one or two plain JSON requests per invocation. Implements the client's `FetchLike` plus
// `headers.get` (used by `vibem login` for the session cookie).
import type { FetchInit, FetchResponseLike } from '@vibem/shared/light';

export interface NodeFetchResponse extends FetchResponseLike {
  headers: { get(name: string): string | null };
}

/**
 * TLS options for the master's internal CA (task VM-34): a run session gets the CA as `VIBEM_CA_FILE` and reaches the
 * master by whatever address its network allows (the node's master URL, the egress sidecar's forward), which need not
 * be in the certificate. Like the node's own channel, the CA is pinned and the host name not checked: the private CA
 * issues only the master's certificate.
 */
export function pinnedCaOptions(ca: string | undefined): { ca?: string; checkServerIdentity?: () => undefined } {
  return ca ? { ca, checkServerIdentity: () => undefined } : {};
}

/** The CA of `VIBEM_CA_FILE`, or undefined when unset or unreadable (then the system CAs apply). */
export async function readPinnedCa(env: Readonly<Record<string, string | undefined>>): Promise<string | undefined> {
  const file = env.VIBEM_CA_FILE?.trim();
  if (!file) return undefined;
  try {
    const pem = await (await import('node:fs/promises')).readFile(file, 'utf8');
    return pem.includes('BEGIN CERTIFICATE') ? pem : undefined;
  } catch {
    return undefined;
  }
}

/** `nodeFetch` that trusts `ca` (pinned, see {@link pinnedCaOptions}) for https URLs. */
export const pinnedFetch =
  (ca: string | undefined) =>
  (url: string, init: FetchInit): Promise<NodeFetchResponse> =>
    nodeFetch(url, init, ca);

export async function nodeFetch(url: string, init: FetchInit, ca?: string): Promise<NodeFetchResponse> {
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
      {
        method: init.method,
        headers,
        agent: false,
        ...(init.signal ? { signal: init.signal } : {}),
        ...(u.protocol === 'https:' ? pinnedCaOptions(ca) : {}),
      },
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

/**
 * A WHATWG `fetch` for the CLI's raw requests (binary bodies, streamed responses) that trusts the pinned CA (task
 * VM-34): the global fetch cannot pin a CA without checking the host name. Other URLs and no CA: the global fetch.
 */
export function pinnedRawFetch(ca: string): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const u = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    if (u.protocol !== 'https:') return fetch(input, init);
    const https = await import('node:https');
    const { Readable } = await import('node:stream');
    const body = init?.body;
    const streaming =
      body !== undefined &&
      body !== null &&
      typeof body === 'object' &&
      Symbol.asyncIterator in body &&
      !(body instanceof Uint8Array);
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => (headers[k] = v));
    if (body instanceof Uint8Array) headers['content-length'] = String(body.length);
    return new Promise<Response>((resolve, reject) => {
      const req = https.request(
        u,
        {
          method: init?.method ?? 'GET',
          headers,
          agent: false,
          ...(init?.signal ? { signal: init.signal } : {}),
          ...pinnedCaOptions(ca),
        },
        (res) => {
          const status = res.statusCode ?? 0;
          const out = new Headers();
          for (const [k, v] of Object.entries(res.headers)) {
            if (v !== undefined) for (const one of Array.isArray(v) ? v : [v]) out.append(k, String(one));
          }
          const empty = status === 204 || status === 304 || init?.method === 'HEAD';
          if (empty) res.resume();
          resolve(
            new Response(empty ? null : (Readable.toWeb(res) as ReadableStream<Uint8Array>), {
              status,
              statusText: res.statusMessage ?? '',
              headers: out,
            }),
          );
        },
      );
      req.on('error', reject);
      if (streaming) {
        void (async () => {
          try {
            for await (const chunk of body as AsyncIterable<Uint8Array>) {
              if (!req.write(chunk)) await new Promise<void>((done) => req.once('drain', done));
            }
            req.end();
          } catch (err) {
            req.destroy(err instanceof Error ? err : new Error(String(err)));
          }
        })();
      } else if (body instanceof Uint8Array) req.end(Buffer.from(body));
      else if (body === undefined || body === null) req.end();
      else {
        void new Response(body).arrayBuffer().then((data) => req.end(Buffer.from(data)), reject);
      }
    });
  }) as typeof fetch;
}
