/**
 * `/runs/:id/artifacts` (upload) and `/artifacts…` (SPEC §17.5, task 155). The upload body is the raw content: the
 * route lives in its own Fastify scope whose only content-type parser hands the request stream through (no JSON
 * parsing, no body limit — the service enforces the per-object and per-run caps while streaming). Content is served
 * with its mime type, `nosniff` and a sandbox CSP; active types (HTML, SVG, XML, JS) only as attachments.
 */
import { filtersOf, routes, type Config } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import type { ArtifactService } from '../artifacts/service.js';
import { projectRestriction } from '../auth/authorize.js';
import { HttpError } from '../errors.js';
import { attachmentData, validateAttachments, type AttachmentSources } from '../runs/attachments.js';
import { mbLabel, UPLOAD_MB, type UploadStore } from '../runs/uploads.js';
import { actorOf } from './actor.js';
import { attachmentHeader } from './files.js';
import { pageList } from './list.js';
import { registerRoute, type RegisterDeps } from './register.js';

/** Mime types a browser would execute or render actively: never inline. */
const ACTIVE =
  /^(?:text\/html|application\/xhtml\+xml|image\/svg\+xml|text\/xml|application\/xml|[a-z]+\/(?:x-)?javascript|application\/pdf)\b/i;

/** What task attachments (task VM-147) are validated with: the project's config `attachments`, the redactor, the clock. */
export interface TaskAttachmentDeps {
  limits: (projectId: string) => Config['attachments'];
  redact: (text: string) => string;
  now: () => number;
  /** Staged uploads of the caller (task VM-2106). */
  sources?: (actor: string) => AttachmentSources;
}

/** `POST /uploads` (task VM-2106): the staging store and the config `attachments` of a project (null = global). */
export interface UploadDeps {
  store: UploadStore;
  limits: (projectId: string | null) => Config['attachments'];
}

export async function registerArtifactRoutes(
  api: FastifyInstance,
  deps: RegisterDeps,
  artifacts: ArtifactService,
  attach?: TaskAttachmentDeps,
  uploads?: UploadDeps,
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
    if (uploads) {
      registerRoute(scope, routes.uploadAttachment, deps, async ({ query, request, reply, principal }) => {
        if (!principal) throw new HttpError(401, 'unauthorized', 'authentication required');
        let projectId: string | null = projectRestriction(principal.grant);
        if (query.project) {
          const project = deps.repos.projects.resolve(query.project);
          if (!project || (projectId !== null && project.id !== projectId)) {
            throw HttpError.notFound('project not found');
          }
          projectId = project.id;
        } else if (principal.grant.kind === 'run') {
          projectId = deps.repos.runs.get(principal.grant.run!)?.project_id ?? projectId;
        }
        const limits = uploads.limits(projectId);
        // The larger of the file and image limits: the message's validation tells them apart by the content.
        const mb = Math.max(limits.file_max_mb, limits.image_max_mb);
        const length = Number(request.headers['content-length']);
        const body = request.body as AsyncIterable<Uint8Array> | undefined;
        try {
          return await uploads.store.put({
            name: query.name,
            mime: request.headers['content-type'],
            data: body ?? emptyBody(),
            ...(Number.isFinite(length) && request.headers['content-length'] !== undefined ? { length } : {}),
            maxBytes: mb * UPLOAD_MB,
            limitLabel: `${mbLabel(mb)} (config attachments.${mb === limits.file_max_mb ? 'file' : 'image'}_max_mb)`,
            actor: actorOf(principal),
          });
        } catch (err) {
          // A refused upload leaves the rest of the body unread: close the connection instead of keeping a
          // half-read request alive (the client stops sending, a server close does not wait for it).
          reply.header('connection', 'close');
          throw err;
        }
      });
    }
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
  // Task attachments (task VM-147). Controllers are confined to their project by the guard; run tokens to their tasks
  // and the tasks they filed.
  const taskOf = (ref: string, grant: { kind: string; run?: string } | undefined) => {
    const task = deps.repos.tasks.resolve(ref);
    if (!task) throw HttpError.notFound('task not found');
    if (grant?.kind === 'run') {
      const run = deps.repos.runs.get(grant.run!);
      // Its tasks and the tasks it filed (VM-1773: a research run's screenshots on the bugs it filed).
      if (!run?.task_ids.includes(task.id) && task.created_by !== `run:${grant.run}`) {
        throw new HttpError(403, 'forbidden', "run tokens attach files only to their run's tasks and tasks they filed");
      }
    }
    return task;
  };
  if (attach) {
    registerRoute(api, routes.addTaskAttachments, deps, async ({ params, body, principal }) => {
      const task = taskOf(params.id, principal?.grant as { kind: string; run?: string } | undefined);
      const files = await validateAttachments(
        body.attachments,
        attach.limits(task.project_id),
        attach.redact,
        new Date(attach.now()),
        attach.sources?.(actorOf(principal)) ?? {},
      );
      const items = await artifacts.attachToTask({
        task,
        files: files.map((f) => ({ ...f, data: () => attachmentData(f) })),
        actor: actorOf(principal),
      });
      return { items, next_cursor: null };
    });
  }
  registerRoute(api, routes.listTaskAttachments, deps, ({ params, query, principal }) => {
    const task = deps.repos.tasks.resolve(params.id);
    if (!task) throw HttpError.notFound('task not found');
    const items = deps.repos
      .artifacts!.list({ project_id: task.project_id })
      .filter((a) => a.task_ids.includes(task.id));
    return pageList(items, query, principal, {
      filters: filtersOf(routes.listTaskAttachments),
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
      .header('content-disposition', dispositionOf(a.name, active ? 'attachment' : 'inline'));
    return reply.send(data) as never;
  });
  registerRoute(api, routes.deleteArtifact, deps, async ({ params, ifMatch, principal }) => {
    // Controllers remove (and so replace) artifacts of their own project only (task VM-344); others get a 404.
    await artifacts.delete(params.id, actorOf(principal), own(principal?.grant), ifMatch);
    return { ok: true as const };
  });
}

/** An ASCII name needs no second form; another one goes as UTF-8 too: a header takes no such character (VM-2648). */
function dispositionOf(name: string, kind: 'attachment' | 'inline'): string {
  return /^[\x20-\x7e]*$/.test(name) ? `${kind}; filename="${name.replace(/"/g, '')}"` : attachmentHeader(name, kind);
}

async function* emptyBody(): AsyncIterable<Uint8Array> {}
