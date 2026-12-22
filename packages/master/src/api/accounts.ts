import { filtersOf, routes } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import {
  nodeLoginProvider,
  type AccountLoginChecks,
  type AccountProbes,
  type AccountService,
  type SetupTokens,
} from '../accounts/index.js';
import { HttpError } from '../errors.js';
import type { EventBus } from '../events/index.js';
import type { ProviderModels } from '../integrations/model-catalog.js';
import type { NodeService } from '../nodes/index.js';
import { actorOf } from './actor.js';
import { ownerOnlyFields, permissionOpens } from './owner-only.js';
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
  setupTokens?: SetupTokens,
  loginChecks?: AccountLoginChecks,
  models?: ProviderModels,
): void {
  // Limits refresh (task 541): one cheap provider call on a node, waits for its answer.
  registerRoute(api, routes.refreshAccountLimits, deps, async ({ params, body, principal }) => {
    if (!probes) throw new HttpError(503, 'unavailable', 'no node registry on this master');
    return probes.refresh(params.id, body, actorOf(principal));
  });
  // On-demand login check (VM-2209): the VM-2208 checks of every login of the account now; waits for the answers.
  registerRoute(api, routes.checkAccountLogin, deps, async ({ params }) => {
    if (!loginChecks) throw new HttpError(503, 'unavailable', 'no node registry on this master');
    const r = await loginChecks.checkNow(params.id);
    return { ...r, account: service.present(r.account) };
  });
  // Claude "Log in here" (task 545): `claude setup-token` on a node, the token straight into the vault.
  registerRoute(api, routes.startSetupToken, deps, ({ body, principal }) => {
    if (!setupTokens) throw new HttpError(503, 'unavailable', 'no node registry on this master');
    return setupTokens.start(body, actorOf(principal));
  });
  registerRoute(api, routes.finishSetupToken, deps, ({ params, body, principal }) => {
    if (!setupTokens) throw new HttpError(503, 'unavailable', 'no node registry on this master');
    return setupTokens.finish(params.login_id, body, actorOf(principal));
  });
  registerRoute(api, routes.cancelSetupToken, deps, ({ params }) => {
    if (!setupTokens) throw new HttpError(503, 'unavailable', 'no node registry on this master');
    return setupTokens.cancel(params.login_id);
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
      provider: nodeLoginProvider(account.provider),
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
  // The provider's Claude models for the pickers (VM-2218): what the daily read found, never a call.
  registerRoute(api, routes.getProviderModels, deps, () => models?.list() ?? { checked_at: null, models: [] });
  registerRoute(api, routes.listAccounts, deps, ({ query, principal }) =>
    pageList(
      service.list().map((a) => service.present(a)),
      query,
      principal,
      {
        filters: filtersOf(routes.listAccounts),
        sort: (a) => [a.priority, a.name],
      },
    ),
  );
  registerRoute(api, routes.createAccount, deps, async ({ body, principal }) =>
    service.present(await service.createChecked(body, actorOf(principal))),
  );
  registerRoute(api, routes.getAccount, deps, ({ params }) => service.present(service.load(params.id)));
  registerRoute(api, routes.updateAccount, deps, ({ params, body, principal, request, expectVersion }) => {
    // The global controller edits an account's metadata (task VM-346); its credential and the on/off switch (VM-739)
    // stay the owner's, unless a config layer explicitly allows its role `accounts.edit` (VM-917).
    if (principal?.grant.kind !== 'owner') {
      ownerOnlyFields(body, ['secret', 'credential', 'enabled'], permissionOpens(request, 'accounts.edit'));
    }
    return service.present(service.update(expectVersion(service.load(params.id)), body, actorOf(principal)));
  });
  registerRoute(api, routes.deleteAccount, deps, ({ params, principal, expectVersion }) => {
    service.delete(expectVersion(service.load(params.id)), actorOf(principal));
    return { ok: true as const };
  });
}
