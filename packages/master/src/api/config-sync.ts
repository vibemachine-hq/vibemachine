import { routes } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import type { ConfigSync } from '../projects/config-sync.js';
import { registerRoute, type RegisterDeps } from './register.js';

/** `GET|POST /projects/:id/config-sync` (SPEC §17.25, task VM-24): status, sync now. */
export function registerConfigSyncRoutes(api: FastifyInstance, deps: RegisterDeps, sync: ConfigSync): void {
  registerRoute(api, routes.getConfigSync, deps, ({ params }) => sync.status(params.id));
  registerRoute(api, routes.runConfigSync, deps, ({ params }) => sync.sync(params.id));
}
