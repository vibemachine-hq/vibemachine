import { routes } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import type { TokenService } from '../auth/tokens.js';
import { HttpError } from '../errors.js';
import { registerRoute, type RegisterDeps } from './register.js';

/** `GET|POST /tokens`, `DELETE /tokens/:id` (owner only, API.md "Global"). */
export function registerTokenRoutes(api: FastifyInstance, deps: RegisterDeps, tokens: TokenService): void {
  registerRoute(api, routes.listTokens, deps, () => ({ items: tokens.list() }));
  registerRoute(api, routes.createToken, deps, ({ body }) => tokens.create(body));
  registerRoute(api, routes.deleteToken, deps, ({ params }) => {
    if (!tokens.delete(params.id)) throw HttpError.notFound('token not found');
    return { ok: true as const };
  });
}
