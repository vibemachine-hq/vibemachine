import { routes } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import type { ConfigService } from '../config/index.js';
import { HttpError } from '../errors.js';
import { actorOf } from './actor.js';
import { registerRoute, type RegisterDeps } from './register.js';

/** `GET|PATCH /config` and `/projects/:id/config` (SPEC §5, API.md). */
export function registerConfigRoutes(api: FastifyInstance, deps: RegisterDeps, config: ConfigService): void {
  const project = (ref: string) => {
    const p = deps.repos.projects.resolve(ref);
    if (!p) throw HttpError.notFound('project not found');
    return p;
  };
  const writer = (principal: { grant?: { kind: string; project?: string | null } } | null) => ({
    owner: principal?.grant?.kind === 'owner',
  });
  // The global controller has standing rights on the global layer (task VM-346); project layers keep the rules.
  const globalWriter = (principal: { grant?: { kind: string; project?: string | null } } | null) => ({
    ...writer(principal),
    globalController: principal?.grant?.kind === 'controller' && principal.grant.project === null,
  });
  // The ETag of a config document is its version (global row or project), as for entities.
  registerRoute(api, routes.getConfig, deps, ({ query }) => config.global(query));
  registerRoute(api, routes.patchConfig, deps, ({ body, query, principal, ifMatch }) =>
    config.patchGlobal(body, actorOf(principal), ifMatch, {}, globalWriter(principal), undefined, {
      force: query.force === true,
    }),
  );
  registerRoute(api, routes.checkConfig, deps, () => ({ dangling: config.dangling() }));
  registerRoute(api, routes.getDangerSwitches, deps, () => config.dangerState());
  registerRoute(api, routes.setDangerSwitch, deps, ({ body, principal, request }) =>
    config.setDanger(body, actorOf(principal), request.ip),
  );
  registerRoute(api, routes.getProjectConfig, deps, ({ params, query }) => config.project(project(params.id), query));
  registerRoute(api, routes.patchProjectConfig, deps, ({ params, body, query, principal, ifMatch }) =>
    config.patchProject(project(params.id), body, actorOf(principal), ifMatch, {}, writer(principal), undefined, {
      force: query.force === true,
    }),
  );
}
