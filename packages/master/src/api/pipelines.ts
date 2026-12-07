import { filtersOf, routes } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { projectRestriction } from '../auth/authorize.js';
import type { Principal } from '../auth/routes.js';
import type { PipelineCaller, PipelineService } from '../pipelines/service.js';
import { actorOf } from './actor.js';
import { pageList } from './list.js';
import { registerRoute, type RegisterDeps } from './register.js';

function callerOf(principal: Principal | null): PipelineCaller {
  const kind = principal?.grant.kind;
  return {
    actor: actorOf(principal),
    project: principal ? projectRestriction(principal.grant) : null,
    kind: kind === 'owner' || kind === 'controller' || kind === 'run' ? kind : 'other',
  };
}

/** `/pipelines`, `/pipelines/:id`, `/pipelines/:id/test` (SPEC §17.45, task VM-987). */
export function registerPipelineRoutes(api: FastifyInstance, deps: RegisterDeps, pipelines: PipelineService): void {
  registerRoute(api, routes.listPipelines, deps, ({ query, principal }) =>
    pageList(pipelines.list(query.project, callerOf(principal)), query, principal, {
      filters: filtersOf(routes.listPipelines),
      sort: (p) => [p.name, p.id],
    }),
  );
  registerRoute(api, routes.getPipeline, deps, ({ params, query, principal }) =>
    pipelines.get(params.id, query.project, callerOf(principal)),
  );
  registerRoute(api, routes.createPipeline, deps, ({ body, principal }) => pipelines.create(body, callerOf(principal)));
  registerRoute(api, routes.patchPipeline, deps, ({ params, query, body, ifMatch, principal }) =>
    pipelines.patch(params.id, body, ifMatch, query.project, callerOf(principal)),
  );
  registerRoute(api, routes.deletePipeline, deps, ({ params, query, principal }) =>
    pipelines.delete(params.id, query.project, callerOf(principal)),
  );
  registerRoute(api, routes.testPipeline, deps, ({ params, query, body, principal }) =>
    pipelines.test(params.id, body, query.project, callerOf(principal)),
  );
}
