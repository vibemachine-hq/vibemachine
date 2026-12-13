import { routes, type NeedsMeList } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { registerRoute, type RegisterDeps } from './register.js';

/** `GET /needs-me` (task VM-1752): the owner's queue of open owner actions across projects. */
export function registerNeedsMeRoutes(api: FastifyInstance, deps: RegisterDeps, list: () => NeedsMeList): void {
  registerRoute(api, routes.getNeedsMe, deps, () => list());
}
