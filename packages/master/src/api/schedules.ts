import { filtersOf, routes } from '@vibem/shared';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { ownerOrPermitted } from '../auth/allow-all.js';
import type { Principal } from '../auth/routes.js';
import { projectRestriction } from '../auth/authorize.js';
import type { ScheduleCaller, ScheduleService } from '../schedules/service.js';
import { actorOf } from './actor.js';
import { pageList } from './list.js';
import { registerRoute, type RegisterDeps } from './register.js';

function callerOf(principal: Principal | null): ScheduleCaller {
  return { actor: actorOf(principal), project: principal ? projectRestriction(principal.grant) : null };
}

/** For creating: global schedules are the owner's, or a controller's under allow_all (VM-290, audited). */
function creatorOf(request: FastifyRequest, body: { project?: string | undefined }): ScheduleCaller {
  const caller = callerOf(request.principal);
  const global = body.project === undefined && caller.project === null && caller.actor !== 'owner';
  // `schedules.edit` explicitly allowed opens it too, its deny closes it (VM-917).
  return global && ownerOrPermitted(request, 'global schedule added', 'schedules.edit')
    ? { ...caller, trusted: true }
    : caller;
}

/** `/schedules`, `/schedules/:id`, `/schedules/:id/run` (task 104). */
export function registerScheduleRoutes(api: FastifyInstance, deps: RegisterDeps, schedules: ScheduleService): void {
  registerRoute(api, routes.listSchedules, deps, ({ query, principal }) =>
    pageList(schedules.list(query.project, callerOf(principal)), query, principal, {
      filters: filtersOf(routes.listSchedules),
      sort: (s) => [s.name, s.id],
    }),
  );
  registerRoute(api, routes.getSchedule, deps, ({ params, principal }) =>
    schedules.get(params.id, callerOf(principal)),
  );
  registerRoute(api, routes.createSchedule, deps, ({ body, request }) =>
    schedules.create(body, creatorOf(request, body)),
  );
  registerRoute(api, routes.patchSchedule, deps, ({ params, body, ifMatch, principal }) =>
    schedules.patch(params.id, body, ifMatch, callerOf(principal)),
  );
  registerRoute(api, routes.deleteSchedule, deps, ({ params, ifMatch, principal }) =>
    schedules.delete(params.id, callerOf(principal), ifMatch),
  );
  registerRoute(api, routes.runSchedule, deps, ({ params, principal }) =>
    schedules.runNow(params.id, callerOf(principal)),
  );
}
