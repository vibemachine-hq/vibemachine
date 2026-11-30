import { routes } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { HttpError } from '../errors.js';
import type { PausePointService } from '../projects/pause-points.js';
import { actorOf } from './actor.js';
import { pageList } from './list.js';
import { registerRoute, type RegisterDeps } from './register.js';

/** `/projects/:id/pause-points` (task VM-95): owner and controllers. */
export function registerPausePointRoutes(api: FastifyInstance, deps: RegisterDeps, service: PausePointService): void {
  const project = (ref: string) => {
    const p = deps.repos.projects.resolve(ref);
    if (!p) throw HttpError.notFound('project not found');
    return p;
  };
  registerRoute(api, routes.listPausePoints, deps, ({ params, query, principal }) =>
    pageList(service.list(project(params.id)), query, principal, { sort: (p) => [p.created_at, p.id] }),
  );
  registerRoute(api, routes.createPausePoint, deps, ({ params, body, principal }) =>
    service.create(project(params.id), body, actorOf(principal)),
  );
  registerRoute(api, routes.deletePausePoint, deps, ({ params, principal }) =>
    service.delete(project(params.id), params.pid, actorOf(principal)),
  );
}
