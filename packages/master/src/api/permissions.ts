import {
  CAPABILITIES,
  PERMISSION_ROLES,
  ROLE_LABELS,
  DANGER_SWITCHES,
  dangerActive,
  effectivePermissions,
  resolveConfig,
  routes,
  switchWidening,
  type ActiveSwitch,
  type ConfigOverrides,
  type PermissionsView,
} from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { HttpError } from '../errors.js';
import { liveLayers, PermissionService } from '../auth/permissions.js';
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
  deps: RegisterDeps & { repos: Pick<Repositories, 'config' | 'runs'> },
): void {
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
    const permissions = new PermissionService(deps.repos);
    const subject = run ? permissions.subjectOfActor(`run:${run.id}`) : null;
    if (run && !subject) throw HttpError.badRequest(`a ${run.mode} run has no permission role`);
    const layers = subject ? permissions.layers(subject) : liveLayers(deps.repos, project?.id ?? null);
    const roles = subject ? [subject.role] : query.role ? [query.role] : PERMISSION_ROLES;
    const changedOnly = query.changed === '1' || query.changed === 'true';
    // Danger switches that widen the controllers' rights past the layers (VM-1927): those on in the effective config
    // of this project (or the global one); a run's view has no controller role, so none.
    const switches = subject ? [] : activeSwitches(deps.repos, project?.config_overrides ?? null);
    const view: PermissionsView = {
      project_id: project?.id ?? null,
      ...(run ? { run_id: run.id } : {}),
      ...(subject?.snapshot ? { fixed_at: subject.snapshot.at } : {}),
      roles: roles.map((role) => {
        const entries = effectivePermissions(layers, role)
          .map((e) => {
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
              ...(e.until ? { until: e.until } : {}),
            };
          })
          .map((e) => {
            const w = switchWidening(role, e.capability, e.value, switches);
            return w ? { ...e, switch: { name: w.switch, until: w.until } } : e;
          });
        const changed = entries.filter((e) => e.value !== e.default);
        return { role, label: ROLE_LABELS[role], changed: changed.length, entries: changedOnly ? changed : entries };
      }),
    };
    return view;
  });
}

/** The danger switches on now in the effective config of a project (or the global one), with their auto-revert time. */
function activeSwitches(repos: Pick<Repositories, 'config'>, project: object | null): ActiveSwitch[] {
  let config;
  try {
    config = resolveConfig({
      global: (repos.config.get()?.data ?? {}) as ConfigOverrides,
      ...(project ? { project: project as ConfigOverrides } : {}),
    }).config;
  } catch {
    return [];
  }
  const now = Date.now();
  return DANGER_SWITCHES.filter((name) => dangerActive(config, name, now)).map((name) => ({
    name,
    until: config.controllers[`${name}_until`] ?? null,
  }));
}
