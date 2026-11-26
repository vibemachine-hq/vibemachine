import { filtersOf, routes } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { HttpError } from '../errors.js';
import type { PromptService } from '../prompts/index.js';
import type { TaskService } from '../tasks/index.js';
import { effectiveHarness } from '../prompts/preview.js';
import { actorOf } from './actor.js';
import { pageList } from './list.js';
import { registerRoute, type RegisterDeps } from './register.js';

/** `/projects/:id/prompts[/:name]` and `/prompts[/:name]` (SPEC §4.11, API.md). */
export function registerPromptRoutes(
  api: FastifyInstance,
  deps: RegisterDeps,
  prompts: PromptService,
  tasks: TaskService,
  harnessRepos: Parameters<typeof effectiveHarness>[0],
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
  const byName = {
    filters: filtersOf(routes.listGlobalPrompts),
    sort: (p: { name: string; id: string }) => [p.name, p.id],
  };

  // The assembled harness per mode (prompt builder, task 142).
  registerRoute(api, routes.getProjectHarness, deps, ({ params, query }) =>
    effectiveHarness(harnessRepos, project(params.id), query.mode),
  );
  registerRoute(api, routes.getHarness, deps, ({ query }) => effectiveHarness(harnessRepos, null, query.mode));
  registerRoute(api, routes.listProjectPrompts, deps, ({ params, query, principal }) =>
    pageList(prompts.effective(project(params.id).id), query, principal, byName),
  );
  registerRoute(api, routes.getProjectPrompt, deps, ({ params, query }) =>
    prompts.get(project(params.id).id, params.name, query, true),
  );
  registerRoute(api, routes.putPrompt, deps, ({ params, body, principal, expectVersion }) => {
    const p = project(params.id);
    const current = prompts.list(p.id).find((x) => x.name === params.name);
    if (current) expectVersion(current);
    return prompts.put(p.id, params.name, body, who(principal));
  });
  registerRoute(api, routes.revertPrompt, deps, ({ params, body, principal, expectVersion }) => {
    const p = project(params.id);
    expectVersion(prompts.get(p.id, params.name));
    return prompts.revert(p.id, params.name, body.version, who(principal));
  });

  registerRoute(api, routes.listGlobalPrompts, deps, ({ query, principal }) =>
    pageList(prompts.list(null), query, principal, byName),
  );
  registerRoute(api, routes.getGlobalPrompt, deps, ({ params, query }) => prompts.get(null, params.name, query));
  registerRoute(api, routes.putGlobalPrompt, deps, ({ params, body, principal, expectVersion }) => {
    const current = prompts.list(null).find((x) => x.name === params.name);
    if (current) expectVersion(current);
    return prompts.put(null, params.name, body, who(principal));
  });
  registerRoute(api, routes.revertGlobalPrompt, deps, ({ params, body, principal, expectVersion }) => {
    expectVersion(prompts.get(null, params.name));
    return prompts.revert(null, params.name, body.version, who(principal));
  });
}
