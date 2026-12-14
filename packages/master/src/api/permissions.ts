import {
  CAPABILITIES,
  PERMISSION_ROLES,
  ROLE_LABELS,
  effectivePermissions,
  routes,
  type PermissionsView,
} from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { HttpError } from '../errors.js';
import { liveLayers, PermissionService, wideningOf } from '../auth/permissions.js';
import type { Repositories } from '../db/index.js';
import { registerRoute, type RegisterDeps } from './register.js';

const BY_ID = new Map(CAPABILITIES.map((c) => [c.id, c]));

/**
 * `GET /permissions` (task VM-897): effective permissions per role with the deciding layer, and the danger switch that
 * preset that opened a controller's capability (`widened_by`, VM-1927/1928). Runs and project
 * controllers see their own project's layer only. Writes go through the config routes, where `permissions.*` is a
 * strict owner key.
 */
export function registerPermissionRoutes(
  api: FastifyInstance,
  deps: RegisterDeps & { repos: Pick<Repositories, 'config' | 'runs'>; now?: () => number },
): void {
  const now = deps.now ?? Date.now;
  registerRoute(api, routes.getPermissions, deps, ({ query, principal }) => {
    const grant = principal?.grant;
    const own = grant?.kind === 'run' ? grant.project : grant?.kind === 'controller' ? grant.project : null;
    // `?run=` (VM-900): that run's role and its permissions as fixed at its start (live when it has no snapshot).
    const run = query.run ? deps.repos.runs.get(query.run) : undefined;
    if (query.run && !run) throw HttpError.notFound('run not found');
    let project = query.project
      ? deps.repos.projects.resolve(query.project)
      : run
        ? deps.repos.projects.get(run.project_id)
        : undefined;
    if (query.project && !project) throw HttpError.notFound('project not found');
    if (run && project && run.project_id !== project.id) throw HttpError.badRequest('the run is not of that project');
    if (own) {
      if (project && project.id !== own) throw new HttpError(403, 'forbidden', 'only your own project');
      project ??= deps.repos.projects.get(own);
    }
    const permissions = new PermissionService(deps.repos, now);
    const subject = run ? permissions.subjectOfActor(`run:${run.id}`) : null;
    if (run && !subject) throw HttpError.badRequest(`a ${run.mode} run has no permission role`);
    const layers = subject
      ? permissions.layers(subject)
      : { ...liveLayers(deps.repos, project?.id ?? null), now: now() };
    const roles = subject ? [subject.role] : query.role ? [query.role] : PERMISSION_ROLES;
    const changedOnly = query.changed === '1' || query.changed === 'true';
    const view: PermissionsView = {
      project_id: project?.id ?? null,
      ...(run ? { run_id: run.id } : {}),
      ...(subject?.snapshot ? { fixed_at: subject.snapshot.at } : {}),
      roles: roles.map((role) => {
        const entries = effectivePermissions(layers, role).map((e) => {
          const cap = BY_ID.get(e.capability)!;
          // The preset (or danger mode) behind a controller's value now (VM-1927/1928; a run's role has none).
          const widened = subject ? null : wideningOf(deps.repos, e, project?.id ?? null, now());
          return {
            capability: e.capability,
            group: cap.group,
            label: cap.label,
            danger: cap.danger,
            ...(cap.ownerOnly ? { owner_only: true as const } : {}),
            value: e.value,
            source: e.source,
            key: e.key,
            default: e.default,
            ...(e.until ? { until: e.until } : {}),
            ...(widened ? { widened_by: widened } : {}),
          };
        });
        const changed = entries.filter((e) => e.value !== e.default);
        return { role, label: ROLE_LABELS[role], changed: changed.length, entries: changedOnly ? changed : entries };
      }),
    };
    return view;
  });
}
