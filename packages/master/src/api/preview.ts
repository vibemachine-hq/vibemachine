/**
 * App previews through the tunnel (SPEC §17.10, task 158): `/api/v1/preview/<run>/<port>/<path>` proxies HTTP (any
 * method, streamed bodies) and WebSocket upgrades to `<port>` inside an active run, for the owner only, and only for
 * ports in the project's effective `preview.ports`.
 *
 * The previewed app is untrusted code written by an agent and is served from the master's origin, so:
 * - responses carry `Content-Security-Policy: sandbox …` without `allow-same-origin`: the page runs in an opaque
 *   origin, its scripts cannot read the master's cookies or call the API with the owner's session (requests from it
 *   carry `Origin: null` and are refused by the browser guard);
 * - the owner's credentials never reach the app: `Authorization` and `vibem_*` cookies are stripped from requests;
 * - the app cannot plant cookies on the master: `Set-Cookie` is confined to the preview path, without `Domain`, and
 *   `vibem_*` names are dropped; absolute-path redirects stay inside the preview prefix.
 * Limitation: in the sandbox, the app's own `fetch`/XHR to its backend carry no cookies and an opaque Origin — static
 * and server-rendered pages work fully; SPAs that call their API need a per-run preview origin:
 *
 * **Preview origins** (task 253, `VIBEM_PREVIEW_HOST=<suffix>`, needs a wildcard DNS name for the suffix): every
 * run port gets its own host `<run>-<port>.<suffix>` — its own origin and its own cookie jar (cookies ignore ports,
 * so a separate port would not isolate them). `GET /api/v1/preview-open/<run>/<port>` (owner) mints a single-use
 * token valid for a minute and redirects to `<run>-<port>.<suffix>/__vibem_preview?token=…`, which trades it for a
 * host-only `vibem_preview` cookie (12 h) and redirects to `/`. Requests to a preview host are proxied without the
 * sandbox and without path rewriting; they never reach the API (a root guard answers 404 for every other route on a
 * preview host), the master's own session cookie is host-only on the master's host and so never sent there, and
 * `vibem_*` cookies are stripped both ways. Without `VIBEM_PREVIEW_HOST`, preview-open redirects to the path mode.
 */
import { API_PREFIX, resolveConfig, routes, type ConfigOverrides } from '@vibem/shared';
import { randomBytes } from 'node:crypto';
import cookie from '@fastify/cookie';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { WebSocket } from 'ws';
import { SESSION_COOKIE, type LiveLogins, type Principal } from '../auth/index.js';
import type { Repositories } from '../db/index.js';
import { HttpError } from '../errors.js';
import type { NodeService } from '../nodes/index.js';
import type { TunnelClient } from '../nodes/tunnel.js';
import type { PreviewHost } from '../preview/host.js';
import { registerRoute, type RegisterDeps } from './register.js';

const ACTIVE = new Set(['starting', 'running']);
const HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
  'content-length',
]);
/** Sandbox without `allow-same-origin`: an opaque origin for the previewed app. */
export const PREVIEW_CSP =
  'sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads allow-popups-to-escape-sandbox';

export interface PreviewTarget {
  runId: string;
  port: number;
  prefix: string;
  path: string;
  tunnel: TunnelClient;
  /** Path mode (CSP sandbox); preview origins are served as they are. */
  sandbox: boolean;
  /** The owner's login behind the request; a relayed WebSocket ends with it (VM-2229). */
  login: Principal | null;
}

type PreviewDeps = { repos: Pick<Repositories, 'runs' | 'projects' | 'config'>; logins: LiveLogins };

/** The owner grant of a request, else 401/403. */
function owner(request: FastifyRequest) {
  const grant = request.principal?.grant;
  if (!grant) {
    throw new HttpError(
      401,
      'unauthorized',
      request.invalidToken ? 'invalid or expired API token' : 'authentication required',
    );
  }
  if (grant.kind !== 'owner') throw new HttpError(403, 'forbidden', 'previews are for the owner');
  return grant;
}

