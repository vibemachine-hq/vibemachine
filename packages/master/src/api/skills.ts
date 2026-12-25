import { filtersOf, routes } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import type { SkillService } from '../skills/service.js';
import { actorOf } from './actor.js';
import { pageList } from './list.js';
import { registerRoute, type RegisterDeps } from './register.js';

/** Skills library (SPEC §13.2, task 145). */
export function registerSkillRoutes(api: FastifyInstance, deps: RegisterDeps, skills: SkillService): void {
  registerRoute(api, routes.listSkills, deps, ({ query, principal }) =>
    pageList(
      skills.list({ ...(query.project ? { project: query.project } : {}) }, principal?.grant ?? null),
      query,
      principal,
      { filters: filtersOf(routes.listSkills), sort: (s) => [s.name, s.scope] },
    ),
  );
  registerRoute(api, routes.getSkill, deps, ({ params, principal }) => skills.get(params.id, principal?.grant ?? null));
  registerRoute(api, routes.createSkill, deps, ({ body, principal }) =>
    skills.create(body, principal?.grant ?? null, actorOf(principal)),
  );
  registerRoute(api, routes.patchSkill, deps, ({ params, body, ifMatch, principal }) =>
    skills.patch(params.id, body, ifMatch, principal?.grant ?? null, actorOf(principal)),
  );
  registerRoute(api, routes.deleteSkill, deps, ({ params, ifMatch, principal }) =>
    skills.delete(params.id, principal?.grant ?? null, actorOf(principal), ifMatch),
  );
  registerRoute(api, routes.listProjectSkills, deps, ({ params, query, principal }) =>
    pageList(skills.forProject(params.id), query, principal, {
      filters: filtersOf(routes.listProjectSkills),
      sort: (s) => [s.name],
    }),
  );
}
