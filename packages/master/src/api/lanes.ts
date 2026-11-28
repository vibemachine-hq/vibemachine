import { filtersOf, routes } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import type { Principal } from '../auth/routes.js';
import { HttpError } from '../errors.js';
import type { LaneActor, LaneService } from '../lanes/index.js';
import { actorOf } from './actor.js';
import { pageList } from './list.js';
import { registerRoute, type RegisterDeps } from './register.js';

function laneActor(principal: Principal | null): LaneActor {
  const kind = principal?.grant.kind;
  if (kind !== 'owner' && kind !== 'controller')
    throw new HttpError(403, 'forbidden', 'only the owner or a controller');
  return { actor: actorOf(principal), kind };
}

/** `/projects/:id/lanes[/:lane]` (SPEC §17.35, task 474); `:lane` is the key (`A`) or ULID. */
export function registerLaneRoutes(api: FastifyInstance, deps: RegisterDeps, service: LaneService): void {
  const project = (ref: string) => {
    const p = deps.repos.projects.resolve(ref);
    if (!p) throw HttpError.notFound('project not found');
    return p;
  };
  registerRoute(api, routes.listLanes, deps, ({ params, query, principal }) =>
    pageList(service.list(project(params.id)), query, principal, {
      filters: filtersOf(routes.listLanes),
      sort: (l) => [l.status === 'open' ? 0 : 1, l.key.length, l.key, l.id],
    }),
  );
  registerRoute(api, routes.openLane, deps, ({ params, body, principal }) =>
    service.open(project(params.id), body, laneActor(principal)),
  );
  registerRoute(api, routes.getLane, deps, ({ params }) => {
    const p = project(params.id);
    return service.view(service.load(p, params.lane));
  });
  registerRoute(api, routes.updateLane, deps, ({ params, body, principal, expectVersion }) => {
    const p = project(params.id);
    return service.update(expectVersion(service.load(p, params.lane)), body, laneActor(principal));
  });
  registerRoute(api, routes.closeLane, deps, ({ params, body, principal, expectVersion }) => {
    const p = project(params.id);
    return service.close(expectVersion(service.load(p, params.lane)), body.reason, laneActor(principal).actor);
  });
}
