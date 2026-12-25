import { filtersOf, routes, type ApiToken } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import type { LiveLogins } from '../auth/live-logins.js';
import type { TokenService } from '../auth/tokens.js';
import type { Repositories } from '../db/index.js';
import { HttpError } from '../errors.js';
import type { EventBus } from '../events/bus.js';
import { actorOf } from './actor.js';
import { pageList } from './list.js';
import { registerRoute, type RegisterDeps } from './register.js';

/** Project a token is confined to (`controller:<ULID>`), for the audit entry's project. */
function tokenProject(token: ApiToken): string | null {
  const m = /^controller:([0-9A-Z]{26})$/.exec(token.scope);
  return m?.[1] ?? null;
}

/**
 * `GET|POST /tokens`, `PATCH|DELETE /tokens/:id` (owner only, API.md "Global"). Creation, renaming (display name only,
 * task VM-105) and revocation are audited.
 */
export function registerTokenRoutes(
  api: FastifyInstance,
  deps: RegisterDeps & { repos: Pick<Repositories, 'apiTokens'> },
  tokens: TokenService,
  events?: EventBus,
  /** Open sockets, checked again after a deletion. */
  logins?: Pick<LiveLogins, 'recheck'>,
): void {
  registerRoute(api, routes.listTokens, deps, ({ query, principal }) =>
    pageList(tokens.list(), query, principal, {
      filters: filtersOf(routes.listTokens),
      sort: (t) => [t.created_at, t.id],
    }),
  );
  // Writes and their audit events commit together (SPEC §17.3).
  const atomic = <T>(fn: () => T): T => (events ? events.atomic(fn) : fn());
  registerRoute(api, routes.createToken, deps, ({ body, principal }) =>
    atomic(() => {
      const created = tokens.create(body);
      const { id, name, scope } = created.token;
      events?.publish({
        type: 'token.created',
        project_id: tokenProject(created.token),
        actor: actorOf(principal),
        summary: `API token ${name ? `"${name}" ` : ''}created (${scope})`,
        data: { id, name, scope },
      });
      return created;
    }),
  );
  registerRoute(api, routes.patchToken, deps, ({ params, body, principal, expectVersion }) =>
    atomic(() => {
      const token = deps.repos.apiTokens.get(params.id);
      if (!token) throw HttpError.notFound('token not found');
      expectVersion(token);
      if (body.name === token.name) return token;
      const renamed = deps.repos.apiTokens.update(token.id, { name: body.name })!;
      events?.publish({
        type: 'token.renamed',
        project_id: tokenProject(token),
        actor: actorOf(principal),
        summary: `API token renamed ${token.name ? `"${token.name}"` : '(unnamed)'} → ${body.name ? `"${body.name}"` : '(unnamed)'} (${token.scope})`,
        data: { id: token.id, from: token.name, name: body.name, scope: token.scope },
      });
      return renamed;
    }),
  );
  registerRoute(api, routes.deleteToken, deps, ({ params, principal, expectVersion }) => {
    const deleted = atomic(() => {
      const token = deps.repos.apiTokens.get(params.id);
      if (token) expectVersion(token);
      if (!token || !tokens.delete(params.id)) throw HttpError.notFound('token not found');
      events?.publish({
        type: 'token.revoked',
        project_id: tokenProject(token),
        actor: actorOf(principal),
        summary: `API token ${token.name ? `"${token.name}" ` : ''}revoked (${token.scope})`,
        data: { id: token.id, name: token.name, scope: token.scope },
      });
      return { ok: true as const };
    });
    logins?.recheck();
    return deleted;
  });
}
