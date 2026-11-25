import { filtersOf, routes } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { HttpError } from '../errors.js';
import { MCP_INSTALL_JOB, nodeInstallable, type McpService } from '../mcp/index.js';
import type { JobService } from '../jobs/index.js';
import { actorOf } from './actor.js';
import type { Repositories } from '../db/index.js';
import { pageList } from './list.js';
import { registerRoute, type RegisterDeps } from './register.js';

/** `/mcp`, `/mcp/:name`, `/mcp/import`, `/mcp/:name/check(s)` and `/projects/:id/mcp` (SPEC §13, tasks 40, 136, 137). */
export function registerMcpRoutes(
  api: FastifyInstance,
  deps: RegisterDeps & { repos: Pick<Repositories, 'projects'> },
  mcp: McpService,
  jobs?: JobService,
): void {
  registerRoute(api, routes.listMcp, deps, ({ query, principal }) =>
    pageList(mcp.list(), query, principal, { filters: filtersOf(routes.listMcp), sort: (m) => [m.name] }),
  );
  registerRoute(api, routes.getMcp, deps, ({ params }) => mcp.get(params.name));
  registerRoute(api, routes.createMcp, deps, ({ body }) => mcp.create(body));
  registerRoute(api, routes.patchMcp, deps, ({ params, body, ifMatch }) => mcp.patch(params.name, body, ifMatch));
  registerRoute(api, routes.deleteMcp, deps, ({ params }) => mcp.delete(params.name));
  registerRoute(api, routes.importMcp, deps, ({ body }) => mcp.import(body));
  registerRoute(api, routes.checkMcp, deps, ({ params, body }) => mcp.check(params.name, body));
  registerRoute(api, routes.installMcp, deps, ({ params, body, principal }) => {
    if (!jobs) throw new HttpError(503, 'unavailable', 'jobs are not available on this master');
    const entry = mcp.get(params.name);
    if (!nodeInstallable(entry)) {
      throw HttpError.badRequest(
        `${entry.name} has no node install (install.kind npx, uvx or pip with a package and a pinned version)`,
      );
    }
    const { job } = jobs.enqueue({
      kind: MCP_INSTALL_JOB,
      scope: 'global',
      runs_on: 'master',
      params: { name: entry.name, ...(body.node ? { node: body.node } : {}) },
      max_attempts: 1,
      created_by: actorOf(principal),
    });
    return { job_id: job.id, job };
  });
  registerRoute(api, routes.getMcpChecks, deps, ({ params }) => mcp.checks(params.name));
  registerRoute(api, routes.getProjectMcp, deps, ({ params, query }) => {
    const project = deps.repos.projects.resolve(params.id);
    if (!project) throw HttpError.notFound('project not found');
    return mcp.forProject(project, query.mode, query.provider, query.node);
  });
}
