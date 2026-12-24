import { filtersOf, routes } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { HttpError } from '../errors.js';
import type { DiagnosisService } from '../runs/diagnoses.js';
import { actorOf } from './actor.js';
import { pageList } from './list.js';
import { registerRoute, type RegisterDeps } from './register.js';

/** Failure diagnoses (task VM-1022): `GET /projects/:id/diagnoses`, `POST /diagnoses/:id/outcome|send`. */
export function registerDiagnosisRoutes(api: FastifyInstance, deps: RegisterDeps, service: DiagnosisService): void {
  registerRoute(api, routes.listDiagnoses, deps, ({ params, query, principal }) => {
    const project = deps.repos.projects.resolve(params.id);
    if (!project) throw HttpError.notFound('project not found');
    return pageList(service.list(project.id, { limit: 500 }), query, principal, {
      filters: filtersOf(routes.listDiagnoses),
      sort: (d) => [d.created_at, d.id],
      order: 'desc',
    });
  });
  registerRoute(api, routes.reportDiagnosis, deps, ({ params, body, principal }) =>
    service.report(params.id, body, actorOf(principal)),
  );
  registerRoute(api, routes.sendDiagnosis, deps, ({ params, principal }) =>
    service.send(params.id, actorOf(principal)),
  );
}
