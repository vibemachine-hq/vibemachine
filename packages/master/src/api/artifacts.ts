/**
 * `/runs/:id/artifacts` (upload) and `/artifacts…` (SPEC §17.5, task 155). The upload body is the raw content: the
 * route lives in its own Fastify scope whose only content-type parser hands the request stream through (no JSON
 * parsing, no body limit — the service enforces the per-object and per-run caps while streaming). Content is served
 * with its mime type, `nosniff` and a sandbox CSP; active types (HTML, SVG, XML, JS) only as attachments.
 */
import { filtersOf, routes } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import type { ArtifactService } from '../artifacts/service.js';
import { projectRestriction } from '../auth/authorize.js';
import { HttpError } from '../errors.js';
import { actorOf } from './actor.js';
import { pageList } from './list.js';
import { registerRoute, type RegisterDeps } from './register.js';

/** Mime types a browser would execute or render actively: never inline. */
const ACTIVE =
  /^(?:text\/html|application\/xhtml\+xml|image\/svg\+xml|text\/xml|application\/xml|[a-z]+\/(?:x-)?javascript|application\/pdf)\b/i;

export async function registerArtifactRoutes(
  api: FastifyInstance,
  deps: RegisterDeps,
  artifacts: ArtifactService,
): Promise<void> {
  await api.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('*', (_request, payload, done) => done(null, payload));
    registerRoute(scope, routes.uploadArtifact, deps, async ({ params, query, request, principal }) => {
      if (!principal) throw new HttpError(401, 'unauthorized', 'authentication required');
      const length = Number(request.headers['content-length']);
      const body = request.body as AsyncIterable<Uint8Array> | undefined;
      return artifacts.upload({
        runId: params.id,
        name: query.name,
        kind: query.kind,
        mime: request.headers['content-type'],
        tasks: query.task === undefined ? [] : Array.isArray(query.task) ? query.task : [query.task],
        data: body ?? emptyBody(),
        ...(Number.isFinite(length) && request.headers['content-length'] !== undefined ? { length } : {}),
        grant: principal.grant,
        actor: actorOf(principal),
      });
    });
  });

  registerRoute(api, routes.listArtifacts, deps, ({ query, principal }) => {
    let projectId: string | undefined;
    if (query.project) {
      const project = deps.repos.projects.resolve(query.project);
      if (!project) throw HttpError.notFound('project not found');
      projectId = project.id;
    }
    const own = principal ? projectRestriction(principal.grant) : null;
    if (own !== null) projectId = own;
    let items = deps.repos.artifacts!.list({
      ...(projectId ? { project_id: projectId } : {}),
      ...(query.run ? { run_id: query.run } : {}),
    });
    if (query.task) {
      const task = deps.repos.tasks.resolve(query.task);
      items = task ? items.filter((a) => a.task_ids.includes(task.id)) : [];
    }
    return pageList(items, query, principal, {
      filters: filtersOf(routes.listArtifacts),
      sort: (a) => [a.created_at, a.id],
      order: 'desc',
    });
  });
  const own = (principal: Parameters<typeof projectRestriction>[0] | undefined) =>
    principal ? projectRestriction(principal) : null;
  registerRoute(api, routes.getArtifact, deps, ({ params, principal }) =>
    deps.repos.artifacts!.publicFields(artifacts.load(params.id, own(principal?.grant))),
  );
  registerRoute(api, routes.getArtifactContent, deps, async ({ params, principal, reply }) => {
    const a = artifacts.load(params.id, own(principal?.grant));
    const data = await artifacts.content(a);
    const active = ACTIVE.test(a.mime);
    reply
      .type(a.mime)
      .header('content-length', a.size)
      .header('x-content-type-options', 'nosniff')
      .header('content-security-policy', "sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'")
      .header('cache-control', 'private, max-age=3600')
      .header('etag', `"${a.sha256}"`)
      .header('content-disposition', `${active ? 'attachment' : 'inline'}; filename="${a.name.replace(/"/g, '')}"`);
    return reply.send(data) as never;
  });
  registerRoute(api, routes.deleteArtifact, deps, async ({ params, principal }) => {
    await artifacts.delete(params.id, actorOf(principal));
    return { ok: true as const };
  });
}

async function* emptyBody(): AsyncIterable<Uint8Array> {}
