import { routes } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import type { ToolLatestService } from '../tools/latest.js';
import { registerRoute, type RegisterDeps } from './register.js';

/** `/tools/catalog/:name/latest` (task VM-1268): the registry's newest version of a tool, and Check now. */
export function registerToolLatestRoutes(api: FastifyInstance, deps: RegisterDeps, latest: ToolLatestService): void {
  registerRoute(api, routes.getToolLatest, deps, ({ params }) => latest.get(params.name));
  registerRoute(api, routes.checkToolLatest, deps, ({ params }) => latest.check(params.name));
}
