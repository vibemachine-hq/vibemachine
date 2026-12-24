import { filtersOf, routes } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import type { RunbookService } from '../runbooks/service.js';
import { actorOf } from './actor.js';
import { pageList } from './list.js';
import { registerRoute, type RegisterDeps } from './register.js';

/** `/projects/:id/runbooks`, `/runbooks/:id`, `/runbooks/:id/run` (SPEC §17.34, task 456). */
export function registerRunbookRoutes(api: FastifyInstance, deps: RegisterDeps, runbooks: RunbookService): void {
  registerRoute(api, routes.listRunbooks, deps, ({ params, query, principal }) =>
    pageList(runbooks.list(params.id), query, principal, {
      filters: filtersOf(routes.listRunbooks),
      sort: (r) => [r.name, r.id],
    }),
  );
  registerRoute(api, routes.createRunbook, deps, ({ params, body, principal }) =>
    runbooks.create(params.id, body, actorOf(principal)),
  );
  registerRoute(api, routes.getRunbook, deps, ({ params }) => runbooks.get(params.id));
  registerRoute(api, routes.patchRunbook, deps, ({ params, body, ifMatch, principal }) =>
    runbooks.patch(params.id, body, ifMatch, actorOf(principal)),
  );
  registerRoute(api, routes.deleteRunbook, deps, ({ params, ifMatch, principal }) =>
    runbooks.delete(params.id, actorOf(principal), ifMatch),
  );
  registerRoute(api, routes.runRunbook, deps, ({ params, body, principal }) =>
    runbooks.run(params.id, body, actorOf(principal)),
  );
}
