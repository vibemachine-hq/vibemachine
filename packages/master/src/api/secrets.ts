import { routes } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import type { EventBus } from '../events/bus.js';
import { HttpError } from '../errors.js';
import type { SecretVault } from '../secrets/vault.js';
import { registerRoute, type RegisterDeps } from './register.js';

/** `GET|POST /secrets`, `DELETE /secrets/:name` (owner only; values are write-only, API.md "Global"). */
export function registerSecretRoutes(
  api: FastifyInstance,
  deps: RegisterDeps,
  vault: SecretVault,
  events?: EventBus,
): void {
  registerRoute(api, routes.listSecrets, deps, () => ({ items: vault.list() }));
  registerRoute(api, routes.putSecret, deps, ({ body }) => {
    const project_ids = body.project_ids?.map((ref) => {
      const project = deps.repos.projects.resolve(ref);
      if (!project) throw HttpError.notFound(`project not found: ${ref.slice(0, 64)}`);
      return project.id;
    });
    const secret = vault.put({ name: body.name, value: body.value, ...(project_ids ? { project_ids } : {}) });
    events?.publish({
      type: 'secret.put',
      actor: 'owner',
      summary: `secret ${secret.name} set`,
      data: { name: secret.name },
    });
    return secret;
  });
  registerRoute(api, routes.deleteSecret, deps, ({ params }) => {
    if (!vault.delete(params.name)) throw HttpError.notFound('secret not found');
    events?.publish({
      type: 'secret.deleted',
      actor: 'owner',
      summary: `secret ${params.name} deleted`,
      data: { name: params.name },
    });
    return { ok: true as const };
  });
}
