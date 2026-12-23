import { createReadStream } from 'node:fs';
import { filtersOf, routes } from '@vibem/shared';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { WebSocket } from 'ws';
import { HttpError } from '../errors.js';
import type { EventBus } from '../events/index.js';
import { normalArch, type NodeImageSource } from '../nodes/node-image.js';
import type { ProbeService } from '../nodes/probes.js';
import type { ProvisionService } from '../nodes/provision.js';
import type { ProvisionSessionService } from '../nodes/provision-sessions.js';
import type { InboxService } from '../inbox/service.js';
import { actorOf } from './actor.js';
import { sendProvisionTokenToInbox, viaOwnerInbox } from './token-inbox.js';
import { pageList } from './list.js';
import { requestAddress } from '../nodes/bootstrap-url.js';
import { registerRoute, type RegisterDeps } from './register.js';

/** `POST /nodes/provision-tokens` (owner and global controller; SPEC §17.36, tasks 420/VM-437). */
export function registerProvisionApi(
  api: FastifyInstance,
  deps: RegisterDeps,
  provision: ProvisionService,
  events?: EventBus,
  /** The owner's inbox: bootstrap lines of the global controller go there (task VM-437); absent = 503 for it. */
  inbox?: () => InboxService | undefined,
): void {
  registerRoute(api, routes.createProvisionToken, deps, ({ body, principal, request }) => {
    const actor = actorOf(principal);
    const ownerInbox = inbox?.();
    const toInbox = viaOwnerInbox(principal, ownerInbox);
    const created = provision.create(body, actor, requestAddress(request));
    events?.publish({
      type: 'node.provision_token',
      actor,
      summary: `provisioning token for "${created.name}" created (expires ${created.expires_at})`,
      data: { id: created.id, name: created.name, expires_at: created.expires_at },
    });
    // The global controller never sees the line (task VM-437): it goes to the owner's inbox.
    return toInbox ? sendProvisionTokenToInbox(ownerInbox, created, actor) : created;
  });
}

/**
 * The public bootstrap endpoints outside `/api` (the line the owner pastes stays short): `GET /bootstrap/ca.pem` (the
 * internal CA the script checks against its fingerprint), `GET /bootstrap/<token>` (the script) and
 * `GET /bootstrap/<token>/probe/<arch>` (the probe build, live token only; task 504 ships the builds).
 */
