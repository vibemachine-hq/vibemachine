/**
 * The built-in registry's HTTP API (task VM-292, SPEC §17.40): the subset of the OCI distribution spec Docker and
 * BuildKit use, served by the master on its own port (plain HTTP and, on the same port, TLS with the internal CA — the
 * address Docker trusts with the CA in `/etc/docker/certs.d/<host:port>/ca.crt`):
 *
 * - `GET /v2/` (auth check), `GET /v2/_catalog`
 * - `GET|HEAD /v2/<name>/blobs/<digest>` (with a single `Range`), `DELETE` (unlinks)
 * - `POST /v2/<name>/blobs/uploads/` (`?digest=` monolithic, `?mount=&from=` cross-repository mount), `GET|PATCH|PUT|
 *   DELETE /v2/<name>/blobs/uploads/<uuid>` (chunked with `Content-Range`, `PUT ?digest=` completes)
 * - `GET|HEAD|PUT|DELETE /v2/<name>/manifests/<tag|digest>` (image manifests and indexes, OCI and Docker v2)
 * - `GET /v2/<name>/tags/list` (`n`, `last`)
 *
 * Errors use the spec's `{errors: [{code, message, detail}]}`. No referrers API (404: clients fall back to tags).
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { OutgoingHttpHeaders } from 'node:http';
import { Readable } from 'node:stream';
import { registryAccess, type RegistryAccess, type RegistryAction, type RegistryAuthDeps } from './auth.js';
import { DIGEST_RE, MAX_MANIFEST_BYTES, RegistryError, validName, type RegistryStore } from './store.js';

export interface BuiltinRegistryHttpDeps extends RegistryAuthDeps {
  store: RegistryStore;
  /** Audit and debug lines (no secrets). */
  log?: (msg: string, data: Record<string, unknown>) => void;
}

const API_VERSION = { 'docker-distribution-api-version': 'registry/2.0' };

const ROUTES: { re: RegExp; kind: 'tags' | 'manifest' | 'uploads' | 'upload' | 'blob' }[] = [
  { re: /^\/v2\/(.+)\/tags\/list$/, kind: 'tags' },
  { re: /^\/v2\/(.+)\/manifests\/([^/]+)$/, kind: 'manifest' },
  { re: /^\/v2\/(.+)\/blobs\/uploads\/?$/, kind: 'uploads' },
  { re: /^\/v2\/(.+)\/blobs\/uploads\/([^/]+)$/, kind: 'upload' },
  { re: /^\/v2\/(.+)\/blobs\/([^/]+)$/, kind: 'blob' },
];

function sendError(reply: FastifyReply, err: RegistryError): FastifyReply {
  return reply
    .code(err.status)
    .headers(API_VERSION)
    .type('application/json')
    .send({ errors: [{ code: err.code, message: err.message, ...(err.detail ? { detail: err.detail } : {}) }] });
}

export function registerBuiltinRegistry(app: FastifyInstance, deps: BuiltinRegistryHttpDeps): void {
  void app.register(async (scope) => {
    // Blob chunks and manifests stay raw streams.
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('*', (_req, payload, done) => done(null, payload));
    const handler = (request: FastifyRequest, reply: FastifyReply) => serve(request, reply, deps);
    scope.route({
      method: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'],
      url: '/v2',
      exposeHeadRoute: false,
      handler,
    });
    scope.route({
      method: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'],
      url: '/v2/*',
      exposeHeadRoute: false,
      handler,
    });
  });
}

const challenge = (reply: FastifyReply) =>
  sendError(
    reply.header('www-authenticate', 'Basic realm="VibeMachine registry"'),
    new RegistryError(401, 'UNAUTHORIZED', 'authentication required'),
  );

