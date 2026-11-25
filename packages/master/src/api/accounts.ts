import { filtersOf, routes } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import type { AccountService } from '../accounts/index.js';
import { actorOf } from './actor.js';
import { pageList } from './list.js';
import { registerRoute, type RegisterDeps } from './register.js';

/** `/accounts[/:id]` (SPEC §4.9, task 41); `:id` is the ULID or the name. Owner only. */
export function registerAccountRoutes(api: FastifyInstance, deps: RegisterDeps, service: AccountService): void {
  registerRoute(api, routes.listAccounts, deps, ({ query, principal }) =>
    pageList(service.list(), query, principal, {
      filters: filtersOf(routes.listAccounts),
      sort: (a) => [a.priority, a.name],
    }),
  );
  registerRoute(api, routes.createAccount, deps, ({ body, principal }) => service.create(body, actorOf(principal)));
  registerRoute(api, routes.getAccount, deps, ({ params }) => service.load(params.id));
  registerRoute(api, routes.updateAccount, deps, ({ params, body, principal, expectVersion }) =>
    service.update(expectVersion(service.load(params.id)), body, actorOf(principal)),
  );
  registerRoute(api, routes.deleteAccount, deps, ({ params, principal, expectVersion }) => {
    service.delete(expectVersion(service.load(params.id)), actorOf(principal));
    return { ok: true as const };
  });
}
