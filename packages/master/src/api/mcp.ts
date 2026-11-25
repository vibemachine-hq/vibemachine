import { filtersOf, routes } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { HttpError } from '../errors.js';
import type { McpService } from '../mcp/index.js';
import type { Repositories } from '../db/index.js';
import { pageList } from './list.js';
import { registerRoute, type RegisterDeps } from './register.js';

/** `/mcp`, `/mcp/:name` and `/projects/:id/mcp` (SPEC §13, task 40). Writes and checks: tasks 136/137. */
export function registerMcpRoutes(
  api: FastifyInstance,
  deps: RegisterDeps & { repos: Pick<Repositories, 'projects'> },
  mcp: McpService,
): void {
  registerRoute(api, routes.listMcp, deps, ({ query, principal }) =>
    pageList(mcp.list(), query, principal, { filters: filtersOf(routes.listMcp), sort: (m) => [m.name] }),
  );
  registerRoute(api, routes.getMcp, deps, ({ params }) => mcp.get(params.name));
  registerRoute(api, routes.getProjectMcp, deps, ({ params, query }) => {
    const project = deps.repos.projects.resolve(params.id);
    if (!project) throw HttpError.notFound('project not found');
    return mcp.forProject(project, query.mode, query.provider);
  });
}