async function serve(request: FastifyRequest, reply: FastifyReply, deps: BuiltinRegistryHttpDeps): Promise<unknown> {
  const url = new URL(request.url, 'http://x');
  const path = url.pathname;
  const method = request.method;
  const body = request.body as Readable | undefined;
  try {
    const access = registryAccess(request.headers.authorization, deps);
    if (path === '/v2' || path === '/v2/') {
      if (!access) return challenge(reply);
      return reply.headers(API_VERSION).type('application/json').send({});
    }
    if (path === '/v2/_catalog') {
      if (!access) return challenge(reply);
      if (!access.catalog) throw new RegistryError(403, 'DENIED', 'listing the catalog needs an owner token');
      const all = await deps.store.repositories();
      return paged(reply, url, all, 'repositories', '/v2/_catalog');
    }
    let kind: (typeof ROUTES)[number]['kind'] | undefined;
    let m: RegExpExecArray | null = null;
    for (const r of ROUTES) {
      m = r.re.exec(path);
      if (m) {
        kind = r.kind;
        break;
      }
    }
    if (!kind || !m) throw new RegistryError(404, 'NOT_FOUND', 'unknown registry path');
    const name = m[1]!;
    if (!validName(name)) throw new RegistryError(400, 'NAME_INVALID', `invalid repository name`);
    const need: RegistryAction =
      method === 'DELETE' ? 'delete' : method === 'GET' || method === 'HEAD' ? 'pull' : 'push';
    if (!access) {
      body?.resume();
      return challenge(reply);
    }
    if (!access.can(name, need)) {
      body?.resume();
      throw new RegistryError(403, 'DENIED', `no ${need} access to ${name}`);
    }
    const ref = m[2] ? decodeURIComponent(m[2]) : '';
    switch (kind) {
      case 'tags':
        return await tagsList(reply, url, deps.store, name, method);
      case 'manifest':
        return await manifest(request, reply, deps, access, name, ref);
      case 'uploads':
        return await startUpload(request, reply, deps, access, name, url);
      case 'upload':
        return await upload(request, reply, deps.store, name, ref, url);
      case 'blob':
        return await blob(request, reply, deps.store, access, name, ref);
    }
  } catch (err) {
    body?.resume();
    if (err instanceof RegistryError) return sendError(reply, err);
    request.log.error({ err, path }, 'registry request failed');
    return sendError(reply, new RegistryError(500, 'UNKNOWN', 'internal registry error'));
  }
}

function paged(reply: FastifyReply, url: URL, all: string[], key: string, base: string, extra: object = {}) {
  const nRaw = url.searchParams.get('n');
  const last = url.searchParams.get('last');
  let list = last ? all.filter((x) => x > last) : all;
  if (nRaw !== null) {
    const n = Number(nRaw);
    if (!Number.isInteger(n) || n < 0) throw new RegistryError(400, 'PAGINATION_NUMBER_INVALID', 'invalid n');
    if (list.length > n) {
      list = list.slice(0, n);
      const next = list[list.length - 1];
      if (next !== undefined) {
        reply.header('link', `<${base}?n=${n}&last=${encodeURIComponent(next)}>; rel="next"`);
      }
    }
  }
  return reply
    .headers(API_VERSION)
    .type('application/json')
    .send({ ...extra, [key]: list });
}

async function tagsList(reply: FastifyReply, url: URL, store: RegistryStore, name: string, method: string) {
  if (method !== 'GET') throw new RegistryError(405, 'UNSUPPORTED', 'method not allowed');
  if (!(await store.hasRepository(name))) throw new RegistryError(404, 'NAME_UNKNOWN', `repository ${name} not found`);
  return paged(reply, url, await store.tags(name), 'tags', `/v2/${name}/tags/list`, { name });
}

