import { API_PREFIX, type RouteDef } from '@vibem/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { z } from 'zod';
import { authorize, resolveTarget, type AccessTarget } from '../auth/authorize.js';
import type { Principal } from '../auth/routes.js';
import type { Repositories } from '../db/index.js';
import { HttpError } from '../errors.js';

type Out<S> = S extends z.ZodType ? z.output<S> : undefined;

/** What a registry route handler receives: validated input and the authorised caller. */
export interface RouteCall<R extends RouteDef> {
  params: Out<R['params']>;
  query: Out<R['query']>;
  body: Out<R['body']>;
  /** Null only on public routes. */
  principal: Principal | null;
  /** The project the request targets (resolved once by the guard). */
  target: AccessTarget;
  request: FastifyRequest;
  reply: FastifyReply;
}

export type RouteHandler<R extends RouteDef> = (
  call: RouteCall<R>,
) => Promise<z.input<R['response']>> | z.input<R['response']>;

export interface RegisterDeps {
  repos: Pick<Repositories, 'projects' | 'tasks' | 'runs' | 'memory' | 'inbox'>;
}

function parse<S extends z.ZodType>(schema: S | undefined, value: unknown, where: string): unknown {
  if (!schema) return undefined;
  const res = schema.safeParse(value ?? (where === 'body' ? {} : value));
  if (!res.success) {
    const issues = res.error.issues.map((i) => ({
      path: [where, ...i.path.map(String)].join('.'),
      message: i.message,
    }));
    throw new HttpError(400, 'validation_failed', `invalid request ${where}`, issues);
  }
  return res.data;
}

/**
 * Registers a route from the shared registry (`packages/shared/src/api/routes.ts`) on the `/api/v1` scope. Every
 * request passes the scope guard before validation: 401 without (valid) credentials, 403 when the caller's scope is
 * not listed or a project-confined token targets another project, 404 when a confined token names a missing object.
 */
export function registerRoute<R extends RouteDef>(
  api: FastifyInstance,
  route: R,
  deps: RegisterDeps,
  handler: RouteHandler<R>,
): void {
  api.route({
    method: route.method,
    url: route.path,
    handler: async (request, reply) => {
      const raw = { params: request.params, query: request.query, body: request.body };
      let target: AccessTarget | undefined;
      const lazyTarget = () => (target ??= resolveTarget(route, raw, deps.repos));
      authorize(request.principal?.grant ?? null, route, lazyTarget, { invalidToken: request.invalidToken });
      const call = {
        params: parse(route.params, request.params, 'params'),
        query: parse(route.query, request.query, 'query'),
        body: parse(route.body, request.body, 'body'),
        principal: request.principal,
        target: lazyTarget(),
        request,
        reply,
      } as RouteCall<R>;
      const result = await handler(call);
      if (route.status) reply.status(route.status);
      return result;
    },
  });
}

/** Full URL path of a registry route (for logs and tests). */
export function routeUrl(route: Pick<RouteDef, 'path'>): string {
  return API_PREFIX + route.path;
}
