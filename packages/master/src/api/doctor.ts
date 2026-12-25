import type { NodeUpdatePlans } from '../nodes/update-plan.js';
import { routes } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import type { DiagnosticsService, DoctorService } from '../doctor/index.js';
import { sessionRunId } from '../auth/tokens.js';
import { actorOf } from './actor.js';
import { registerRoute, type RegisterDeps } from './register.js';

/** `/doctor` (SPEC §17.37, task VM-121): the last self-test report; run it now. */
export function registerDoctorRoutes(api: FastifyInstance, deps: RegisterDeps, doctor: DoctorService): void {
  registerRoute(api, routes.getDoctor, deps, () => doctor.state());
  registerRoute(api, routes.runDoctor, deps, ({ principal }) => doctor.run('manual', actorOf(principal)));
}

/** Diagnose with controller (SPEC §17.37, task VM-30): the brief, read-only inspection, approved fix plans. */
export function registerDiagnosticsRoutes(
  api: FastifyInstance,
  deps: RegisterDeps,
  diagnostics: DiagnosticsService,
): void {
  registerRoute(api, routes.diagnose, deps, ({ body, principal }) => diagnostics.diagnose(body, actorOf(principal)));
  registerRoute(api, routes.inspectMachine, deps, ({ body, principal }) =>
    body.wait === false
      ? diagnostics.startInspect(body, actorOf(principal))
      : diagnostics.inspect(body, actorOf(principal)),
  );
  registerRoute(
    api,
    routes.applyFix,
    deps,
    ({ body, principal }) =>
      body.wait === false && !body.dry_run
        ? diagnostics.startFix(body, actorOf(principal))
        : diagnostics.fix(body, actorOf(principal)),
    { validate: ({ body }) => void diagnostics.checkPlan(body) },
  );
}

/** `POST /nodes/:id/update` (task VM-196): an approved update plan run as root through a probe on the node's machine. */
export function registerNodeUpdateRoute(api: FastifyInstance, deps: RegisterDeps, plans: NodeUpdatePlans): void {
  registerRoute(
    api,
    routes.updateNode,
    deps,
    ({ params, body, principal }) =>
      body.wait === false
        ? plans.start(params.id, body, actorOf(principal), sessionRunId(principal))
        : plans.apply(params.id, body, actorOf(principal), sessionRunId(principal)),
    { validate: ({ params, body }) => plans.check(params.id, body) },
  );
}