async function readAll(body: Readable | undefined, limit: number): Promise<Buffer> {
  if (!body) return Buffer.alloc(0);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of body) {
    size += (chunk as Buffer).length;
    if (size > limit) {
      body.resume();
      throw new RegistryError(413, 'SIZE_INVALID', 'request body too large');
    }
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

async function manifest(
  request: FastifyRequest,
  reply: FastifyReply,
  deps: BuiltinRegistryHttpDeps,
  access: RegistryAccess,
  name: string,
  ref: string,
) {
  const { store } = deps;
  const location = `/v2/${name}/manifests/`;
  switch (request.method) {
    case 'GET':
    case 'HEAD': {
      const found = await store.manifest(name, ref);
      if (!found || (asksToSkip(request, access, name) && !store.renewManifest(name, found.digest))) {
        throw new RegistryError(404, 'MANIFEST_UNKNOWN', `manifest ${ref} not found in ${name}`);
      }
      reply
        .headers(API_VERSION)
        .header('content-type', found.mediaType)
        .header('docker-content-digest', found.digest)
        .header('etag', `"${found.digest}"`)
        .header('content-length', found.body.length);
      if (request.method === 'HEAD') return endHead(reply);
      return reply.send(found.body);
    }
    case 'PUT': {
      const raw = await readAll(request.body as Readable | undefined, MAX_MANIFEST_BYTES);
      const digest = await store.putManifest(name, ref, raw, request.headers['content-type']);
      deps.log?.('registry manifest pushed', { name, ref, digest, who: access.who });
      return reply
        .code(201)
        .headers(API_VERSION)
        .header('location', `${location}${digest}`)
        .header('docker-content-digest', digest)
        .send();
    }
    case 'DELETE': {
      if (!(await store.deleteManifest(name, ref))) {
        throw new RegistryError(404, 'MANIFEST_UNKNOWN', `manifest ${ref} not found in ${name}`);
      }
      deps.log?.('registry manifest deleted', { name, ref, who: access.who });
      return reply.code(202).headers(API_VERSION).send();
    }
    default:
      throw new RegistryError(405, 'UNSUPPORTED', 'method not allowed');
  }
}

const uploadHeaders = (reply: FastifyReply, name: string, uuid: string, size: number) =>
  reply
    .headers(API_VERSION)
    .header('location', `/v2/${name}/blobs/uploads/${uuid}`)
    .header('docker-upload-uuid', uuid)
    .header('range', `0-${Math.max(0, size - 1)}`);

async function startUpload(
  request: FastifyRequest,
  reply: FastifyReply,
  deps: BuiltinRegistryHttpDeps,
  access: RegistryAccess,
  name: string,
  url: URL,
) {
  if (request.method !== 'POST') throw new RegistryError(405, 'UNSUPPORTED', 'method not allowed');
  const { store } = deps;
  const mount = url.searchParams.get('mount');
  const from = url.searchParams.get('from');
  if (mount && from && DIGEST_RE.test(mount) && access.can(from, 'pull') && (await store.mount(name, mount, from))) {
    (request.body as Readable | undefined)?.resume();
    return reply
      .code(201)
      .headers(API_VERSION)
      .header('location', `/v2/${name}/blobs/${mount}`)
      .header('docker-content-digest', mount)
      .send();
  }
  const up = await store.startUpload(name);
  const digest = url.searchParams.get('digest');
  if (digest) {
    // Monolithic upload: the whole blob in the POST body.
    const body = request.body as Readable | undefined;
    if (body) await store.append(name, up.uuid, body);
    try {
      await store.finish(name, up.uuid, digest);
    } catch (err) {
      await store.cancelUpload(name, up.uuid).catch(() => undefined);
      throw err;
    }
    return reply
      .code(201)
      .headers(API_VERSION)
      .header('location', `/v2/${name}/blobs/${digest}`)
      .header('docker-content-digest', digest)
      .send();
  }
  (request.body as Readable | undefined)?.resume();
  return uploadHeaders(reply.code(202), name, up.uuid, 0).send();
}

/** `Content-Range: <start>-<end>` (also `bytes <start>-<end>/<total>`); the start, or undefined. */
function rangeStart(header: string | undefined): number | undefined {
  if (!header) return undefined;
  const m = /(\d+)-(\d+)/.exec(header);
  if (!m) throw new RegistryError(400, 'BLOB_UPLOAD_INVALID', 'invalid Content-Range');
  return Number(m[1]);
}

async function upload(
  request: FastifyRequest,
  reply: FastifyReply,
  store: RegistryStore,
  name: string,
  uuid: string,
  url: URL,
) {
  const body = request.body as Readable | undefined;
  switch (request.method) {
    case 'GET': {
      const st = await store.upload(name, uuid);
      return uploadHeaders(reply.code(204), name, uuid, st.size).send();
    }
    case 'PATCH': {
      const st = await store.append(
        name,
        uuid,
        body ?? Readable.from([]),
        rangeStart(request.headers['content-range'] as string | undefined),
      );
      return uploadHeaders(reply.code(202), name, uuid, st.size).send();
    }
    case 'PUT': {
      const digest = url.searchParams.get('digest');
      if (!digest) throw new RegistryError(400, 'DIGEST_INVALID', 'digest query parameter missing');
      const length = Number(request.headers['content-length'] ?? 0);
      if (body && length !== 0) {
        await store.append(name, uuid, body, rangeStart(request.headers['content-range'] as string | undefined));
      } else body?.resume();
      await store.finish(name, uuid, digest);
      return reply
        .code(201)
        .headers(API_VERSION)
        .header('location', `/v2/${name}/blobs/${digest}`)
        .header('docker-content-digest', digest)
        .send();
    }
    case 'DELETE':
      await store.cancelUpload(name, uuid);
      return reply.code(204).headers(API_VERSION).send();
    default:
      throw new RegistryError(405, 'UNSUPPORTED', 'method not allowed');
  }
}

/**
 * Whether the request is a push asking what it can skip (VM-2444): Docker and BuildKit send a HEAD for each blob and
 * manifest first. What they find is renewed, so that a garbage collection before their manifest arrives keeps it.
 */
const asksToSkip = (request: FastifyRequest, access: RegistryAccess, name: string): boolean =>
  request.method === 'HEAD' && access.can(name, 'push');

async function blob(
  request: FastifyRequest,
  reply: FastifyReply,
  store: RegistryStore,
  access: RegistryAccess,
  name: string,
  digest: string,
) {
  switch (request.method) {
    case 'GET':
    case 'HEAD': {
      const size = await store.blobSize(name, digest, { renewed: asksToSkip(request, access, name) });
      if (size === null) throw new RegistryError(404, 'BLOB_UNKNOWN', `blob ${digest} not found in ${name}`);
      reply
        .headers(API_VERSION)
        .header('docker-content-digest', digest)
        .header('etag', `"${digest}"`)
        .header('accept-ranges', 'bytes')
        .header('content-type', 'application/octet-stream');
      const range = /^bytes=(\d+)-(\d*)$/.exec((request.headers.range as string | undefined) ?? '');
      if (range && request.method === 'GET') {
        const start = Number(range[1]);
        const end = range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
        if (start > end || start >= size) {
          return reply.code(416).header('content-range', `bytes */${size}`).send();
        }
        return reply
          .code(206)
          .header('content-range', `bytes ${start}-${end}/${size}`)
          .header('content-length', end - start + 1)
          .send(store.readBlob(digest, { start, end }));
      }
      reply.header('content-length', size);
      if (request.method === 'HEAD') return endHead(reply);
      return reply.send(store.readBlob(digest));
    }
    case 'DELETE':
      if (!(await store.deleteBlob(name, digest))) {
        throw new RegistryError(404, 'BLOB_UNKNOWN', `blob ${digest} not found in ${name}`);
      }
      return reply.code(202).headers(API_VERSION).send();
    default:
      throw new RegistryError(405, 'UNSUPPORTED', 'method not allowed');
  }
}

/**
 * Ends a HEAD response with the headers set so far: Fastify would replace Content-Length with 0 for the empty body,
 * and clients read the blob's or manifest's size from it.
 */
function endHead(reply: FastifyReply): FastifyReply {
  reply.hijack();
  reply.raw.writeHead(reply.statusCode, reply.getHeaders() as OutgoingHttpHeaders);
  reply.raw.end();
  return reply;
}

/**
 * Origin the master's own registry clients (tag lookup, catalog and cleanup) use for the built-in registry: requests
 * to it go through {@link inProcessFetch} into the app, never over the network or TLS.
 */
export const BUILTIN_REGISTRY_ORIGIN = 'https://builtin-registry.vibem.invalid';

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

/**
 * A `fetch` that serves {@link BUILTIN_REGISTRY_ORIGIN} in process (`app.inject`) with `authorization()` (a short-lived
 * master token) when the request has none, and hands every other URL to `fallback`.
 */
export function inProcessFetch(
  app: () => FastifyInstance | undefined,
  authorization: () => string,
  fallback: Fetch = (url, init) => fetch(url, init),
): Fetch {
  return async (url, init) => {
    const target = app();
    if (!url.startsWith(`${BUILTIN_REGISTRY_ORIGIN}/`) || !target) return fallback(url, init);
    const u = new URL(url);
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((v, k) => (headers[k] = v));
    headers.authorization ??= authorization();
    const res = await target.inject({
      method: (init.method ?? 'GET') as 'GET',
      url: u.pathname + u.search,
      headers,
      ...(typeof init.body === 'string' || init.body instanceof Uint8Array ? { payload: Buffer.from(init.body) } : {}),
    });
    const out = new Headers();
    for (const [k, v] of Object.entries(res.headers)) {
      if (v === undefined) continue;
      for (const one of Array.isArray(v) ? v : [String(v)]) out.append(k, one);
    }
    const empty = init.method === 'HEAD' || res.statusCode === 204 || res.statusCode === 304;
    return new Response(empty ? null : new Uint8Array(res.rawPayload), { status: res.statusCode, headers: out });
  };
}
