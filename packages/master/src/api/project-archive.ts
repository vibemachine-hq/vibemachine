import { routes } from '@vibem/shared';
import { Readable } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import { HttpError } from '../errors.js';
import type { SettingsArchiver } from '../config/settings-archive.js';
import type { ProjectExporter } from '../projects/export.js';
import type { FolderImporter } from '../projects/folder-import.js';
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

/**
 * `POST /projects/import-folder` (SPEC §17.34, VM-2833; owner only): the raw body is the archive, so the route lives in
 * a scope whose only content-type parser hands the request stream through (like the artifact upload).
 */
export async function registerFolderImportRoute(
  api: FastifyInstance,
  deps: RegisterDeps,
  importer: Pick<FolderImporter, 'import'>,
): Promise<void> {
  await api.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('*', (_request, payload, done) => done(null, payload));
    registerRoute(scope, routes.importProjectFolder, deps, async ({ query, principal, request, reply }) => {
      const length = request.headers['content-length'];
      try {
        return await importer.import(
          {
            data: (request.body as AsyncIterable<Uint8Array> | undefined) ?? Readable.from([]),
            ...(length !== undefined ? { length: Number(length) } : {}),
          },
          query,
          { kind: principal?.grant.kind === 'controller' ? 'controller' : 'owner', actor: actorOf(principal) },
        );
      } catch (err) {
        // A refused upload may leave the rest of the body unread: close the connection instead of keeping it.
        reply.header('connection', 'close');
        throw err;
      }
    });
  });
}

/** `GET /settings/export`, `POST /settings/import` (SPEC §17.16.1, task VM-1543; owner only). */
export function registerSettingsArchiveRoutes(
  api: FastifyInstance,
  deps: RegisterDeps,
  archiver: SettingsArchiver,
): void {
  registerRoute(api, routes.exportSettings, deps, ({ principal, reply }) => {
    void reply.header('content-disposition', 'attachment; filename="vibemachine.vibem-settings.json"');
    return archiver.export(actorOf(principal));
  });
  registerRoute(api, routes.importSettings, deps, ({ body, principal }) =>
    archiver.import(body.archive, actorOf(principal), body.dry_run === true),
  );
}
