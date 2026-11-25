import { filtersOf, routes } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { HttpError } from '../errors.js';
import type { RepoService } from '../projects/index.js';
import { actorOf } from './actor.js';
import { pageList } from './list.js';
import { registerRoute, type RegisterDeps } from './register.js';

/** `/projects/:id/repos[/:repo]` (SPEC §4.2, API.md "Projects"); `:repo` is the repo name or ULID. */
export function registerRepoRoutes(api: FastifyInstance, deps: RegisterDeps, service: RepoService): void {
  const project = (ref: string) => {
    const p = deps.repos.projects.resolve(ref);
    if (!p) throw HttpError.notFound('project not found');
    return p;
  };
  // Workspace repo first, then by name (the order of the repository).
  registerRoute(api, routes.listRepos, deps, ({ params, query, principal }) => {
    const items = service.list(project(params.id));
    return pageList(items, query, principal, {
      filters: filtersOf(routes.listRepos),
      sort: (r) => [r.role === 'workspace' ? 0 : 1, r.name.toLowerCase(), r.id],
    });
  });
  registerRoute(api, routes.createRepo, deps, ({ params, body, principal }) =>
    service.create(project(params.id), body, actorOf(principal)),
  );
  registerRoute(api, routes.getRepo, deps, ({ params }) => service.load(project(params.id), params.repo));
  registerRoute(api, routes.updateRepo, deps, ({ params, body, principal, expectVersion }) => {
    const p = project(params.id);
    return service.update(p, expectVersion(service.load(p, params.repo)), body, actorOf(principal));
  });
  registerRoute(api, routes.deleteRepo, deps, ({ params, principal, expectVersion }) => {
    const p = project(params.id);
    service.delete(p, expectVersion(service.load(p, params.repo)), actorOf(principal));
    return { ok: true as const };
  });
}
