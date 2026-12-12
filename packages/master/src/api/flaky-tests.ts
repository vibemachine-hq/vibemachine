import { filtersOf, routes } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { HttpError } from '../errors.js';
import type { FlakyTestService } from '../tasks/flaky-tests.js';
import { actorOf } from './actor.js';
import { pageList } from './list.js';
import { registerRoute, type RegisterDeps } from './register.js';

/**
 * The flaky-test registry (task VM-1669): `GET|POST /projects/:id/flaky-tests`, `PATCH /projects/:id/flaky-tests/:fid`
 * (the owner's quarantine; the route's scope is the owner only).
 */
export function registerFlakyTestRoutes(api: FastifyInstance, deps: RegisterDeps, service: FlakyTestService): void {
  const projectOf = (ref: string) => {
    const project = deps.repos.projects.resolve(ref);
    if (!project) throw HttpError.notFound('project not found');
    return project;
  };
  registerRoute(api, routes.listFlakyTests, deps, ({ params, query, principal }) =>
    pageList(service.list(projectOf(params.id).id), query, principal, {
      filters: filtersOf(routes.listFlakyTests),
      sort: (t) => [t.last_seen_at, t.id],
      order: 'desc',
    }),
  );
  registerRoute(api, routes.reportFlakyTest, deps, ({ params, body, principal }) => {
    const project = projectOf(params.id);
    const grant = principal?.grant;
    // A run reports for itself; others may name the run.
    const runId = grant?.kind === 'run' ? grant.run : (body.run_id ?? null);
    return service.report(project.id, body, runId);
  });
  registerRoute(api, routes.updateFlakyTest, deps, ({ params, body, principal }) =>
    service.quarantine(projectOf(params.id).id, params.fid, body, actorOf(principal)),
  );
}
