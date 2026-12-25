import { filtersOf, routes } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { HttpError } from '../errors.js';
import type { TemplateService } from '../projects/template-service.js';
import { actorOf } from './actor.js';
import { pageList } from './list.js';
import { registerRoute, type RegisterDeps } from './register.js';

/** `/templates`, `/templates/:name` (PATCH: VM-2843), `POST /projects/:id/template` (SPEC §17.14, task VM-777). */
export function registerTemplateRoutes(api: FastifyInstance, deps: RegisterDeps, templates: TemplateService): void {
  registerRoute(api, routes.listTemplates, deps, ({ query, principal }) =>
    pageList(templates.list(), query, principal, {
      filters: filtersOf(routes.listTemplates),
      sort: (x) => [x.builtin ? '0' : '1', x.name],
    }),
  );
  registerRoute(api, routes.getTemplate, deps, ({ params }) => templates.get(params.name));
  registerRoute(api, routes.createTemplate, deps, ({ body, principal }) => templates.create(body, actorOf(principal)));
  registerRoute(api, routes.updateTemplate, deps, ({ params, body, principal, ifMatch }) =>
    templates.update(params.name, body, actorOf(principal), ifMatch),
  );
  registerRoute(api, routes.deleteTemplate, deps, ({ params, principal }) =>
    templates.delete(params.name, actorOf(principal)),
  );
  registerRoute(api, routes.saveProjectTemplate, deps, async ({ params, body, principal }) => {
    const project = deps.repos.projects.resolve(params.id);
    if (!project) throw HttpError.notFound('project not found');
    return templates.saveFromProject(project, body, actorOf(principal));
  });
}
