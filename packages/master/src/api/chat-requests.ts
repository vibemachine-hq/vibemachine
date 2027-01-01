import { API_PREFIX, routes, type Run } from '@vibem/shared';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { HttpError } from '../errors.js';
import type { ChatFiles } from '../runs/chat-files.js';
import type { OwnerCall } from '../runs/chat-owner-actions.js';
import type { ChatRequests } from '../runs/chat-requests.js';
import type { ControllerEvents } from '../runs/controller-events.js';
import { sessionRunId } from '../auth/tokens.js';
import { explicitPermission } from '../auth/permissions.js';
import { actorOf } from './actor.js';
import { registerRoute, type RegisterDeps } from './register.js';

/** Headers an applied owner action carries over: the owner's credentials, origin and address (like vibem-mcp). */
const FORWARD = ['authorization', 'cookie', 'origin', 'host', 'x-forwarded-for', 'x-forwarded-proto'] as const;

/**
 * The answering owner's own API access (task VM-998): an `owner_action` is replayed through the API with exactly the
 * credentials of the request that applies it, so it gets the owner's rights and nothing more, and the API's
 * authorization, guards, confirmations and audit apply as if the owner made the call. `requestId` marks its events.
 */
export function ownerCallFor(api: FastifyInstance, request: FastifyRequest): OwnerCall {
  const headers: Record<string, string> = { 'user-agent': 'vibem-owner-action' };
  for (const h of FORWARD) {
    const v = request.headers[h];
    if (typeof v === 'string') headers[h] = v;
  }
  return async (call, requestId) => {
    const res = await api.inject({
      method: call.method as 'POST',
      url: `${API_PREFIX}${call.url}`,
      headers: {
        ...headers,
        'x-request-id': requestId,
        ...(call.body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(call.ifMatch ? { 'if-match': call.ifMatch } : {}),
      },
      remoteAddress: request.ip,
      ...(call.body !== undefined ? { payload: JSON.stringify(call.body) } : {}),
    });
    let body: unknown = res.body;
    try {
      body = res.body ? JSON.parse(res.body) : undefined;
    } catch {
      // not JSON: kept as text
    }
    return { status: res.statusCode, body };
  };
}

/** Chat requests of controller and chat sessions (task VM-994, API.md "Runs"). */
export function registerChatRequestRoutes(api: FastifyInstance, deps: RegisterDeps, requests: ChatRequests): void {
  registerRoute(api, routes.createChatRequest, deps, ({ params, body, principal }) =>
    requests.create(params.id, body, principal?.grant, actorOf(principal)),
  );
  registerRoute(api, routes.getRunChatRequests, deps, ({ params, query, principal }) =>
    requests.list(params.id, principal?.grant, query.state, sessionRunId(principal)),
  );
  registerRoute(api, routes.getRunFollowUps, deps, ({ params, query, principal }) =>
    requests.listFollowUps(params.id, principal?.grant, query.all === true),
  );
  registerRoute(api, routes.getChatRequest, deps, ({ params, principal }) =>
    requests.get(params.id, principal?.grant, sessionRunId(principal)),
  );
  registerRoute(api, routes.answerChatRequest, deps, ({ params, body, principal, request }) =>
    requests.answer(params.id, body.answer, actorOf(principal), {
      ownerCall: ownerCallFor(api, request),
      ...(body.note ? { note: body.note } : {}),
    }),
  );
  registerRoute(api, routes.cancelChatRequest, deps, ({ params, body, principal }) =>
    requests.cancel(params.id, body.reason, principal?.grant, actorOf(principal)),
  );
  registerRoute(api, routes.getChatRequestProgress, deps, ({ params, principal }) =>
    requests.progressStatus(params.id, principal?.grant),
  );
  // A node_history dataset follows nodes.read (VM-1942): an explicit deny of the caller's role refuses it.
  registerRoute(api, routes.getChatRequestData, deps, ({ params, principal, request }) =>
    requests.tableData(params.id, principal?.grant, () => {
      explicitPermission(request, 'nodes.read');
    }),
  );
  registerRoute(api, routes.retryChatRequest, deps, ({ params, principal, request }) =>
    requests.retry(params.id, actorOf(principal), ownerCallFor(api, request)),
  );
  registerRoute(api, routes.startChatRequestLogin, deps, ({ params, body, principal }) =>
    requests.startLogin(params.id, body.node, actorOf(principal)),
  );
  registerRoute(api, routes.reportChatRequestResults, deps, ({ params, body, principal }) =>
    requests.results(params.id, body.results, principal?.grant, actorOf(principal)),
  );
}

/** Requests from runs in a controller's chat (task VM-3159). */
export function registerControllerEventRoutes(
  api: FastifyInstance,
  deps: RegisterDeps,
  events: ControllerEvents,
): void {
  registerRoute(api, routes.getRunControllerEvents, deps, ({ params }) => {
    const run = deps.repos.runs.get(params.id) as Run | undefined;
    if (!run) throw HttpError.notFound('run not found');
    return { items: events.listOf(run) };
  });
  registerRoute(api, routes.getControllerEvent, deps, ({ params, principal }) =>
    events.get(params.id, principal?.grant),
  );
  registerRoute(api, routes.updateControllerEvent, deps, ({ params, body, principal }) =>
    events.update(params.id, body, principal?.grant, actorOf(principal)),
  );
  registerRoute(api, routes.sayControllerEvent, deps, ({ params, body, principal }) =>
    events.say(params.id, body, principal?.grant, actorOf(principal)),
  );
}

/** Files for the owner in a chat (task VM-1414): `POST /runs/:id/chat-files`. */
export function registerChatFileRoutes(api: FastifyInstance, deps: RegisterDeps, files: ChatFiles): void {
  registerRoute(api, routes.sendChatFiles, deps, ({ params, body, principal }) => {
    if (!principal) throw new HttpError(401, 'unauthorized', 'authentication required');
    return files.send(params.id, body, principal.grant, actorOf(principal));
  });
}