/** An active run on a node and a port in the project's `preview.ports`, else 400/404/409/403. */
function resolve(deps: PreviewDeps, runId: string, rawPort: string) {
  const port = Number(rawPort);
  if (!/^\d{1,5}$/.test(rawPort) || port < 1 || port > 65_535) throw HttpError.badRequest('invalid port');
  const run = deps.repos.runs.get(runId) ?? deps.repos.runs.get(runId.toUpperCase());
  if (!run) throw HttpError.notFound('run not found');
  if (!ACTIVE.has(run.status) || !run.node_id) {
    throw HttpError.conflict(`run ${run.id} is ${run.status}; previews need an active run`, {
      reason: 'run_not_active',
    });
  }
  const project = deps.repos.projects.resolve(run.project_id);
  const ports = resolveConfig({
    global: (deps.repos.config.get()?.data ?? {}) as ConfigOverrides,
    project: (project?.config_overrides ?? {}) as ConfigOverrides,
  }).config.preview.ports;
  if (!ports.includes(port)) {
    throw new HttpError(
      403,
      'forbidden',
      `port ${port} is not in preview.ports of the project (${ports.join(', ') || 'none'})`,
    );
  }
  return { run, port };
}

/** The one answer of a preview host without a valid preview token/session (task 263). */
const PREVIEW_UNAUTHORIZED = 'open this preview from VibeMachine (its link expired or is missing)';

/** Name of the preview-origin session cookie (host-only on the preview host; stripped before the app sees it). */
export const PREVIEW_COOKIE = 'vibem_preview';
const TOKEN_TTL_MS = 60_000;
const SESSION_TTL_MS = 12 * 3600_000;

interface PreviewGrant {
  runId: string;
  port: number;
  exp: number;
  /** The login that opened the preview. */
  login: Principal | null;
}

/**
 * Single-use preview tokens and the preview-origin sessions they open (in memory; task 253). Both end with the login
 * that opened the preview (VM-2229).
 */
export class PreviewSessions {
  private readonly tokens = new Map<string, PreviewGrant>();
  private readonly sessions = new Map<string, PreviewGrant>();

  constructor(
    private readonly logins: Pick<LiveLogins, 'alive'>,
    private readonly now: () => number = Date.now,
  ) {}

  mint(runId: string, port: number, login: Principal | null): string {
    this.sweep();
    const token = randomBytes(32).toString('base64url');
    this.tokens.set(token, { runId, port, login, exp: this.now() + TOKEN_TTL_MS });
    return token;
  }

  /** Trades a token for a session id, if the token is valid for this run and port. */
  redeem(token: string, runId: string, port: number): string | undefined {
    const t = this.tokens.get(token);
    this.tokens.delete(token);
    if (!t || t.exp < this.now() || t.runId !== runId || t.port !== port) return undefined;
    if (!this.logins.alive(t.login)) return undefined;
    const sid = randomBytes(32).toString('base64url');
    this.sessions.set(sid, { runId, port, login: t.login, exp: this.now() + SESSION_TTL_MS });
    return sid;
  }

  /** The live preview session of a cookie, if it is for this run and port. */
  find(sid: string | undefined, runId: string, port: number): Pick<PreviewGrant, 'login'> | undefined {
    const s = sid ? this.sessions.get(sid) : undefined;
    if (!s || s.exp < this.now() || s.runId !== runId || s.port !== port) return undefined;
    return this.logins.alive(s.login) ? s : undefined;
  }

  private sweep(): void {
    const now = this.now();
    for (const [k, v] of this.tokens) if (v.exp < now) this.tokens.delete(k);
    for (const [k, v] of this.sessions) if (v.exp < now) this.sessions.delete(k);
  }
}

export interface PreviewOriginOptions {
  /**
   * Host suffix of preview origins, read per request (config `preview.host`, `VIBEM_PREVIEW_HOST` or the sslip.io
   * default, task 271), e.g. `preview.vibem.lan`; null/undefined = path mode only.
   */
  hostSuffix?: () => string | null | undefined;
  sessions?: PreviewSessions;
}

