import { filtersOf, routes } from '@vibem/shared';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { WebSocket } from 'ws';
import { HttpError } from '../errors.js';
import type { NodeService } from '../nodes/index.js';
import { pageList } from './list.js';
import { registerRoute, type RegisterDeps } from './register.js';

/** `/nodes`, `/nodes/tokens`, `/nodes/join` and the node channel `/nodes/ws` (SPEC §3.3, API.md "Nodes"). */
export function registerNodeRoutes(api: FastifyInstance, deps: RegisterDeps, nodes: NodeService): void {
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
      nodes.attach(nodeIds.get(request) as string, socket);
    },
  );
}
