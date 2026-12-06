import { routes } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import type { ChatRequests } from '../runs/chat-requests.js';
import { actorOf } from './actor.js';
import { registerRoute, type RegisterDeps } from './register.js';

/** Chat requests of controller and chat sessions (task VM-994, API.md "Runs"). */
export function registerChatRequestRoutes(api: FastifyInstance, deps: RegisterDeps, requests: ChatRequests): void {
  registerRoute(api, routes.createChatRequest, deps, ({ params, body, principal }) =>
    requests.create(params.id, body, principal?.grant, actorOf(principal)),
  );
  registerRoute(api, routes.getRunChatRequests, deps, ({ params, query, principal }) =>
    requests.list(params.id, principal?.grant, query.state),
  );
  registerRoute(api, routes.getChatRequest, deps, ({ params, principal }) => requests.get(params.id, principal?.grant));
  registerRoute(api, routes.answerChatRequest, deps, ({ params, body, principal }) =>
    requests.answer(params.id, body.answer, actorOf(principal)),
  );
  registerRoute(api, routes.cancelChatRequest, deps, ({ params, body, principal }) =>
    requests.cancel(params.id, body.reason, principal?.grant, actorOf(principal)),
  );
}
