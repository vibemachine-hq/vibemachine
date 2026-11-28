import { createReadStream } from 'node:fs';
import { filtersOf, routes } from '@vibem/shared';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { WebSocket } from 'ws';
import { HttpError } from '../errors.js';
import type { EventBus } from '../events/index.js';
import type { ProbeService } from '../nodes/probes.js';
import type { ProvisionService } from '../nodes/provision.js';
import type { ProvisionSessionService } from '../nodes/provision-sessions.js';
import { actorOf } from './actor.js';
import { pageList } from './list.js';
import { registerRoute, type RegisterDeps } from './register.js';

/** `POST /nodes/provision-tokens` (owner; SPEC §17.36, task 420). */
export function registerProvisionApi(
  api: FastifyInstance,
  deps: RegisterDeps,
  provision: ProvisionService,
  events?: EventBus,
): void {
  registerRoute(api, routes.createProvisionToken, deps, ({ body, principal }) => {
    const actor = actorOf(principal);
    const created = provision.create(body, actor);
    events?.publish({
      type: 'node.provision_token',
      actor,
      summary: `provisioning token for "${created.name}" created (expires ${created.expires_at})`,
      data: { id: created.id, name: created.name, expires_at: created.expires_at },
    });
    return created;
  });
}

/**
 * The public bootstrap endpoints outside `/api` (the line the owner pastes stays short): `GET /bootstrap/ca.pem` (the
 * internal CA the script checks against its fingerprint), `GET /bootstrap/<token>` (the script) and
 * `GET /bootstrap/<token>/probe/<arch>` (the probe build, live token only; task 504 ships the builds).
 */
export function registerBootstrapRoutes(app: FastifyInstance, provision: ProvisionService): void {
  const noStore = { 'cache-control': 'no-store' };
  app.get('/bootstrap/ca.pem', async (_request, reply) => {
    const pem = provision.caPem();
    if (!pem) return reply.code(404).headers(noStore).type('text/plain').send('no internal TLS on this master\n');
    return reply.headers(noStore).type('application/x-pem-file').send(pem);
  });
  app.get<{ Params: { token: string } }>('/bootstrap/:token', async (request, reply) =>
    reply
      .headers(noStore)
      .type('text/x-shellscript; charset=utf-8')
      .send(provision.script(request.params.token, request.headers.host)),
  );
  app.get<{ Params: { token: string; arch: string } }>('/bootstrap/:token/probe/:arch', async (request, reply) => {
    if (!provision.live(request.params.token)) {
      return reply
        .code(410)
        .headers(noStore)
        .type('text/plain')
        .send('this bootstrap link is invalid, used or expired\n');
    }
    const file = provision.probeFile(request.params.arch);
    if (!file) {
      return reply
        .code(404)
        .headers(noStore)
        .type('text/plain')
        .send(`this master has no probe build for ${request.params.arch.slice(0, 20)}\n`);
    }
    return reply.headers(noStore).type('application/gzip').send(createReadStream(file));
  });
}

/** `POST /probes/register` (public, provisioning token), `GET /probes` (owner), WS `/probes/ws` (probe secret). */
export function registerProbeRoutes(api: FastifyInstance, deps: RegisterDeps, probes: ProbeService): void {
  registerRoute(api, routes.registerProbe, deps, ({ body }) => probes.register(body));
  registerRoute(api, routes.listProbes, deps, ({ query, principal }) =>
    pageList(probes.list(), query, principal, {
      filters: filtersOf(routes.listProbes),
      sort: (p) => [p.created_at, p.id],
    }),
  );
  const ids = new WeakMap<FastifyRequest, string>();
  api.get(
    '/probes/ws',
    {
      websocket: true,
      // The probe secret is not an API token (the auth hook leaves the request anonymous): checked here, before the
      // upgrade, so failures are plain HTTP errors.
      preValidation: async (request) => {
        const probe = probes.authenticate(bearerOf(request.headers.authorization));
        if (!probe) throw new HttpError(401, 'unauthorized', 'invalid probe secret');
        ids.set(request, probe.id);
      },
    },
    (socket: WebSocket, request) => probes.attach(ids.get(request) as string, socket),
  );
}

function bearerOf(header: string | undefined): string | undefined {
  const m = /^Bearer\s+(\S+)$/i.exec(header ?? '');
  return m?.[1];
}

/** Provisioning sessions (SPEC §17.36, task 509): owner and the session's own agent run. */
export function registerProvisionSessionRoutes(
  api: FastifyInstance,
  deps: RegisterDeps,
  sessions: ProvisionSessionService,
): void {
  registerRoute(api, routes.createProvision, deps, async ({ body, principal }) => {
    const actor = actorOf(principal);
    const created = sessions.create(body.probe_id, actor);
    // The agent starts with it (task 510); a failure is kept as the session's error, the session still exists.
    if (body.agent !== false && sessions.canStartAgent) return sessions.startAgent(created.id, actor, body.node, true);
    return created;
  });
  registerRoute(api, routes.startProvisionAgent, deps, ({ params, body, principal }) =>
    sessions.startAgent(params.id, actorOf(principal), body.node),
  );
  registerRoute(api, routes.createProvisionJoinToken, deps, ({ params, body, principal }) =>
    sessions.joinToken(params.id, body.name, actorOf(principal), principal?.grant),
  );
  registerRoute(api, routes.listProvisions, deps, ({ query, principal }) =>
    pageList(sessions.list(), query, principal, {
      filters: filtersOf(routes.listProvisions),
      sort: (s) => [s.created_at, s.id],
    }),
  );
  registerRoute(api, routes.getProvision, deps, ({ params, principal }) => sessions.get(params.id, principal?.grant));
  registerRoute(api, routes.proposeProvisionPlan, deps, ({ params, body, principal }) =>
    sessions.propose(params.id, body, actorOf(principal), principal?.grant),
  );
  registerRoute(api, routes.approveProvision, deps, ({ params, body, principal }) =>
    sessions.approve(params.id, body, actorOf(principal)),
  );
  registerRoute(api, routes.rejectProvision, deps, ({ params, body, principal }) =>
    sessions.reject(params.id, body.note, actorOf(principal)),
  );
  registerRoute(api, routes.updateProvisionStep, deps, ({ params, body, principal }) =>
    sessions.updateStep(params.id, params.step, body, actorOf(principal), principal?.grant),
  );
  registerRoute(api, routes.execProvision, deps, ({ params, body, principal }) =>
    sessions.exec(params.id, body, actorOf(principal), principal?.grant),
  );
  registerRoute(api, routes.finishProvision, deps, ({ params, body, principal }) =>
    sessions.finish(params.id, body, actorOf(principal), principal?.grant),
  );
  registerRoute(api, routes.cancelProvision, deps, ({ params, principal }) =>
    sessions.cancel(params.id, actorOf(principal)),
  );
}