/** `<run>-<port>.<suffix>` (any case, optional `:port`) → run id and port. */
export function parsePreviewHost(
  host: string | undefined,
  suffix: string,
): { runId: string; port: string } | undefined {
  if (!host) return undefined;
  const name = host.toLowerCase().replace(/:\d+$/, '');
  const m = /^([0-9a-z]{26})-(\d{1,5})\.(.+)$/.exec(name);
  return m && m[3] === suffix.toLowerCase() ? { runId: m[1]!.toUpperCase(), port: m[2]! } : undefined;
}

/** The proxy half shared by path previews and preview origins: target per request, HTTP and WebSocket relays. */
export function previewProxy(logins: LiveLogins) {
  const targets = new WeakMap<FastifyRequest, PreviewTarget>();
  const http = async (request: FastifyRequest, reply: FastifyReply) => {
    const t = targets.get(request)!;
    const res = await t.tunnel.http(
      {
        runId: t.runId,
        port: t.port,
        method: request.method,
        path: t.path,
        headers: forwardHeaders(request, t.prefix),
      },
      request.method === 'GET' || request.method === 'HEAD' ? undefined : (request.body as AsyncIterable<Uint8Array>),
    );
    reply.status(res.status);
    for (const [name, value] of responseHeaders(res.headers, t.prefix)) reply.header(name, value);
    if (t.sandbox) reply.header('content-security-policy', PREVIEW_CSP);
    else reply.removeHeader('content-security-policy');
    return reply.send(res.body);
  };

  const ws = (socket: WebSocket, request: FastifyRequest) => {
    const t = targets.get(request)!;
    const live = logins.watch(socket, t.login);
    const queued: { data: Buffer; binary: boolean }[] = [];
    let tunnelSocket: Awaited<ReturnType<TunnelClient['ws']>> | undefined;
    socket.on('message', (data: Buffer, isBinary: boolean) => {
      if (!live()) return;
      if (tunnelSocket) tunnelSocket.send(Buffer.from(data), isBinary);
      else queued.push({ data: Buffer.from(data), binary: isBinary });
    });
    let closeCode = 1000;
    socket.on('close', (code: number) => {
      if (code >= 1000 && code < 5000 && code !== 1005 && code !== 1006) closeCode = code;
      tunnelSocket?.close(closeCode);
    });
    t.tunnel
      .ws({
        runId: t.runId,
        port: t.port,
        method: 'GET',
        path: t.path,
        headers: forwardHeaders(request, t.prefix, true),
      })
      .then(
        (ts) => {
          tunnelSocket = ts;
          ts.onMessage = (data, binary) => {
            if (live()) socket.send(binary ? data : data.toString('utf8'));
          };
          ts.onClose = (code) => socket.close(code !== undefined && code !== 1005 && code !== 1006 ? code : 1000);
          // The browser left (VM-2323) or its login ended while the tunnel opened.
          if (!live()) return ts.close(closeCode);
          for (const q of queued.splice(0)) ts.send(q.data, q.binary);
        },
        (err: unknown) => socket.close(1011, (err as Error).message.slice(0, 120)),
      );
  };

  return { targets, http, ws };
}

