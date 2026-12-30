/** `/builds…` (SPEC §17.47, task VM-3139): records of a project's builds; runs and controllers see their project's. */
import { filtersOf, routes, type Project } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { projectRestriction } from '../auth/authorize.js';
import type { Principal } from '../auth/routes.js';
import type { BuildService } from '../builds/service.js';
import { HttpError } from '../errors.js';
import { actorOf } from './actor.js';
import { pageList } from './list.js';
import { registerRoute, type RegisterDeps } from './register.js';

export function registerBuildRoutes(api: FastifyInstance, deps: RegisterDeps, builds: BuildService): void {
  const own = (p: Principal | null) => (p ? projectRestriction(p.grant) : null);
  const projectOf = (ref: string | undefined, p: Principal | null): Project | null => {
    const mine = own(p);
    const project = deps.repos.projects.resolve(ref ?? mine ?? '');
    if (ref && (!project || (mine !== null && project.id !== mine))) throw HttpError.notFound('project not found');
    return project ?? null;
  };
  registerRoute(api, routes.listBuilds, deps, ({ query, principal }) => {
    const project = projectOf(query.project, principal);
    const artifacts = query.artifact ? new Set(query.artifact.split(',')) : null;
    const items = builds
      .list({ ...(project ? { project_id: project.id } : {}), ...(query.package ? { package: query.package } : {}) })
      .filter((b) => !query.channel || b.channel === query.channel)
      .filter((b) => !artifacts || (b.artifact_id !== null && artifacts.has(b.artifact_id)));
    return pageList(items, query, principal, {
      filters: filtersOf(routes.listBuilds),
      sort: (b) => [b.created_at, b.id],
      order: 'desc',
    });
  });
  registerRoute(api, routes.createBuild, deps, ({ body, principal }) => {
    const project = projectOf(body.project, principal);
    if (!project) throw HttpError.badRequest('name the project');
    const run = principal?.grant.kind === 'run' ? (principal.grant.run ?? null) : null;
    return builds.create(project, body, actorOf(principal), run);
  });
  registerRoute(api, routes.getBuild, deps, ({ params, principal }) => builds.get(params.id, own(principal)));
  registerRoute(api, routes.updateBuild, deps, ({ params, body, principal, ifMatch }) =>
    builds.update(params.id, body, actorOf(principal), own(principal), ifMatch),
  );
  registerRoute(api, routes.addBuildInstall, deps, ({ params, body, principal }) =>
    builds.install(params.id, body, actorOf(principal), own(principal)),
  );
  registerRoute(api, routes.deleteBuild, deps, ({ params, principal, ifMatch }) => {
    builds.delete(params.id, actorOf(principal), own(principal), ifMatch);
    return { ok: true as const };
  });
}
