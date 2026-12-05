import { routes } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { HttpError } from '../errors.js';
import type { ProjectExporter } from '../projects/export.js';
import type { ProjectImporter } from '../projects/import.js';
import { actorOf } from './actor.js';
import { registerRoute, type RegisterDeps } from './register.js';

/** `GET /projects/:id/export`, `POST /projects/import` (SPEC §17.16, task VM-23; owner only). */
export function registerProjectArchiveRoutes(
  api: FastifyInstance,
  deps: RegisterDeps,
  exporter: ProjectExporter,
  importer: ProjectImporter,
): void {
  registerRoute(api, routes.exportProject, deps, async ({ params, query, principal, reply }) => {
    const project = deps.repos.projects.resolve(params.id);
    if (!project) throw HttpError.notFound('project not found');
    const archive = await exporter.exportWithHistory(project, query, actorOf(principal));
    void reply.header('content-disposition', `attachment; filename="${project.slug}.vibem-project.json"`);
    return archive;
  });
  registerRoute(api, routes.importProject, deps, ({ body, principal }) => importer.import(body, actorOf(principal)));
}
