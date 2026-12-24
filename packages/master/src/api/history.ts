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
  registerRoute(api, routes.getHistoryActors, deps, ({ query, principal }) =>
    history.actors(query.since, query.until, grantOf(principal)),
  );
  registerRoute(api, routes.revertHistory, deps, ({ body, principal, ifMatch }) =>
    history.revert(
      body.entity,
      body.id,
      body.version,
      grantOf(principal),
      tasks.actorFor(grantOf(principal), actorOf(principal)),
      ifMatch,
      body.confirm_danger,
    ),
  );
  // A caller's own last write on a task (task VM-886): runs too, limited to versions they wrote.
  // `If-Match` (VM-2826): only the change the preview showed is undone.
  registerRoute(api, routes.revertTask, deps, ({ params, principal, ifMatch }) =>
    history.revertOwn(params.id, grantOf(principal), tasks.actorFor(grantOf(principal), actorOf(principal)), ifMatch),
  );
  registerRoute(api, routes.previewTaskRevert, deps, ({ params, principal }) =>
    history.revertOwnPreview(params.id, grantOf(principal), tasks.actorFor(grantOf(principal), actorOf(principal))),
  );
  registerRoute(api, routes.undoHistory, deps, ({ body, principal }) =>
    history.undo(body, grantOf(principal), tasks.actorFor(grantOf(principal), actorOf(principal))),
  );
}
