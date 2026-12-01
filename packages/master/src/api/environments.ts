import { filtersOf, routes } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import type { DeploymentService } from '../environments/service.js';
import { actorOf } from './actor.js';
import { pageList } from './list.js';
import { registerRoute, type RegisterDeps } from './register.js';

/** Environments and deployments (SPEC §17.12, task 160). */
export function registerEnvironmentRoutes(api: FastifyInstance, deps: RegisterDeps, service: DeploymentService): void {
  registerRoute(api, routes.listEnvironments, deps, ({ params, query, principal }) =>
    pageList(service.list(params.id), query, principal, {
      filters: filtersOf(routes.listEnvironments),
      sort: (e) => [e.created_at, e.id],
    }),
  );
  registerRoute(api, routes.createEnvironment, deps, ({ params, body, principal }) =>
    service.create(params.id, body, actorOf(principal)),
  );
  registerRoute(api, routes.patchEnvironment, deps, ({ params, body, ifMatch, principal }) =>
    service.patch(params.id, body, ifMatch, actorOf(principal)),
  );
  registerRoute(api, routes.deleteEnvironment, deps, ({ params, principal }) =>
    service.delete(params.id, actorOf(principal)),
  );
  registerRoute(api, routes.deployEnvironment, deps, ({ params, body, principal }) =>
    service.deploy(params.id, actorOf(principal), body.source),
  );
  registerRoute(api, routes.recordDeployment, deps, ({ params, body, principal }) =>
    service.record(params.id, body, actorOf(principal)),
  );
  registerRoute(api, routes.rollbackEnvironment, deps, ({ params, body, principal }) =>
    service.rollback(params.id, actorOf(principal), body.to),
  );
  registerRoute(api, routes.listDeployments, deps, ({ params, query, principal }) =>
    pageList(service.deployments(params.id), query, principal, {
      filters: filtersOf(routes.listDeployments),
      sort: (d) => [d.created_at, d.id],
      order: 'desc',
    }),
  );
  registerRoute(api, routes.getDeployment, deps, ({ params }) => service.deployment(params.id));
}
