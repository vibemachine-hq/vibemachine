import { filtersOf, routes } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import type { PushService } from '../push/service.js';
import { HttpError } from '../errors.js';
import { pageList } from './list.js';

type TestedChannel = 'telegram' | 'ntfy' | 'discord' | 'slack' | 'matrix' | 'smtp' | 'webhook';
import { registerRoute, type RegisterDeps } from './register.js';

/** `/push/key`, `/push/subscribe`, `/push/subscriptions[/:id]`, `/push/test` (owner, task 86). */
export function registerPushRoutes(api: FastifyInstance, deps: RegisterDeps, push: PushService): void {
  // A test message is a real send: its result is the channel's last delivery too (VM-2188).
  const tested = async <R extends { ok: boolean; error?: string | null }>(
    channel: TestedChannel,
    run: Promise<R>,
  ): Promise<R> => {
    const result = await run;
    if (push[channel]?.configured() != null) push.noteDelivery(channel, result);
    return result;
  };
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
    push.telegram
      ? tested('telegram', push.telegram.test())
      : { ok: false, error: 'Telegram is not available on this master' },
  );
  registerRoute(api, routes.testNtfy, deps, async () =>
    push.ntfy ? tested('ntfy', push.ntfy.test()) : { ok: false, error: 'ntfy is not available on this master' },
  );
  registerRoute(api, routes.testDiscord, deps, async () =>
    push.discord
      ? tested('discord', push.discord.test())
      : { ok: false, error: 'Discord is not available on this master' },
  );
  registerRoute(api, routes.testSlack, deps, async () =>
    push.slack ? tested('slack', push.slack.test()) : { ok: false, error: 'Slack is not available on this master' },
  );
  registerRoute(api, routes.testMatrix, deps, async () =>
    push.matrix ? tested('matrix', push.matrix.test()) : { ok: false, error: 'Matrix is not available on this master' },
  );
  registerRoute(api, routes.testSmtp, deps, async () =>
    push.smtp ? tested('smtp', push.smtp.test()) : { ok: false, error: 'Email is not available on this master' },
  );
  registerRoute(api, routes.testWebhook, deps, async () =>
    push.webhook
      ? tested('webhook', push.webhook.test())
      : { ok: false, error: 'The webhook is not available on this master' },
  );
  // One real message through a notify integration the owner added (VM-2194), right after Add or from its card.
  registerRoute(api, routes.testIntegrationNotify, deps, async ({ params }) => {
    const row = push.integrations?.find(params.ref);
    if (!row) throw new HttpError(404, 'not_found', `no added notify integration ${params.ref}`);
    const result = await push.integrations!.test(row.name);
    if (push.integrations!.configured(row.name)) push.noteDelivery(row.name, result);
    return result;
  });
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
