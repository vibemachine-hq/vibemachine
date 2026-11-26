import { filtersOf, routes } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { HttpError } from '../errors.js';
import { enqueueMirrorPush } from '../git/index.js';
import type { JobService } from '../jobs/index.js';
import type { RepoService } from '../projects/index.js';
import { actorOf } from './actor.js';
import { pageList } from './list.js';
import { registerRoute, type RegisterDeps } from './register.js';

/** `/projects/:id/repos[/:repo]` (SPEC §4.2, API.md "Projects"); `:repo` is the repo name or ULID. */
export function registerRepoRoutes(
  api: FastifyInstance,
  deps: RegisterDeps,
  service: RepoService,
  jobs?: Pick<JobService, 'enqueue'>,
): void {
  // Mirrors are push targets outside the provider: only the owner sets them (task 335).
  const ownerOnlyMirrors = (body: { mirrors?: unknown }, principal: { grant?: { kind: string } } | null) => {
    if (body.mirrors !== undefined && principal?.grant?.kind !== 'owner') {
      throw new HttpError(403, 'forbidden', 'only the owner changes mirror remotes');
    }
  };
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
  registerRoute(api, routes.createRepo, deps, ({ params, body, principal }) => {
    ownerOnlyMirrors(body, principal);
    return service.create(project(params.id), body, actorOf(principal));
  });
  registerRoute(api, routes.getRepo, deps, ({ params }) => service.load(project(params.id), params.repo));
  registerRoute(api, routes.updateRepo, deps, ({ params, body, principal, expectVersion }) => {
    ownerOnlyMirrors(body, principal);
    const p = project(params.id);
    return service.update(p, expectVersion(service.load(p, params.repo)), body, actorOf(principal));
  });
  registerRoute(api, routes.pushRepoMirror, deps, ({ params, body }) => {
    if (!jobs) throw new HttpError(503, 'unavailable', 'jobs are not available on this master');
    const repo = service.load(project(params.id), params.repo);
    const mirror = repo.mirrors.find((m) => m.name.toLowerCase() === params.mirror.toLowerCase());
    if (!mirror) throw HttpError.notFound(`repo ${repo.name} has no mirror ${params.mirror}`);
    const { job } = enqueueMirrorPush(jobs, repo, mirror, body.branch ?? repo.merge_to, 'owner');
    return { job_id: job.id, job };
  });
  registerRoute(api, routes.deleteRepo, deps, ({ params, principal, expectVersion }) => {
    const p = project(params.id);
    service.delete(p, expectVersion(service.load(p, params.repo)), actorOf(principal));
    return { ok: true as const };
  });
}
