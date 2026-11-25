import { filtersOf, routes } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { HttpError } from '../errors.js';
import type { MilestoneService } from '../milestones/index.js';
import { actorOf } from './actor.js';
import { pageList } from './list.js';
import { registerRoute, type RegisterDeps } from './register.js';

/** `/projects/:id/milestones[/:mid]` (SPEC §4.4); `:mid` is the key (`M1`) or ULID. */
export function registerMilestoneRoutes(api: FastifyInstance, deps: RegisterDeps, service: MilestoneService): void {
  const project = (ref: string) => {
    const p = deps.repos.projects.resolve(ref);
    if (!p) throw HttpError.notFound('project not found');
    return p;
  };
  registerRoute(api, routes.listMilestones, deps, ({ params, query, principal }) =>
    pageList(service.list(project(params.id)), query, principal, {
      filters: filtersOf(routes.listMilestones),
      sort: (m) => [m.order, m.key, m.id],
    }),
  );
  registerRoute(api, routes.createMilestone, deps, ({ params, body, principal }) =>
    service.create(project(params.id), body, actorOf(principal)),
  );
  registerRoute(api, routes.getMilestone, deps, ({ params }) => {
    const p = project(params.id);
    return service.view(service.load(p, params.mid));
  });
  registerRoute(api, routes.updateMilestone, deps, ({ params, body, principal, expectVersion }) => {
    const p = project(params.id);
    return service.update(expectVersion(service.load(p, params.mid)), body, actorOf(principal));
  });
  registerRoute(api, routes.checkMilestone, deps, ({ params, body, principal, expectVersion }) => {
    if (principal?.grant.kind === 'run') {
      const run = deps.repos.runs.get(principal.grant.run);
      if (run?.mode !== 'test') throw new HttpError(403, 'forbidden', 'only test runs check milestone acceptance');
    }
    const p = project(params.id);
    return service.check(expectVersion(service.load(p, params.mid)), body, actorOf(principal));
  });
  registerRoute(api, routes.deleteMilestone, deps, ({ params, principal, expectVersion }) => {
    const p = project(params.id);
    service.delete(expectVersion(service.load(p, params.mid)), actorOf(principal));
    return { ok: true as const };
  });
}
