/**
 * Browser session routes (SPEC §14.1, task 165): `/browsers`, `/projects/:id/browsers`, `/browsers/:id`, and the
 * owner's DevTools proxy `/browsers/:id/cdp/*` (HTTP + WebSocket through the master → node tunnel to port 9222 of
 * the session's container). CDP `/json/version` and `/json/list` answers name WebSocket URLs on the container's
 * address; the proxy rewrites them to the master, so `connectOverCDP('<master>/api/v1/browsers/<id>/cdp')` works.
 */
import { API_PREFIX, BROWSER_CDP_PORT, browserTarget, filtersOf, routes } from '@vibem/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { LiveLogins } from '../auth/live-logins.js';
import type { BrowserService } from '../browsers/service.js';
import { HttpError } from '../errors.js';
import type { NodeService } from '../nodes/index.js';
import { pageList } from './list.js';
import { forwardHeaders, previewProxy } from './preview.js';
import { registerRoute, type RegisterDeps } from './register.js';

export async function registerBrowserRoutes(
  api: FastifyInstance,
  deps: RegisterDeps,
  browsers: BrowserService,
  nodes: NodeService,
  logins: LiveLogins,
): Promise<void> {
  registerRoute(api, routes.listBrowsers, deps, async ({ query, principal }) =>
    pageList(await browsers.list(), query, principal, {
      filters: filtersOf(routes.listBrowsers),
      sort: (b) => [b.started_at, b.id],
    }),
  );
  registerRoute(api, routes.openBrowser, deps, ({ params, body }) => browsers.open(params.id, body));
  registerRoute(api, routes.closeBrowser, deps, ({ params }) => browsers.close(params.id));

  const { targets, http, ws } = previewProxy(logins);
  const check = async (request: FastifyRequest) => {
    const grant = request.principal?.grant;
    if (!grant) throw new HttpError(401, 'unauthorized', 'authentication required');
    if (grant.kind !== 'owner') throw new HttpError(403, 'forbidden', 'browser sessions are for the owner');
    const { id } = request.params as { id: string };
    const nodeId = await browsers.nodeOf(id.toUpperCase());
    const prefix = `${API_PREFIX}/browsers/${id}/cdp`;
    const rest = request.url.startsWith(prefix) ? request.url.slice(prefix.length) : '/';
    targets.set(request, {
      runId: browserTarget(id.toUpperCase()),
      port: BROWSER_CDP_PORT,
      prefix,
      path: rest.startsWith('/') ? rest : `/${rest}`,
      tunnel: nodes.tunnel(nodeId),
      sandbox: false,
      login: request.principal,
    });
  };
  /**
   * `/json/version`, `/json/list`, `/json/new` (GET or PUT) and `/json/activate/<id>` answers name the container's
   * WebSocket address: point them at the master instead (task 363).
   */
  const httpOrJson = async (request: FastifyRequest, reply: FastifyReply) => {
    const t = targets.get(request)!;
    if ((request.method !== 'GET' && request.method !== 'PUT') || !CDP_JSON.test(t.path)) return http(request, reply);
    const res = await t.tunnel.http({
      runId: t.runId,
      port: t.port,
      method: request.method,
      path: t.path,
      headers: forwardHeaders(request, t.prefix),
    });
    const chunks: Buffer[] = [];
    for await (const c of res.body) chunks.push(Buffer.from(c as Buffer));
    const text = rewriteCdpJson(Buffer.concat(chunks).toString('utf8'), request.protocol, request.host, t.prefix);
    return reply.status(res.status).type('application/json').send(text);
  };
  await api.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('*', (_request, payload, done) => done(null, payload));
    for (const url of ['/browsers/:id/cdp', '/browsers/:id/cdp/*']) {
      scope.route({ method: 'GET', url, preValidation: check, handler: httpOrJson, wsHandler: ws });
      scope.route({ method: 'PUT', url, preValidation: check, handler: httpOrJson });
      scope.route({ method: ['POST', 'DELETE'], url, preValidation: check, handler: http });
    }
  });
}

/** CDP HTTP endpoints whose JSON names WebSocket URLs (`/json`, `/json/version|list|new`, `/json/activate/<id>`). */
export const CDP_JSON = /^\/json(\/version|\/list|\/new|\/activate\/[^/?]+)?\/?(\?.*)?$/;

/**
 * Points the WebSocket URLs of CDP `/json/version` / `/json/list` (`ws://172.17.0.9:9222/devtools/…`, and the
 * `ws=172.17.0.9:9222/devtools/…` of `devtoolsFrontendUrl`) at the master's proxy prefix.
 */
export function rewriteCdpJson(text: string, protocol: string, host: string, prefix: string): string {
  const ws = `${protocol === 'https' ? 'wss' : 'ws'}://${host}${prefix}`;
  return text
    .replace(/wss?:\/\/[^/"\s]+\/devtools\//g, `${ws}/devtools/`)
    .replace(/([?&]wss?=)[^/"&\s]+\/devtools\//g, `$1${host}${prefix}/devtools/`);
}