export function registerBootstrapRoutes(
  app: FastifyInstance,
  provision: ProvisionService,
  nodeImage?: NodeImageRoute,
): void {
  const noStore = { 'cache-control': 'no-store' };
  if (nodeImage) registerNodeImageRoute(app, nodeImage, noStore);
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

export interface NodeImageRoute {
  /** The image to serve (`VIBEM_NODE_IMAGE`). */
  name: string;
  /** Undefined: this master has no Docker daemon to read it from. */
  source: NodeImageSource | undefined;
  /** Whether the bearer is a live node join token (checked, not used up). */
  joinTokenLive: (secret: string) => boolean;
  /**
   * Where a joining machine pulls the node image of an architecture from the registry (task VM-268): the image and a
   * read-only login (null password = anonymous); null = no registry configured.
   */
  registryPull?: (
    arch: string,
    /** The `Host` the machine reached the master by: the built-in registry's address (VM-292). */
    host?: string,
  ) => {
    image: string;
    registry: string;
    username: string | null;
    password: string | null;
    /** `http` = a plain-HTTP registry (task VM-291); absent = https. */
    scheme?: 'http' | 'https';
    /** The registry serves the internal CA's certificate (the built-in one, VM-292). */
    ca?: boolean;
  } | null;
  events?: EventBus;
}

/**
 * `GET /bootstrap/node-image/<arch>` (task 514): `docker save` of the master's node image for a machine being
 * provisioned; bearer = its node join token. 401 without a live join token, 404 when the image or its architecture is
 * not on this master (the script falls back to `docker pull`).
 */
function registerNodeImageRoute(app: FastifyInstance, route: NodeImageRoute, noStore: Record<string, string>): void {
  /**
   * `GET /bootstrap/node-registry/<arch>` (task VM-268): where the node image of the machine's architecture is in the
   * registry, as lines for the shell (image, registry host, username, password — those two empty for an anonymous
   * pull — the registry's scheme `http`/`https`, task VM-291, and `ca` when the registry serves the internal CA's
   * certificate, the built-in one: the script puts the CA into `/etc/docker/certs.d/<host>/ca.crt`, VM-292); bearer =
   * its join token, not used up. 404 when no registry is configured.
   */
  app.get<{ Params: { arch: string } }>('/bootstrap/node-registry/:arch', async (request, reply) => {
    const text = (code: number, msg: string) => reply.code(code).headers(noStore).type('text/plain').send(`${msg}\n`);
    const secret = bearerOf(request.headers.authorization);
    if (!secret || !route.joinTokenLive(secret)) return text(401, 'a live node join token is required');
    const want = normalArch(request.params.arch.slice(0, 20));
    if (!/^[a-z0-9_]{1,20}$/.test(want)) return text(400, 'unknown architecture');
    const pull = route.registryPull?.(want, request.headers.host) ?? null;
    if (!pull) return text(404, 'no container registry is configured on this master');
    route.events?.publish({
      type: 'node.registry_pull_served',
      actor: 'system',
      summary: `registry location of the ${want} node image sent to a machine being provisioned`,
      data: { image: pull.image, arch: want, anonymous: pull.password === null },
    });
    return text(
      200,
      [
        pull.image,
        pull.registry,
        pull.username ?? '',
        pull.password ?? '',
        pull.scheme ?? 'https',
        pull.ca ? 'ca' : '',
      ].join('\n'),
    );
  });
  app.get<{ Params: { arch: string } }>('/bootstrap/node-image/:arch', async (request, reply) => {
    const text = (code: number, msg: string) => reply.code(code).headers(noStore).type('text/plain').send(`${msg}\n`);
    const secret = bearerOf(request.headers.authorization);
    if (!secret || !route.joinTokenLive(secret)) return text(401, 'a live node join token is required');
    const want = normalArch(request.params.arch.slice(0, 20));
    if (!route.source) return text(404, 'this master has no Docker daemon to serve the node image from');
    const have = await route.source.arch(route.name).catch(() => null);
    if (!have) return text(404, `this master does not have the image ${route.name}`);
    if (normalArch(have) !== want) {
      return text(404, `this master has ${route.name} for ${normalArch(have)} only, not ${want}: use a registry`);
    }
    const stream = await route.source.save(route.name);
    route.events?.publish({
      type: 'node.image_served',
      actor: 'system',
      summary: `node image ${route.name} (${want}) sent to a machine being provisioned`,
      data: { image: route.name, arch: want },
    });
    return reply
      .headers({ ...noStore, 'content-disposition': `attachment; filename="vibem-node-${want}.tar"` })
      .type('application/x-tar')
      .send(stream);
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
    const created = sessions.create(body.probe_id, actor, principal?.grant);
    // The agent starts with it (task 510); a failure is kept as the session's error, the session still exists. A run
    // driving its own test machine is the agent itself (task VM-535).
    if (principal?.grant.kind === 'run') return created;
    if (body.agent !== false && sessions.canStartAgent) return sessions.startAgent(created.id, actor, body.node, true);
    return created;
  });
  registerRoute(api, routes.startProvisionAgent, deps, ({ params, body, principal }) =>
    sessions.startAgent(params.id, actorOf(principal), body.node, false, body.force === true),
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
    sessions.approve(params.id, body, actorOf(principal), principal?.grant),
  );
  registerRoute(api, routes.rejectProvision, deps, ({ params, body, principal }) =>
    sessions.reject(params.id, body.note, actorOf(principal)),
  );
  registerRoute(api, routes.retryProvisionStep, deps, ({ params, principal }) =>
    sessions.retryStep(params.id, params.step, actorOf(principal), principal?.grant),
  );
  registerRoute(api, routes.updateProvisionStep, deps, ({ params, body, principal }) =>
    sessions.updateStep(params.id, params.step, body, actorOf(principal), principal?.grant),
  );
  registerRoute(api, routes.execProvision, deps, ({ params, body, principal }) =>
    sessions.exec(params.id, body, actorOf(principal), principal?.grant),
  );
  registerRoute(api, routes.joinProvision, deps, ({ params, body, principal }) =>
    sessions.join(params.id, body, actorOf(principal), principal?.grant),
  );
  registerRoute(api, routes.finishProvision, deps, ({ params, body, principal }) =>
    sessions.finish(params.id, body, actorOf(principal), principal?.grant),
  );
  registerRoute(api, routes.cancelProvision, deps, ({ params, principal }) =>
    sessions.cancel(params.id, actorOf(principal), principal?.grant),
  );
  // Removing a machine completely (task VM-182).
  registerRoute(api, routes.deleteProbe, deps, ({ params, query, principal }) =>
    sessions.removeMachine(params.id, actorOf(principal), query.undo === true),
  );
  registerRoute(api, routes.deleteProvision, deps, ({ params, principal }) => {
    sessions.deleteSession(params.id, actorOf(principal));
    return { ok: true as const };
  });
  registerRoute(api, routes.clearProvisions, deps, ({ principal }) => ({
    deleted: sessions.clearEnded(actorOf(principal)),
  }));
}
