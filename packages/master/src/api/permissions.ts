import {
  CAPABILITIES,
  PERMISSION_ROLES,
  ROLE_LABELS,
  effectivePermissions,
  routes,
  type PermissionsDoc,
  type PermissionsView,
} from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { HttpError } from '../errors.js';
import type { Repositories } from '../db/index.js';
import { registerRoute, type RegisterDeps } from './register.js';

const BY_ID = new Map(CAPABILITIES.map((c) => [c.id, c]));

/**
 * `GET /permissions` (task VM-897): effective permissions per role with the deciding layer. Runs and project
 * controllers see their own project's layer only. Writes go through the config routes, where `permissions.*` is a
 * strict owner key.
 */
export function registerPermissionRoutes(
  api: FastifyInstance,
  deps: RegisterDeps & { repos: Pick<Repositories, 'config'> },
): void {
  registerRoute(api, routes.getPermissions, deps, ({ query, principal }) => {
    const grant = principal?.grant;
    const own = grant?.kind === 'run' ? grant.project : grant?.kind === 'controller' ? grant.project : null;
    let project = query.project ? deps.repos.projects.resolve(query.project) : undefined;
    if (query.project && !project) throw HttpError.notFound('project not found');
    if (own) {
      if (project && project.id !== own) throw new HttpError(403, 'forbidden', 'only your own project');
      project ??= deps.repos.projects.get(own);
    }
    const layers = {
      global: (deps.repos.config.get()?.data as { permissions?: PermissionsDoc } | undefined)?.permissions,
      project: (project?.config_overrides as { permissions?: PermissionsDoc } | undefined)?.permissions,
    };
    const changedOnly = query.changed === '1' || query.changed === 'true';
    const view: PermissionsView = {
      project_id: project?.id ?? null,
      roles: (query.role ? [query.role] : PERMISSION_ROLES).map((role) => {
        const entries = effectivePermissions(layers, role).map((e) => {
          const cap = BY_ID.get(e.capability)!;
          return {
            capability: e.capability,
            group: cap.group,
            label: cap.label,
            danger: cap.danger,
            value: e.value,
            source: e.source,
            key: e.key,
            default: e.default,
          };
        });
        const changed = entries.filter((e) => e.value !== e.default);
        return { role, label: ROLE_LABELS[role], changed: changed.length, entries: changedOnly ? changed : entries };
      }),
    };
    return view;
  });
}
