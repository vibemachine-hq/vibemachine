import { filtersOf, routes } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import type { PushService } from '../push/service.js';
import { pageList } from './list.js';
import { registerRoute, type RegisterDeps } from './register.js';

/** `/push/key`, `/push/subscribe`, `/push/subscriptions[/:id]`, `/push/test` (owner, task 86). */
export function registerPushRoutes(api: FastifyInstance, deps: RegisterDeps, push: PushService): void {
  registerRoute(api, routes.getPushKey, deps, () => push.publicKey());
  registerRoute(api, routes.subscribePush, deps, ({ body, request }) => {
    const ua = request.headers['user-agent'];
    return push.subscribe(body, typeof ua === 'string' ? ua : null);
  });
  registerRoute(api, routes.listPushSubscriptions, deps, ({ query, principal }) =>
    pageList(push.list(), query, principal, {
      filters: filtersOf(routes.listPushSubscriptions),
      sort: (s) => [s.created_at, s.id],
    }),
  );
  registerRoute(api, routes.deletePushSubscription, deps, ({ params }) => push.delete(params.id));
  registerRoute(api, routes.testPush, deps, ({ body }) => push.test(body.id));
  registerRoute(api, routes.testTelegram, deps, async () =>
    push.telegram ? push.telegram.test() : { ok: false, error: 'Telegram is not available on this master' },
  );
  registerRoute(api, routes.testNtfy, deps, async () =>
    push.ntfy ? push.ntfy.test() : { ok: false, error: 'ntfy is not available on this master' },
  );
  registerRoute(api, routes.testDiscord, deps, async () =>
    push.discord ? push.discord.test() : { ok: false, error: 'Discord is not available on this master' },
  );
  registerRoute(api, routes.testSlack, deps, async () =>
    push.slack ? push.slack.test() : { ok: false, error: 'Slack is not available on this master' },
  );
  registerRoute(api, routes.testMatrix, deps, async () =>
    push.matrix ? push.matrix.test() : { ok: false, error: 'Matrix is not available on this master' },
  );
  registerRoute(api, routes.testSmtp, deps, async () =>
    push.smtp ? push.smtp.test() : { ok: false, error: 'Email is not available on this master' },
  );
  registerRoute(api, routes.testWebhook, deps, async () =>
    push.webhook ? push.webhook.test() : { ok: false, error: 'The webhook is not available on this master' },
  );
  registerRoute(api, routes.answerByLink, deps, ({ params }) =>
    push.links
      ? push.links.answerByToken(params.token)
      : push.ntfy
        ? push.ntfy.answerByToken(params.token)
        : { ok: false, message: 'Not available.' },
  );
  // CORS preflight for clients that send the answer with extra headers (the auth hook adds Allow-Origin: *).
  api.options('/notifications/answer/:token', async (_request, reply) =>
    reply
      .header('access-control-allow-methods', 'POST')
      .header('access-control-allow-headers', 'content-type')
      .header('access-control-max-age', '86400')
      .code(204)
      .send(),
  );
}