export async function registerPreviewRoutes(
  api: FastifyInstance,
  deps: PreviewDeps,
  nodes: NodeService,
  origins: PreviewOriginOptions = {},
): Promise<void> {
  const { targets, http, ws } = previewProxy(deps.logins);
  const sessions = origins.sessions ?? new PreviewSessions(deps.logins);

  // Opens a preview: on its own origin when configured, else the sandboxed path (task 253).
  api.get('/preview-open/:run/:port', async (request, reply) => {
    owner(request);
    const { run: runId, port: rawPort } = request.params as { run: string; port: string };
    const { run, port } = resolve(deps, runId, rawPort);
    const suffix = origins.hostSuffix?.();
    if (!suffix) return reply.redirect(`${API_PREFIX}/preview/${run.id}/${port}/`, 302);
    const token = sessions.mint(run.id, port, request.principal);
    const masterPort = /:(\d+)$/.exec(request.host)?.[1];
    const host = `${run.id.toLowerCase()}-${port}.${suffix}${masterPort ? `:${masterPort}` : ''}`;
    return reply.redirect(`${request.protocol}://${host}/__vibem_preview?token=${encodeURIComponent(token)}`, 302);
  });

  /** Owner, active run on a connected node, allowed port — checked before any upgrade or body is read. */
  const check = async (request: FastifyRequest) => {
    owner(request);
    const { run: runId, port: rawPort } = request.params as { run: string; port: string };
    const { run, port } = resolve(deps, runId, rawPort);
    const prefix = `${API_PREFIX}/preview/${run.id}/${port}`;
    const url = request.url;
    const rest = url.startsWith(prefix) ? url.slice(prefix.length) : '/';
    targets.set(request, {
      runId: run.id,
      port,
      prefix,
      path: rest.startsWith('/') ? rest : `/${rest}`,
      tunnel: nodes.tunnel(run.node_id!),
      sandbox: true,
      login: request.principal,
    });
  };

  await api.register(async (scope) => {
    // Bodies are relayed as they arrive (any content type, no JSON parsing, no body limit beyond flow control).
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('*', (_request, payload, done) => done(null, payload));
    for (const url of ['/preview/:run/:port', '/preview/:run/:port/*']) {
      scope.route({ method: 'GET', url, preValidation: check, handler: http, wsHandler: ws });
      scope.route({
        method: ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
        url,
        preValidation: check,
        handler: http,
      });
    }
  });
}

/**
 * Preview origins (task 253): routes for `<run>-<port>.<suffix>` hosts on the root instance, and a guard that keeps
 * preview hosts away from every other route. Call at the root level (outside the `/api/v1` scope).
 */
/** The host of a run's preview, whatever the suffix: `<run>-<port>.<something>`. */
export const PREVIEW_HOST = /^[0-9a-zA-Z]{26}-\d{1,5}\..+$/i;

