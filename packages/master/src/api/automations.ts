import { filtersOf, routes } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import type { AutomationService } from '../automations/index.js';
import { HttpError } from '../errors.js';
import { actorOf } from './actor.js';
import { ownerOnlyFields } from './owner-only.js';
import { pageList } from './list.js';
import { registerRoute, type RegisterDeps } from './register.js';

/**
 * `/automations`, `/automations/:id`, `/automations/:id/executions` (SPEC §17.11, task 159). Owner and global controller
 * (task VM-346, decision 60 relaxed for it): a controller's rule never deploys (deploys stay behind the owner's gate),
 * never stores a pasted secret value and never deletes a secret.
 */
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
  const controllerRule = (
    principal: { grant: { kind: string } } | null | undefined,
    then: { kind: string; secret?: unknown } | undefined,
  ) => {
    if (principal?.grant.kind === 'owner' || !then) return;
    if (then.kind === 'deploy') {
      throw new HttpError(403, 'forbidden', 'only the owner can create deploy automations', { field: 'then.kind' });
    }
    if (typeof then.secret === 'object' && then.secret !== null && 'value' in then.secret) {
      ownerOnlyFields({ 'then.secret': then.secret }, ['then.secret']);
    }
  };
  registerRoute(api, routes.createAutomation, deps, ({ body, principal }) => {
    controllerRule(principal, body.then);
    return automations.create(body, actorOf(principal));
  });
  registerRoute(api, routes.createAutomationFromTemplate, deps, ({ body, principal }) =>
    automations.createFromTemplate(body, actorOf(principal)),
  );
  registerRoute(api, routes.patchAutomation, deps, ({ params, body, ifMatch, principal }) => {
    controllerRule(principal, body.then);
    // A controller may not edit a deploy rule either.
    if (principal?.grant.kind !== 'owner') controllerRule(principal, automations.get(params.id).then);
    return automations.patch(params.id, body, ifMatch, actorOf(principal));
  });
  registerRoute(api, routes.deleteAutomation, deps, ({ params, query, principal }) => {
    if (principal?.grant.kind !== 'owner' && query.delete_secret === true) ownerOnlyFields(query, ['delete_secret']);
    return automations.delete(params.id, actorOf(principal), { deleteSecrets: query.delete_secret === true });
  });
  registerRoute(api, routes.listAutomationExecutions, deps, ({ params, query, principal }) =>
    pageList(automations.executions(params.id), query, principal, {
      filters: filtersOf(routes.listAutomationExecutions),
      sort: (e) => [e.started_at, e.id],
      order: 'desc',
    }),
  );
}
