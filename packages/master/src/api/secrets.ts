import { filtersOf, routes } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import type { EventBus } from '../events/bus.js';
import { HttpError } from '../errors.js';
import { DEPLOY_KEY_SECRET_PREFIX } from '../git/ssh.js';
import type { SecretVault } from '../secrets/vault.js';
import { actorOf } from './actor.js';
import { pageList } from './list.js';
import { checkVersion, registerRoute, type RegisterDeps } from './register.js';

/**
 * Deploy keys (`VIBEM_DEPLOY_KEY_<project>`) are system secrets owned by `vibem git key show|rotate`: replacing or
 * deleting one here would silently break the project's SSH remotes (task 345).
 */
function refuseSystemSecret(name: string): void {
  if (name.startsWith(DEPLOY_KEY_SECRET_PREFIX)) {
    throw HttpError.conflict(`${name} is a project deploy key; manage it with \`vibem git key rotate\``);
  }
}

/** `GET|POST /secrets`, `DELETE /secrets/:name` (owner only; values are write-only, API.md "Global"). */
export function registerSecretRoutes(
  api: FastifyInstance,
  deps: RegisterDeps,
  vault: SecretVault,
  events?: EventBus,
): void {
  registerRoute(api, routes.listSecrets, deps, ({ query, principal }) =>
    pageList(vault.list(), query, principal, { filters: filtersOf(routes.listSecrets), sort: (s) => [s.name] }),
  );
  // Writes and their audit events commit together (SPEC §17.3).
  const atomic = <T>(fn: () => T): T => (events ? events.atomic(fn) : fn());
  registerRoute(api, routes.putSecret, deps, ({ body, principal, ifMatch }) => {
    refuseSystemSecret(body.name);
    // If-Match on a replace: the secret must exist at that version (a missing secret fails the precondition too).
    if (ifMatch !== undefined) {
      const existing = vault.get(body.name);
      if (!existing) throw HttpError.notFound('secret not found (If-Match needs an existing secret)');
      checkVersion(existing, ifMatch);
    }
    const project_ids = body.project_ids?.map((ref) => {
      const project = deps.repos.projects.resolve(ref);
      if (!project) throw HttpError.notFound(`project not found: ${ref.slice(0, 64)}`);
      return project.id;
    });
    const secret = atomic(() => {
      const stored = vault.put({ name: body.name, value: body.value, ...(project_ids ? { project_ids } : {}) });
      events?.publish({
        type: 'secret.put',
        actor: actorOf(principal),
        summary: `secret ${stored.name} set`,
        data: { name: stored.name },
      });
      return stored;
    });
    return secret;
  });
  registerRoute(api, routes.deleteSecret, deps, ({ params, principal, expectVersion }) => {
    refuseSystemSecret(params.name);
    const existing = vault.get(params.name);
    if (existing) expectVersion(existing);
    return atomic(() => {
      if (!vault.delete(params.name)) throw HttpError.notFound('secret not found');
      events?.publish({
        type: 'secret.deleted',
        actor: actorOf(principal),
        summary: `secret ${params.name} deleted`,
        data: { name: params.name },
      });
      return { ok: true as const };
    });
  });
}
