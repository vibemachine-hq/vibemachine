import { filtersOf, routes } from '@vibem/shared';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { WebSocket } from 'ws';
import { HttpError } from '../errors.js';
import { DockerActionService, type DockerActionRequest, type NodeService } from '../nodes/index.js';
import type { EventBus } from '../events/index.js';
import type { Principal } from '../auth/routes.js';
import { actorOf } from './actor.js';
import { pageList } from './list.js';
import { registerRoute, type RegisterDeps } from './register.js';

/** `/nodes`, `/nodes/tokens`, `/nodes/join` and the node channel `/nodes/ws` (SPEC §3.3, API.md "Nodes"). */
export function registerNodeRoutes(
  api: FastifyInstance,
  deps: RegisterDeps,
  nodes: NodeService,
  events?: EventBus,
): void {
  const docker = new DockerActionService(nodes, events);
  const act = (principal: Principal | null, req: DockerActionRequest) =>
    docker.perform(principal!.grant, actorOf(principal), req);
  const force = (q: { force?: 'true' | 'false' | undefined }) => (q.force === 'true' ? { force: true } : {});
  registerRoute(api, routes.getContainerLogs, deps, ({ params, query, principal }) =>
    act(principal, {
      node: params.id,
      action: 'container.logs',
      target: params.container,
      ...(query.tail !== undefined ? { tail: query.tail } : {}),
    }),
  );
  registerRoute(api, routes.inspectContainer, deps, ({ params, principal }) =>
    act(principal, { node: params.id, action: 'container.inspect', target: params.container }),
  );
  registerRoute(api, routes.stopContainer, deps, ({ params, principal }) =>
    act(principal, { node: params.id, action: 'container.stop', target: params.container }),
  );
  registerRoute(api, routes.restartContainer, deps, ({ params, principal }) =>
    act(principal, { node: params.id, action: 'container.restart', target: params.container }),
  );
  registerRoute(api, routes.removeContainer, deps, ({ params, query, principal }) =>
    act(principal, { node: params.id, action: 'container.rm', target: params.container, ...force(query) }),
  );
  registerRoute(api, routes.removeImage, deps, ({ params, query, principal }) =>
    act(principal, { node: params.id, action: 'image.rm', target: params.image, ...force(query) }),
  );
  registerRoute(api, routes.removeVolume, deps, ({ params, query, principal }) =>
    act(principal, { node: params.id, action: 'volume.rm', target: params.volume, ...force(query) }),
  );
  registerRoute(api, routes.listNodes, deps, ({ query, principal }) =>
    pageList(nodes.list(), query, principal, {
      filters: filtersOf(routes.listNodes),
      sort: (n) => [n.name, n.id],
    }),
  );
  registerRoute(api, routes.getNode, deps, ({ params }) => nodes.load(params.id));
  registerRoute(api, routes.getNodeInventory, deps, ({ params }) => nodes.inventory(params.id));
  registerRoute(api, routes.getProjectContainers, deps, ({ params }) => {
    const project = deps.repos.projects.resolve(params.id);
    if (!project) throw HttpError.notFound('project not found');
    return nodes.projectInventory(project.id);
  });
  registerRoute(api, routes.wipeNodeAccounts, deps, ({ params }) => nodes.wipeAccounts(params.id));
  registerRoute(api, routes.nodeDiskGc, deps, ({ params, body }) => nodes.diskGc(params.id, body));
  registerRoute(api, routes.patchNode, deps, ({ params, body, ifMatch }) => nodes.patch(params.id, body, ifMatch));
  registerRoute(api, routes.createNodeJoinToken, deps, ({ body }) => nodes.createJoinToken(body));
  registerRoute(api, routes.joinNode, deps, ({ body }) => nodes.join(body));

  const nodeIds = new WeakMap<FastifyRequest, string>();
  api.get(
    '/nodes/ws',
    {
      websocket: true,
      // Before the upgrade, so failures are plain HTTP errors in the API error format.
      preValidation: async (request) => {
        const grant = request.principal?.grant;
        if (!grant) {
          throw new HttpError(
            401,
            'unauthorized',
            request.invalidToken ? 'invalid or expired API token' : 'authentication required',
          );
        }
        if (grant.kind !== 'node') throw new HttpError(403, 'forbidden', 'the node channel needs a node token');
        nodeIds.set(request, grant.node);
      },
    },
    (socket: WebSocket, request) => {
      // TLS to us or to a trusted proxy (`request.protocol` honours X-Forwarded-Proto only from VIBEM_TRUSTED_PROXIES),
      // or a loopback peer (the in-process node): only then may session secrets use this channel (task 214).
      const secure = request.protocol === 'https' || isLoopback(request.ip);
      nodes.attach(nodeIds.get(request) as string, socket, { secure });
    },
  );
}

/** 127.0.0.0/8, ::1 and their IPv4-mapped form. */
function isLoopback(ip: string): boolean {
  return ip === '::1' || /^(?:::ffff:)?127\./.test(ip);
}
