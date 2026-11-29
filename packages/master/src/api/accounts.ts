import { filtersOf, routes } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import type { AccountProbes, AccountService } from '../accounts/index.js';
import { HttpError } from '../errors.js';
import type { EventBus } from '../events/index.js';
import type { NodeService } from '../nodes/index.js';
import { actorOf } from './actor.js';
import { pageList } from './list.js';
import { registerRoute, type RegisterDeps } from './register.js';

/** `/accounts[/:id]` (SPEC §4.9, task 41); `:id` is the ULID or the name. Owner only. */
export function registerAccountRoutes(
  api: FastifyInstance,
  deps: RegisterDeps,
  service: AccountService,
  nodes?: NodeService,
  events?: EventBus,
  probes?: AccountProbes,
): void {
  // Limits refresh (task 541): one cheap provider call on a node, waits for its answer.
  registerRoute(api, routes.refreshAccountLimits, deps, async ({ params, body, principal }) => {
    if (!probes) throw new HttpError(503, 'unavailable', 'no node registry on this master');
    return probes.refresh(params.id, body, actorOf(principal));
  });
  // Device login on a node (task 281): node-local logins only; vault accounts store a fresh credential instead.
  registerRoute(api, routes.loginAccount, deps, async ({ params, body, principal }) => {
    if (!nodes) throw new HttpError(503, 'unavailable', 'no node registry on this master');
    const account = service.load(params.id);
    if (account.secret !== null) {
      throw HttpError.badRequest(
        `account ${account.name} uses the vault secret ${account.secret}: store a fresh credential with ` +
          `\`vibem secret set ${account.secret}\` (Claude: \`claude setup-token\`) instead of a node login`,
      );
    }
    const node = nodes.load(body.node);
    const prompt = await nodes.accountLogin(node.id, {
      id: account.id,
      name: account.name,
      provider: account.provider,
    });
    events?.publish({
      type: 'account.login_started',
      actor: actorOf(principal),
      node_id: node.id,
      summary: `login of account ${account.name} started on ${node.name}`,
      data: { account_id: account.id, node_id: node.id, expires_at: prompt.expires_at },
    });
    return { account_id: account.id, node_id: node.id, node_name: node.name, ...prompt };
  });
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
