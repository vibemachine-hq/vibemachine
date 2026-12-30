/**
 * `/projects/:id/project-files…` (SPEC §17.46, task VM-3075). Upload pieces are raw bodies streamed to the disk (own
 * Fastify scope, like artifact uploads); content is always sent as a download and answers `Range`.
 */
import { routes } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { HttpError } from '../errors.js';
import type { ProjectFileService } from '../project-files/service.js';
import { actorOf } from './actor.js';
import { attachmentHeader } from './files.js';
import { registerRoute, type RegisterDeps, type RouteCall } from './register.js';

/** `bytes=<from>-[<to>]` or `bytes=-<last n>` within `size`; null = the whole file; 416 for one that starts past the end. */
export function byteRange(header: string | undefined, size: number): { start: number; end: number } | null {
  const tail = /^bytes=-(\d{1,15})$/.exec(header?.trim() ?? '');
  if (tail && size > 0 && Number(tail[1]) > 0) return { start: Math.max(0, size - Number(tail[1])), end: size - 1 };
  const m = /^bytes=(\d{1,15})-(\d{1,15})?$/.exec(header?.trim() ?? '');
  if (!m) return null;
  const start = Number(m[1]);
  const end = m[2] === undefined ? size - 1 : Math.min(Number(m[2]), size - 1);
  if (start >= size || end < start)
    throw new HttpError(416, 'bad_request', `the file has ${size} bytes`, { reason: 'range', size });
  return { start, end };
}

export async function registerProjectFileRoutes(
  api: FastifyInstance,
  deps: RegisterDeps,
  files: ProjectFileService,
): Promise<void> {
  const projectOf = (ref: string): string => {
    const project = deps.repos.projects.resolve(ref);
    if (!project) throw HttpError.notFound('project not found');
    return project.id;
  };
  /** Nodes read only projects they run or hold a copy of. */
  const readable = (ref: string, principal: RouteCall<typeof routes.getProjectFilesManifest>['principal']): string => {
    const id = projectOf(ref);
    const grant = principal?.grant;
    if (grant?.kind === 'node' && !files.nodeMayRead(id, grant.node!)) throw HttpError.notFound('project not found');
    return id;
  };

  await api.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('*', (_request, payload, done) => done(null, payload));
    registerRoute(scope, routes.uploadProjectFile, deps, async ({ params, query, request, reply, principal }) => {
      const body = request.body as AsyncIterable<Uint8Array> | undefined;
      try {
        return await files.piece(
          projectOf(params.id),
          params.upload,
          query.offset,
          body ?? (async function* () {})(),
          actorOf(principal),
        );
      } catch (err) {
        // The rest of a refused body stays unread: close the connection instead of keeping it half-read.
        reply.header('connection', 'close');
        throw err;
      }
    });
  });

  registerRoute(api, routes.getProjectFiles, deps, ({ params, query }) =>
    files.view(projectOf(params.id), (query.dir ?? '').replace(/^\/+|\/+$/g, '')),
  );
  registerRoute(api, routes.getProjectFilesManifest, deps, ({ params, principal }) =>
    files.manifest(readable(params.id, principal)),
  );
  registerRoute(api, routes.getProjectFileContent, deps, ({ params, query, request, reply, principal }) => {
    const { size, stream } = files.content(readable(params.id, principal), params.sha256);
    const range = size === 0 ? null : byteRange(request.headers.range, size);
    const { start, end } = range ?? { start: 0, end: size - 1 };
    if (range) reply.status(206).header('content-range', `bytes ${start}-${end}/${size}`);
    reply
      .type('application/octet-stream')
      .header('content-length', end - start + 1)
      .header('accept-ranges', 'bytes')
      .header('etag', `"${params.sha256}"`)
      .header('x-content-type-options', 'nosniff')
      .header('cache-control', 'private, no-store')
      .header('content-disposition', attachmentHeader(query.name ?? params.sha256.slice(0, 12), 'attachment'));
    return reply.send(size === 0 ? Buffer.alloc(0) : stream(start, end)) as never;
  });
  registerRoute(api, routes.addProjectFiles, deps, ({ params, body, principal }) =>
    files.add(projectOf(params.id), body.entries, actorOf(principal)),
  );
  registerRoute(api, routes.cancelProjectFileUpload, deps, ({ params }) => {
    files.cancel(projectOf(params.id), params.upload);
    return { ok: true as const };
  });
  registerRoute(api, routes.removeProjectFiles, deps, ({ params, query, principal }) =>
    files.remove(projectOf(params.id), query.path, actorOf(principal)),
  );
}
