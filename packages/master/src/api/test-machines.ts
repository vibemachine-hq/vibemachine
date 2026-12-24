/**
 * Test machine routes (task VM-534, SPEC §17.43): `/runs/:id/test-machines` — create, list, exec (a job), follow a
 * script and remove. Owner and run tokens; a run token only for its own run. `/nodes/:id/test-machines` lists a node's
 * machines of every run (owner and global controller, VM-2829).
 */
import { routes } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import type { Principal } from '../auth/routes.js';
import { HttpError } from '../errors.js';
import type { TestMachines } from '../runs/test-machines.js';
import { actorOf } from './actor.js';
import { requestAddress } from '../nodes/bootstrap-url.js';
import { registerRoute, type RegisterDeps } from './register.js';

/** 403 for a run token of another run (project confinement alone would let it reach its siblings' machines). */
function ownRun(principal: Principal | null | undefined, runId: string): void {
  if (principal?.grant.kind === 'run' && principal.grant.run !== runId) {
    throw new HttpError(403, 'forbidden', "a run token can only use its own run's test machines");
  }
}

export function registerTestMachineRoutes(api: FastifyInstance, deps: RegisterDeps, tms: TestMachines): void {
  registerRoute(api, routes.getTestMachines, deps, ({ params, principal }) => {
    ownRun(principal, params.id);
    return tms.list(tms.run(params.id));
  });
  registerRoute(api, routes.getNodeTestMachines, deps, ({ params }) => tms.listOnNode(params.id));
  registerRoute(api, routes.createTestMachine, deps, ({ params, body, principal }) => {
    ownRun(principal, params.id);
    return tms.create(tms.run(params.id), body, actorOf(principal));
  });
  registerRoute(api, routes.execTestMachine, deps, ({ params, body, principal }) => {
    ownRun(principal, params.id);
    return tms.exec(tms.run(params.id), params.tm, body, actorOf(principal));
  });
  registerRoute(api, routes.getTestMachineExec, deps, async ({ params, query, principal, reply }) => {
    ownRun(principal, params.id);
    // A long-poll (VM-1562) ends early when the client goes away (the response closes before it was sent).
    const gone = new AbortController();
    const onClose = () => gone.abort();
    reply.raw.once('close', onClose);
    try {
      return await tms.execLog(
        tms.run(params.id),
        params.tm,
        params.job,
        query.after ?? 0,
        (query.wait_s ?? 0) * 1000,
        gone.signal,
      );
    } finally {
      reply.raw.off('close', onClose);
    }
  });
  registerRoute(api, routes.bootstrapTestMachine, deps, ({ params, principal, request }) => {
    ownRun(principal, params.id);
    return tms.bootstrap(tms.run(params.id), params.tm, actorOf(principal), requestAddress(request));
  });
  registerRoute(api, routes.removeTestMachine, deps, ({ params, principal }) => {
    ownRun(principal, params.id);
    return tms.remove(tms.run(params.id), params.tm, actorOf(principal));
  });
  api.register((scope, _opts, done) => {
    scope.addContentTypeParser('*', (_request, payload, callback) => callback(null, payload));
    registerRoute(scope, routes.copyIntoTestMachine, deps, async ({ params, query, principal, request }) => {
      ownRun(principal, params.id);
      const source = request.body as AsyncIterable<Uint8Array>;
      return tms.copyIn(tms.run(params.id), params.tm, query.path, source);
    });
    registerRoute(scope, routes.copyOutOfTestMachine, deps, async ({ params, query, principal, reply }) => {
      ownRun(principal, params.id);
      const archive = await tms.copyOut(tms.run(params.id), params.tm, query.path);
      return reply.type('application/x-tar').header('cache-control', 'no-store').send(archive) as never;
    });
    done();
  });
}
