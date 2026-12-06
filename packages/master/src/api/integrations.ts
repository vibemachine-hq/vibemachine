/**
 * Integrations API (SPEC §17.44, task VM-817): list/show for the owner and controllers (a project controller sees the
 * integrations its project may use), add/change/remove and Test connection. Credentials are refs: answers carry vault
 * secret names only. The global controller may rename, enable/disable, narrow kinds and test; where a credential goes
 * (url, auth, allowed projects, settings) stays the owner's unless `permissions` open `integrations.edit`.
 */
import { filtersOf, routes } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import type { LiveSmokeService } from '../integrations/live-smoke.js';
import type { IntegrationService } from '../integrations/service.js';
import { HttpError } from '../errors.js';
import { actorOf } from './actor.js';
import { pageList } from './list.js';
import { ownerOnlyFields, permissionOpens } from './owner-only.js';
import { registerRoute, type RegisterDeps } from './register.js';

export function registerIntegrationRoutes(
  api: FastifyInstance,
  deps: RegisterDeps,
  integrations: IntegrationService,
  smoke?: LiveSmokeService,
): void {
  const viewerOf = (principal: { grant: { kind: string; project?: string | null } } | null) =>
    principal?.grant.kind === 'controller' ? { projectId: principal.grant.project ?? null } : {};

  registerRoute(api, routes.listIntegrations, deps, ({ query, principal }) =>
    pageList(integrations.list(viewerOf(principal)), query, principal, {
      filters: filtersOf(routes.listIntegrations),
      sort: (i) => [i.created_at, i.id],
    }),
  );
  registerRoute(api, routes.getIntegration, deps, ({ params, principal }) =>
    integrations.get(params.ref, viewerOf(principal)),
  );
  registerRoute(api, routes.createIntegration, deps, ({ body, principal }) =>
    integrations.create(body, actorOf(principal)),
  );
  registerRoute(api, routes.patchIntegration, deps, ({ params, body, ifMatch, principal, request }) => {
    if (principal?.grant.kind !== 'owner') {
      // Credentials stay the owner's always; where they are sent and who may use them unless permissions open it.
      ownerOnlyFields(body, ['auth']);
      ownerOnlyFields(body, ['url', 'allowed_projects', 'settings'], permissionOpens(request, 'integrations.edit'));
    }
    return integrations.patch(params.ref, body, ifMatch, actorOf(principal));
  });
  registerRoute(api, routes.deleteIntegration, deps, ({ params, query, principal, request }) => {
    if (principal?.grant.kind !== 'owner' && query.delete_secret === true) {
      ownerOnlyFields(query, ['delete_secret'], permissionOpens(request, 'secrets.write'));
    }
    return integrations.delete(params.ref, actorOf(principal), { deleteSecret: query.delete_secret === true });
  });
  registerRoute(api, routes.testIntegration, deps, ({ params, principal }) =>
    integrations.test(params.ref, actorOf(principal)),
  );
  registerRoute(api, routes.getIntegrationProviders, deps, () => ({ items: integrations.providers() }));
  registerRoute(api, routes.testIntegrationDraft, deps, ({ body }) => integrations.testDraft(body));
  // Live smoke (§17.44.9, VM-822): the master calls the providers with the SMOKE_* test-account secrets.
  registerRoute(api, routes.runIntegrationSmoke, deps, ({ body, principal }) => {
    if (!smoke) throw new HttpError(503, 'unavailable', 'live smoke needs the secrets vault');
    return smoke.run(body.providers, actorOf(principal));
  });
  registerRoute(api, routes.getIntegrationSmoke, deps, () => smoke?.last() ?? null);
  registerRoute(api, routes.getProjectIntegrations, deps, ({ target }) => {
    if (target.kind !== 'project') throw HttpError.notFound('project not found');
    return integrations.roles(target.id);
  });
}
