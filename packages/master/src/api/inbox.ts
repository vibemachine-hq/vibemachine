import { filtersOf, routes } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import type { InboxService } from '../inbox/index.js';
import type { TaskService } from '../tasks/index.js';
import { actorOf } from './actor.js';
import { pageList } from './list.js';
import { registerRoute, type RegisterDeps } from './register.js';

/** `/inbox` (SPEC §4.5, API.md "Inbox, activity"). */
export function registerInboxRoutes(
  api: FastifyInstance,
  deps: RegisterDeps,
  inbox: InboxService,
  tasks: TaskService,
): void {
  const grantOf = (p: { grant: Parameters<TaskService['actorFor']>[0] } | null) => p?.grant ?? null;
  const who = (principal: Parameters<typeof actorOf>[0]) =>
    tasks.actorFor(grantOf(principal as never), actorOf(principal));

  // Newest first.
  registerRoute(api, routes.listInbox, deps, ({ query, principal }) =>
    pageList(inbox.list(query, grantOf(principal), actorOf(principal)), query, principal, {
      filters: filtersOf(routes.listInbox),
      sort: (i) => [i.created_at, i.id],
      order: 'desc',
    }),
  );
  registerRoute(api, routes.getInboxItem, deps, ({ params, principal }) => inbox.load(params.id, grantOf(principal)));
  registerRoute(api, routes.createInboxItem, deps, ({ body, principal }) =>
    inbox.create(body, grantOf(principal), who(principal)),
  );
  registerRoute(api, routes.addInboxMessage, deps, ({ params, body, principal }) =>
    inbox.message(inbox.load(params.id, grantOf(principal)), body.text, actorOf(principal)),
  );
  registerRoute(api, routes.answerInboxItem, deps, ({ params, body, principal, expectVersion }) =>
    inbox.answer(expectVersion(inbox.load(params.id, grantOf(principal))), body, who(principal)),
  );
  registerRoute(api, routes.resolveInboxItem, deps, ({ params, principal, expectVersion }) =>
    inbox.resolve(expectVersion(inbox.load(params.id, grantOf(principal))), who(principal)),
  );
  registerRoute(api, routes.muteInboxItem, deps, ({ params, body, principal, expectVersion }) =>
    inbox.mute(expectVersion(inbox.load(params.id, grantOf(principal))), body.minutes, actorOf(principal)),
  );
  registerRoute(api, routes.discussInboxItem, deps, async ({ params, principal }) => {
    const { run_id } = await inbox.discuss(inbox.load(params.id, grantOf(principal)), actorOf(principal));
    return { ok: true as const, run_id };
  });
}
