import { filtersOf, routes } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import type { HistoryService } from '../history/index.js';
import type { TaskService } from '../tasks/index.js';
import { actorOf } from './actor.js';
import { pageList } from './list.js';
import { registerRoute, type RegisterDeps } from './register.js';

/** `/history` (SPEC §17.18, API.md "Global"): versions, diff, revert, undo by actor. */
export function registerHistoryRoutes(
  api: FastifyInstance,
  deps: RegisterDeps,
  history: HistoryService,
  tasks: TaskService,
): void {
  const grantOf = (p: { grant: Parameters<TaskService['actorFor']>[0] } | null) => p?.grant ?? null;
  // Newest first; the cursor is the entity version.
  registerRoute(api, routes.listHistory, deps, ({ query, principal }) =>
    pageList(history.list(query.entity, query.id, grantOf(principal)), query, principal, {
      filters: filtersOf(routes.listHistory),
      sort: (h) => [h.version],
      order: 'desc',
    }),
  );
  registerRoute(api, routes.diffHistory, deps, ({ query, principal }) =>
    history.diff(query.entity, query.id, query.from, query.to, grantOf(principal)),
  );
  registerRoute(api, routes.revertHistory, deps, ({ body, principal, ifMatch }) =>
    history.revert(
      body.entity,
      body.id,
      body.version,
      grantOf(principal),
      tasks.actorFor(grantOf(principal), actorOf(principal)),
      ifMatch,
    ),
  );
  registerRoute(api, routes.undoHistory, deps, ({ body, principal }) =>
    history.undo(body, grantOf(principal), tasks.actorFor(grantOf(principal), actorOf(principal))),
  );
}
