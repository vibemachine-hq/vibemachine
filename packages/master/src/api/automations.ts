import { filtersOf, routes } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import type { AutomationService } from '../automations/index.js';
import { actorOf } from './actor.js';
import { pageList } from './list.js';
import { registerRoute, type RegisterDeps } from './register.js';

/** `/automations`, `/automations/:id`, `/automations/:id/executions` (SPEC §17.11, task 159; owner only). */
export function registerAutomationRoutes(
  api: FastifyInstance,
  deps: RegisterDeps,
  automations: AutomationService,
): void {
  registerRoute(api, routes.listAutomations, deps, ({ query, principal }) =>
    pageList(automations.list(), query, principal, {
      filters: filtersOf(routes.listAutomations),
      sort: (a) => [a.created_at, a.id],
    }),
  );
  registerRoute(api, routes.getAutomation, deps, ({ params }) => automations.get(params.id));
  registerRoute(api, routes.createAutomation, deps, ({ body, principal }) =>
    automations.create(body, actorOf(principal)),
  );
  registerRoute(api, routes.createAutomationFromTemplate, deps, ({ body, principal }) =>
    automations.createFromTemplate(body, actorOf(principal)),
  );
  registerRoute(api, routes.patchAutomation, deps, ({ params, body, ifMatch, principal }) =>
    automations.patch(params.id, body, ifMatch, actorOf(principal)),
  );
  registerRoute(api, routes.deleteAutomation, deps, ({ params, query, principal }) =>
    automations.delete(params.id, actorOf(principal), { deleteSecrets: query.delete_secret === true }),
  );
  registerRoute(api, routes.listAutomationExecutions, deps, ({ params, query, principal }) =>
    pageList(automations.executions(params.id), query, principal, {
      filters: filtersOf(routes.listAutomationExecutions),
      sort: (e) => [e.started_at, e.id],
      order: 'desc',
    }),
  );
}