export async function registerPreviewHosts(
  root: FastifyInstance,
  deps: PreviewDeps,
  nodes: NodeService,
  suffixOf: () => string | null | undefined,
  sessions: PreviewSessions,
): Promise<void> {
  const { targets, http, ws } = previewProxy(deps.logins);
  // Any `<run>-<port>.<something>` host reaches the preview routes; the suffix is checked per request (it can change
  // with config `preview.host`, task 271).
  const hostRe = PREVIEW_HOST;
  const parse = (host: string | undefined) => {
    const suffix = suffixOf();
    return suffix ? parsePreviewHost(host, suffix) : undefined;
  };
  // A preview host never reaches anything but its proxy (the API, the UI, the node channel answer 404 there).
  root.addHook('onRequest', async (request, reply) => {
    if (!parse(request.headers.host)) return;
    if ((request.routeOptions.config as { previewHost?: boolean } | undefined)?.previewHost === true) return;
    return reply.code(404).send({ error: { code: 'not_found', message: 'not found' } });
  });
  const hostCheck = async (request: FastifyRequest, reply: FastifyReply) => {
    const parsed = parse(request.headers.host);
    if (!parsed) return reply.code(404).send({ error: { code: 'not_found', message: 'not found' } });
    // Authenticate before looking at the run or the port (task 263): without a valid preview token or session every
    // request gets the same 401, so a stranger learns neither whether a run exists nor the project's preview ports.
    const hostPort = Number(parsed.port);
    const path = request.url;
    if (path.startsWith('/__vibem_preview')) {
      const token = new URL(path, 'http://x').searchParams.get('token') ?? '';
      const sid = sessions.redeem(token, parsed.runId, hostPort);
      if (!sid) throw new HttpError(401, 'unauthorized', PREVIEW_UNAUTHORIZED);
      resolve(deps, parsed.runId, parsed.port);
      reply.setCookie(PREVIEW_COOKIE, sid, {
        path: '/',
        httpOnly: true,
        sameSite: 'lax',
        secure: request.protocol === 'https',
        maxAge: SESSION_TTL_MS / 1000,
      });
      return reply.redirect('/', 302);
    }
    const session = sessions.find(request.cookies?.[PREVIEW_COOKIE], parsed.runId, hostPort);
    if (!session) throw new HttpError(401, 'unauthorized', PREVIEW_UNAUTHORIZED);
    const { run, port } = resolve(deps, parsed.runId, parsed.port);
    const tunnel = nodes.tunnel(run.node_id!);
    targets.set(request, { runId: run.id, port, prefix: '', path, tunnel, sandbox: false, login: session.login });
    return undefined;
  };
  await root.register(async (scope) => {
    await scope.register(cookie);
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('*', (_request, payload, done) => done(null, payload));
    for (const url of ['/', '/*']) {
      const common = { url, constraints: { host: hostRe }, config: { previewHost: true }, preValidation: hostCheck };
      scope.route({ ...common, method: 'GET', handler: http, wsHandler: ws });
      scope.route({ ...common, method: ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'], handler: http });
    }
  });
}

/** Request headers for the target: no hop-by-hop, no owner credentials, forwarding info added. */
export function forwardHeaders(request: FastifyRequest, prefix: string, ws = false): [string, string][] {
  const out: [string, string][] = [];
  const raw = request.raw.rawHeaders;
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const name = raw[i]!;
    const key = name.toLowerCase();
    if (HOP.has(key) || key === 'authorization' || key.startsWith('x-forwarded-')) continue;
    if (ws && key.startsWith('sec-websocket-') && key !== 'sec-websocket-protocol') continue;
    if (key === 'cookie') {
      const kept = raw[i + 1]!.split(';')
        .map((c) => c.trim())
        .filter((c) => c && !c.startsWith(`${SESSION_COOKIE}=`) && !/^vibem_/i.test(c));
      if (kept.length) out.push([name, kept.join('; ')]);
      continue;
    }
    out.push([name, raw[i + 1]!]);
  }
  out.push(['x-forwarded-prefix', prefix], ['x-forwarded-proto', request.protocol], ['x-forwarded-host', request.host]);
  return out;
}

/** Response headers for the browser: no hop-by-hop, cookies and redirects confined to the preview prefix. */
export function responseHeaders(headers: [string, string][], prefix: string): [string, string[] | string][] {
  const out = new Map<string, string[]>();
  const add = (k: string, v: string) => out.set(k, [...(out.get(k) ?? []), v]);
  for (const [name, value] of headers) {
    const key = name.toLowerCase();
    if (HOP.has(key) && key !== 'content-length') continue;
    if (key === 'set-cookie') {
      const cookie = confineCookie(value, prefix);
      if (cookie) add('set-cookie', cookie);
      continue;
    }
    if (key === 'location' && value.startsWith('/') && !value.startsWith('//')) {
      add('location', `${prefix}${value}`);
      continue;
    }
    add(key, value);
  }
  return [...out].map(([k, v]) => [k, k === 'set-cookie' ? v : v.join(', ')]);
}

/** `Set-Cookie` of the app: `Path` forced under the prefix, `Domain` removed, master cookie names refused. */
export function confineCookie(value: string, prefix: string): string | undefined {
  const [pair, ...attrs] = value.split(';');
  const name = (pair ?? '').split('=')[0]!.trim();
  if (!name || /^vibem_/i.test(name) || /^__(?:host|secure)-/i.test(name)) return undefined;
  const kept = attrs.map((a) => a.trim()).filter((a) => a && !/^(?:path|domain)\s*=/i.test(a));
  let path = `${prefix}/`;
  const declared = attrs.map((a) => a.trim()).find((a) => /^path\s*=/i.test(a));
  if (declared) {
    const p = declared.split('=')[1]?.trim() ?? '/';
    if (p.startsWith('/')) path = `${prefix}${p}`;
  }
  return [pair!.trim(), `Path=${path}`, ...kept].join('; ');
}

/** `GET /settings/preview` and `POST /settings/preview/check-dns` (task 271). */
export function registerPreviewSettingsRoutes(api: FastifyInstance, deps: RegisterDeps, host: PreviewHost): void {
  registerRoute(api, routes.getPreviewSettings, deps, () => host.state());
  registerRoute(api, routes.checkPreviewDns, deps, () => host.checkDns());
}
