import { filtersOf, routes } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import type { Project, Run } from '@vibem/shared';
import { sessionRunId } from '../auth/tokens.js';
import { HttpError } from '../errors.js';
import type { ConfirmationService } from '../confirmations/service.js';
import type { ControllerRequests } from '../inbox/controller-requests.js';
import { inboxContext } from '../inbox/context.js';
import type { InboxService } from '../inbox/index.js';
import type { TaskService } from '../tasks/index.js';
import type { NarrowRights } from '../runs/narrow-rights.js';
import { actorOf } from './actor.js';
import { pageList } from './list.js';
import { registerRoute, type RegisterDeps } from './register.js';

/** `/inbox` (SPEC §4.5, API.md "Inbox, activity"). */
export function registerInboxRoutes(
  api: FastifyInstance,
  deps: RegisterDeps,
  inbox: InboxService,
  tasks: TaskService,
  confirmations?: ConfirmationService,
  requests?: ControllerRequests,
  rights?: NarrowRights,
): void {
  const grantOf = (p: { grant: Parameters<TaskService['actorFor']>[0] } | null) => p?.grant ?? null;
  const who = (principal: Parameters<typeof actorOf>[0]) =>
    tasks.actorFor(grantOf(principal as never), actorOf(principal));

  // Newest first.
  // Every item read carries its project and linked tasks (task VM-929: the inbox groups by them).
  registerRoute(api, routes.listInbox, deps, ({ query, principal }) => {
    const page = pageList(inbox.list(query, grantOf(principal), actorOf(principal)), query, principal, {
      filters: filtersOf(routes.listInbox),
      sort: (i) => [i.created_at, i.id],
      order: 'desc',
    });
    return { ...page, items: page.items.map(inboxContext(deps.repos, grantOf(principal))) };
  });
  registerRoute(api, routes.getInboxItem, deps, ({ params, principal }) =>
    inboxContext(deps.repos, grantOf(principal))(inbox.load(params.id, grantOf(principal))),
  );
  // The pending call of a confirmation item and its result once executed on approval (task VM-1035).
  if (confirmations) {
    registerRoute(api, routes.getConfirmation, deps, ({ params, query, principal, request }) =>
      confirmations.view(
        params.id,
        grantOf(principal),
        query.wait ?? 0,
        sessionRunId(principal),
        () => request.raw.socket?.destroyed === true,
      ),
    );
    // The same items as cards in the chat of the session that asked (task VM-3111); answered through the inbox.
    registerRoute(api, routes.getRunConfirmations, deps, ({ params }) => ({ items: confirmations.cards(params.id) }));
    registerRoute(api, routes.askConfirmationAgain, deps, ({ params }) => confirmations.askAgain(params.id));
  }
  // Owner only by its scope and never opened by allow_all (task VM-437).
  registerRoute(api, routes.getInboxSecret, deps, ({ params }) => inbox.secret(params.id));
  registerRoute(api, routes.createInboxItem, deps, ({ body, principal }) => {
    inbox.checkOneQuestion(body);
    return inbox.create(body, grantOf(principal), who(principal));
  });
  // Task VM-882: a heads-up or information nobody answers; never a controller turn.
  registerRoute(api, routes.addNotice, deps, ({ params, body, principal }) => {
    const project = deps.repos.projects.resolve(params.id);
    if (!project) throw HttpError.notFound('project not found');
    return inbox.notice(project.id, body, who(principal));
  });
  if (requests) {
    // Task VM-244: a run asks the project controller for an action it cannot do; run tokens: their own run.
    registerRoute(api, routes.requestController, deps, async ({ params, body, principal }) => {
      const grant = grantOf(principal);
      if (grant?.kind === 'run' && grant.run !== params.id) {
        throw new HttpError(403, 'forbidden', 'a run token can only file requests for its own run');
      }
      const run = deps.repos.runs.get(params.id) as Run | undefined;
      const project = run ? (deps.repos.projects.get(run.project_id) as Project | undefined) : undefined;
      if (!run || !project) throw HttpError.notFound('run not found');
      return requests.request(project, run, body, grant, who(principal));
    });
  }
  if (rights) {
    // VM-3161: small own actions of a run.
    registerRoute(api, routes.withdrawInboxItem, deps, ({ params, body, principal }) =>
      rights.withdraw(inbox.load(params.id, grantOf(principal)), body.reason, grantOf(principal), who(principal)),
    );
    registerRoute(api, routes.createRunOwnerTask, deps, ({ params, body, principal }) =>
      rights.ownerTask(params.id, body, grantOf(principal), who(principal)),
    );
    registerRoute(api, routes.startRunCi, deps, ({ params, body, principal }) =>
      rights.startCi(params.id, body, grantOf(principal), who(principal)),
    );
    registerRoute(api, routes.unblockTask, deps, ({ params, body, principal }) =>
      rights.unblock(tasks.load(params.id), body, grantOf(principal), who(principal)),
    );
    registerRoute(api, routes.raiseTask, deps, ({ params, body, principal }) =>
      rights.raise(tasks.load(params.id), body, grantOf(principal), who(principal)),
    );
    registerRoute(api, routes.editOwnMemory, deps, ({ params, body, principal }) => {
      const memory = deps.repos.memory.get(params.id);
      if (!memory) throw HttpError.notFound('memory entry not found');
      return { memory: rights.editMemory(memory, body, grantOf(principal), who(principal)) };
    });
  }
  // The owner's messages on a discussed item also reach the controller (task VM-932, the discuss panel).
  registerRoute(api, routes.addInboxMessage, deps, ({ params, body, principal }) =>
    inbox.say(inbox.load(params.id, grantOf(principal)), body.text, actorOf(principal)),
  );
  // Task VM-932: a controller's proposed answer, applied or ignored by the owner in the inbox.
  registerRoute(api, routes.suggestInboxAnswer, deps, ({ params, body, principal }) =>
    inbox.suggest(inbox.load(params.id, grantOf(principal)), body, actorOf(principal)),
  );
  registerRoute(api, routes.dismissInboxSuggestion, deps, ({ params, principal }) =>
    inbox.dismissSuggestion(inbox.load(params.id, grantOf(principal)), actorOf(principal)),
  );
  registerRoute(api, routes.answerInboxItem, deps, ({ params, body, principal, expectVersion }) =>
    inbox.answer(expectVersion(inbox.load(params.id, grantOf(principal))), body, who(principal)),
  );
  registerRoute(api, routes.resolveInboxItem, deps, ({ params, principal, expectVersion }) =>
    inbox.resolve(expectVersion(inbox.load(params.id, grantOf(principal))), who(principal)),
  );
  registerRoute(api, routes.acknowledgeInboxItem, deps, ({ params, principal }) =>
    inbox.acknowledge(inbox.load(params.id, grantOf(principal)), actorOf(principal)),
  );
  registerRoute(api, routes.acknowledgeInboxItems, deps, ({ body, principal }) => ({
    items: inbox.acknowledgeMany(
      body.ids.map((id) => inbox.load(id, grantOf(principal))),
      actorOf(principal),
    ),
  }));
  // Task VM-933: one action on many items, per-item results.
  registerRoute(api, routes.bulkInboxItems, deps, ({ body, principal }) =>
    inbox.bulk(body, grantOf(principal), who(principal)),
  );
  // Task VM-934: "Clear stale" in the inbox header.
  registerRoute(api, routes.clearStaleInboxItems, deps, ({ body, principal }) => ({
    items: inbox.clearStale(inbox.projectRef(body.project), grantOf(principal), actorOf(principal)),
  }));
  registerRoute(api, routes.muteInboxItem, deps, ({ params, body, principal, expectVersion }) =>
    inbox.mute(expectVersion(inbox.load(params.id, grantOf(principal))), body.minutes, actorOf(principal)),
  );
  registerRoute(api, routes.discussInboxItem, deps, async ({ params, principal }) => {
    const { run_id } = await inbox.discuss(inbox.load(params.id, grantOf(principal)), actorOf(principal));
    return { ok: true as const, run_id };
  });
  // Task VM-460: an owner check to the global controller's danger session.
  registerRoute(api, routes.takeInboxItem, deps, ({ params, principal }) =>
    inbox
      .take(inbox.load(params.id, grantOf(principal)), actorOf(principal))
      .then((r) => ({ ok: true as const, ...r })),
  );
}
