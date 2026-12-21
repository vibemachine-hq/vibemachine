import { filtersOf, routes } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { projectRestriction } from '../auth/authorize.js';
import type { Principal } from '../auth/routes.js';
import type { PipelineRunService } from '../pipelines/executor.js';
import type { PipelineCaller, PipelineService } from '../pipelines/service.js';
import type { PipelineTriggers } from '../pipelines/triggers.js';
import { actorOf } from './actor.js';
import { pageList } from './list.js';
import { registerRoute, type RegisterDeps } from './register.js';

function callerOf(principal: Principal | null): PipelineCaller {
  const kind = principal?.grant.kind;
  return {
    actor: actorOf(principal),
    project: principal ? projectRestriction(principal.grant) : null,
    kind: kind === 'owner' || kind === 'controller' || kind === 'run' ? kind : 'other',
  };
}

/**
 * `/pipelines`, `/pipelines/:id`, `/pipelines/:id/test` (SPEC §17.45, task VM-987); runs (`/pipelines/:id/run|runs`,
 * `/pipeline-runs/:id[/cancel|/rerun]`, task VM-988) when the executor is there.
 */
export function registerPipelineRoutes(
  api: FastifyInstance,
  deps: RegisterDeps,
  pipelines: PipelineService,
  runs?: PipelineRunService,
): void {
  registerRoute(api, routes.listPipelines, deps, ({ query, principal }) =>
    pageList(
      pipelines.list(query.project, callerOf(principal)).map((p) => pipelines.withNeeds(p)),
      query,
      principal,
      {
        filters: filtersOf(routes.listPipelines),
        sort: (p) => [p.name, p.id],
      },
    ),
  );
  registerRoute(api, routes.getPipeline, deps, ({ params, query, principal }) =>
    pipelines.withNeeds(pipelines.get(params.id, query.project, callerOf(principal))),
  );
  registerRoute(api, routes.createPipeline, deps, ({ body, principal }) =>
    pipelines.withNeeds(pipelines.create(body, callerOf(principal))),
  );
  registerRoute(api, routes.patchPipeline, deps, ({ params, query, body, ifMatch, principal }) =>
    pipelines.withNeeds(pipelines.patch(params.id, body, ifMatch, query.project, callerOf(principal))),
  );
  registerRoute(api, routes.deletePipeline, deps, ({ params, query, principal }) =>
    pipelines.delete(params.id, query.project, callerOf(principal)),
  );
  registerRoute(api, routes.testPipeline, deps, ({ params, query, body, principal }) =>
    pipelines.test(params.id, body, query.project, callerOf(principal)),
  );
  if (!runs) return;
  registerRoute(api, routes.runPipeline, deps, ({ params, query, body, principal }) =>
    runs.manual(params.id, body, query.project, callerOf(principal)),
  );
  registerRoute(api, routes.listPipelineRuns, deps, ({ params, query, principal }) =>
    pageList(runs.list(params.id, query.project, callerOf(principal)), query, principal, {
      filters: filtersOf(routes.listPipelineRuns),
      sort: (r) => [r.created_at, r.id],
      order: 'desc',
    }),
  );
  registerRoute(api, routes.getPipelineRun, deps, ({ params, principal }) =>
    runs.detail(params.id, callerOf(principal)),
  );
  registerRoute(api, routes.cancelPipelineRun, deps, ({ params, principal }) =>
    runs.cancel(params.id, callerOf(principal)),
  );
  registerRoute(api, routes.rerunPipelineRun, deps, ({ params, body, principal }) =>
    runs.rerun(params.id, body.from_step, callerOf(principal)),
  );
}

/**
 * `POST /pipelines/:id/hooks` (SPEC §17.45.3, task VM-989): public, authenticated by the HMAC-SHA256 signature of
 * the raw body (`X-VibeMachine-Signature`), so the body is kept as text in a scope of its own.
 */
export function registerPipelineHooks(api: FastifyInstance, triggers: PipelineTriggers): void {
  void api.register(async (scope) => {
    scope.addContentTypeParser(['application/json', 'text/plain'], { parseAs: 'string' }, (_req, body, done) =>
      done(null, body),
    );
    scope.post<{ Params: { id: string } }>(
      '/pipelines/:id/hooks',
      { bodyLimit: 128 * 1024 },
      async (request, reply) => {
        const header = (name: string) => {
          const v = request.headers[name];
          return Array.isArray(v) ? v[0] : v;
        };
        const raw = typeof request.body === 'string' ? request.body : '';
        const signature = header('x-vibemachine-signature');
        const delivery = header('x-vibemachine-delivery');
        const res = await triggers.webhook(request.params.id, raw, {
          ...(signature !== undefined ? { signature } : {}),
          ...(delivery !== undefined ? { delivery } : {}),
        });
        return reply.code(res.status).send(res.body);
      },
    );
  });
}
