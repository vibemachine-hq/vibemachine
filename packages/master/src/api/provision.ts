import { createReadStream } from 'node:fs';
import { routes } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import type { EventBus } from '../events/index.js';
import type { ProvisionService } from '../nodes/provision.js';
import { actorOf } from './actor.js';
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
    return reply.headers(noStore).type('application/octet-stream').send(createReadStream(file));
  });
}
