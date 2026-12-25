import { filtersOf, routes } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { HttpError } from '../errors.js';
import { providerHttpError } from '../projects/service.js';
import type { MemoryService } from '../memory/index.js';
import type { TaskService } from '../tasks/index.js';
import { actorOf } from './actor.js';
import { filterItems, pageList } from './list.js';
import { RankedPages } from './ranked-pages.js';
import { registerRoute, type RegisterDeps } from './register.js';

/** `/projects/:id/memory`, `/memory/:id`, `/projects/:id/state` (SPEC §4.10, API.md "Memory"). */
export function registerMemoryRoutes(
  api: FastifyInstance,
  deps: RegisterDeps,
  memory: MemoryService,
  tasks: TaskService,
): void {
  const project = (ref: string) => {
    const p = deps.repos.projects.resolve(ref);
    if (!p) throw HttpError.notFound('project not found');
    return p;
  };
  const who = (principal: Parameters<typeof actorOf>[0]) =>
    tasks.actorFor(
      (principal as { grant?: Parameters<TaskService['actorFor']>[0] } | null)?.grant ?? null,
      actorOf(principal),
    );

  // Newest first; with `q` best match first, in the order the first page had (VM-2498); the review queue (VM-1764)
  // soonest due first.
  const searches = new RankedPages();
  registerRoute(api, routes.listMemory, deps, ({ params, query, principal }) => {
    const ranked = memory.list(project(params.id), query);
    // `filter[…]` applies to the entries; the rank only orders them.
    const kept = new Set(
      filterItems(
        ranked.map((r) => r.memory),
        filtersOf(routes.listMemory),
        query,
      ),
    );
    const hits = ranked.filter((r) => kept.has(r.memory));
    const searched = !query.review && query.q !== undefined && query.q.trim() !== '';
    const page = searched
      ? searches.page(hits, query, principal, { id: (r) => r.memory.id, rank: (r) => r.rank ?? 0 })
      : pageList(hits, { ...query, filter: undefined }, principal, {
          // A fact confirmed meanwhile leaves the queue: only the due date and id say where the next page starts.
          sort: (r) => [r.due_at ?? r.memory.created_at, r.memory.id],
          order: query.review ? 'asc' : 'desc',
        });
    return { items: page.items.map((r) => r.memory), next_cursor: page.next_cursor };
  });
  registerRoute(api, routes.createMemory, deps, ({ params, body, principal }) =>
    memory.create(project(params.id), body, who(principal)),
  );
  registerRoute(api, routes.similarMemory, deps, ({ params, query }) => ({
    items: memory.similarDecisions(project(params.id).id, query),
  }));
  registerRoute(api, routes.getMemory, deps, ({ params }) => memory.load(params.id));
  registerRoute(api, routes.updateMemory, deps, ({ params, body, principal, expectVersion }) =>
    memory.update(expectVersion(memory.load(params.id)), body, who(principal)),
  );
  registerRoute(api, routes.deleteMemory, deps, ({ params, principal, expectVersion }) => {
    memory.delete(expectVersion(memory.load(params.id)), who(principal));
    return { ok: true as const };
  });
  registerRoute(api, routes.supersedeMemory, deps, ({ params, body, principal }) => ({
    items: memory.supersede(memory.load(params.id), body.ids, who(principal)),
  }));
  registerRoute(api, routes.confirmMemory, deps, ({ params, principal }) =>
    memory.confirm(memory.load(params.id), who(principal)),
  );
  registerRoute(api, routes.pruneMemory, deps, ({ params, body, principal }) =>
    memory.prune(project(params.id), body, who(principal)),
  );
  registerRoute(api, routes.exportMemory, deps, async ({ params, principal }) => {
    try {
      return await memory.export(project(params.id), who(principal));
    } catch (err) {
      throw providerHttpError(err);
    }
  });
  registerRoute(api, routes.getProjectState, deps, ({ params }) => memory.state(project(params.id)));
  registerRoute(api, routes.putProjectState, deps, ({ params, body, principal, expectVersion }) => {
    const p = project(params.id);
    expectVersion(memory.state(p));
    return memory.putState(p, body.body, who(principal));
  });
}
