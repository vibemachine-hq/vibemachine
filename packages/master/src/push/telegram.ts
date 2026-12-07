/**
 * Telegram channel (task 88, SPEC §11): the owner's own bot writes routed notifications into one chat — inbox items
 * with an inline button per option — and long-polls `getUpdates` for the answers: a button press answers the item with
 * that option, a text reply to an item's message answers it with the text. Only updates from the configured chat
 * count. Approvals get their buttons too while `notifications.allow_approvals` allows them for Telegram (decision 66,
 * task 488; checked again when a button is pressed); an approval is answered by a button only, never by a text reply.
 * With approvals off for Telegram their message links to the UI, so a hijacked account cannot grant a gated action.
 *
 * Config `notifications.telegram {bot_token_secret, chat_id}` (links: `notifications.ui_url`); the channel is on while `telegram` is in
 * `notifications.channels` and both the secret and the chat id are set.
 */
import {
  approvalsAllowed,
  DEFAULT_CONFIG,
  resolveConfig,
  type ConfigOverrides,
  type InboxAnswerRequest,
  type InboxItem,
  type IntegrationAdapter,
} from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import { fetchTelegramApi, telegramChannel, type TelegramApi } from '../integrations/notify-telegram.js';
import { answerable as canAnswer, notificationSettings } from './answer-links.js';

// The Bot API client lives with the telegram integration adapter (task VM-838).
export { fetchTelegramApi, type TelegramApi } from '../integrations/notify-telegram.js';

export interface TelegramDeps {
  repos: Pick<Repositories, 'config' | 'telegramMessages' | 'inbox'>;
  vault?: { get(name: string): unknown; reveal(name: string): string };
  api?: TelegramApi;
  /** InboxService.answer as the owner. */
  answer: (item: InboxItem, input: InboxAnswerRequest) => InboxItem;
  /** The `telegram` integration adapter (task VM-838) whose `notify` facet sends; default one over `api`. */
  adapter?: IntegrationAdapter;
}

interface TgMessage {
  message_id: number;
  chat: { id: number | string };
  text?: string;
  reply_to_message?: { message_id: number };
}
interface TgUpdate {
  update_id: number;
  message?: TgMessage;
  callback_query?: { id: string; data?: string; message?: TgMessage };
}

/** `a:<item id>:<option index>` — fits Telegram's 64-byte callback_data whatever the option keys are. */
export const callbackData = (itemId: string, index: number) => `a:${itemId}:${index}`;

export class TelegramChannel {
  private readonly api: TelegramApi;
  private offset = 0;

  constructor(private readonly deps: TelegramDeps) {
    this.api = deps.api ?? fetchTelegramApi;
  }

  private settings() {
    try {
      const global = this.deps.repos.config.get()?.data as ConfigOverrides | undefined;
      return resolveConfig(global ? { global } : {}).config.notifications;
    } catch {
      return DEFAULT_CONFIG.notifications;
    }
  }

  /** Token and chat when the channel is on, else null (also when the secret is missing or unreadable). */
  configured(): { token: string; chatId: string; uiUrl: string | null } | null {
    const n = this.settings();
    const t = n.telegram;
    if (!n.channels.includes('telegram') || !t.bot_token_secret || !t.chat_id || !this.deps.vault) return null;
    if (!this.deps.vault.get(t.bot_token_secret)) return null;
    try {
      return { token: this.deps.vault.reveal(t.bot_token_secret), chatId: t.chat_id, uiUrl: n.ui_url };
    } catch {
      return null;
    }
  }

  private link(uiUrl: string | null, path: string): string | null {
    return uiUrl ? `${uiUrl.replace(/\/+$/, '')}${path}` : null;
  }

  /** Sends a notification; an inbox item gets its option buttons (approvals: task 488). Throws on API errors. */
  async send(n: { title: string; body: string; url: string }, item?: InboxItem): Promise<void> {
    const c = this.configured();
    if (!c) return;
    const link = this.link(c.uiUrl, n.url);
    const answerable = canAnswer(this.deps.repos, item, 'telegram');
    const notes: string[] = [];
    if (item?.type === 'approval' && !answerable) notes.push('Approvals are answered in VibeMachine.');
    else if (item?.type === 'approval') notes.push('Tap an option to answer.');
    else if (answerable) notes.push('Tap an option or reply to this message.');
    // The settings are the source of truth until roles take over; the adapter's facet renders and sends.
    const cfg = {
      id: 'notifications.telegram',
      name: 'telegram',
      provider: 'telegram',
      kinds: ['notify'] as const,
      url: null,
      settings: { chat_id: c.chatId },
      auth: { method: 'token' as const, username: null, secret: c.token, extra: {} },
    };
    // An injected Bot API (tests) wins over the registered adapter.
    const facet = (!this.deps.api && this.deps.adapter?.facets?.notify?.(cfg)) || telegramChannel(cfg, this.api);
    const r = await facet.send({
      key: item?.id ?? n.url,
      title: n.title,
      body: n.body,
      urgency: item?.urgency === 'urgent' ? 'high' : 'normal',
      ...(link ? { url: link } : {}),
      notes,
      actions: answerable ? item.options.map((o, i) => ({ id: callbackData(item.id, i), label: o.label })) : [],
    });
    const messageId = Number(r.refs?.[0]);
    if (item && messageId) this.deps.repos.telegramMessages.add(c.chatId, messageId, item.id);
  }

  /** `POST /notifications/telegram/test`. */
  async test(): Promise<{ ok: boolean; error: string | null }> {
    if (!this.configured()) {
      return {
        ok: false,
        error: 'Telegram is not set up: add the bot token secret and the chat id, and enable the channel',
      };
    }
    try {
      await this.send({
        title: 'VibeMachine test message',
        body: 'Telegram notifications work.',
        url: '/settings?section=notifications',
      });
      return { ok: true, error: null };
    } catch (err) {
      return { ok: false, error: (err as Error).message.slice(0, 300) };
    }
  }

  /** One long poll: handles button presses and replies from the configured chat. Returns the updates handled. */
  async poll(signal?: AbortSignal, timeoutS = 25): Promise<number> {
    const c = this.configured();
    if (!c) return 0;
    const updates = (await this.api.call(
      c.token,
      'getUpdates',
      { offset: this.offset, timeout: timeoutS, allowed_updates: ['message', 'callback_query'] },
      signal,
    )) as TgUpdate[];
    for (const u of updates ?? []) {
      this.offset = Math.max(this.offset, u.update_id + 1);
      try {
        await this.handle(c, u);
      } catch {
        // one bad update must not stop the others
      }
    }
    return updates?.length ?? 0;
  }

  private async handle(c: { token: string; chatId: string }, u: TgUpdate): Promise<void> {
    const q = u.callback_query;
    if (q) {
      const reply = (text: string) => this.api.call(c.token, 'answerCallbackQuery', { callback_query_id: q.id, text });
      if (String(q.message?.chat.id) !== c.chatId) return void (await reply('Not this chat.'));
      const m = /^a:([0-9A-Z]{26}):(\d+)$/.exec(q.data ?? '');
      const item = m ? this.deps.repos.inbox.get(m[1]!) : undefined;
      const option = item?.options[Number(m?.[2])];
      if (!item || !option) return void (await reply('Unknown item.'));
      const result = this.tryAnswer(item, { option: option.key });
      await reply(result ?? `Answered: ${option.label}`);
      if (q.message) {
        await this.api.call(c.token, 'editMessageReplyMarkup', {
          chat_id: c.chatId,
          message_id: q.message.message_id,
          reply_markup: { inline_keyboard: [] },
        });
        if (!result) {
          await this.api.call(c.token, 'sendMessage', {
            chat_id: c.chatId,
            text: `✓ ${option.label}`,
            reply_to_message_id: q.message.message_id,
          });
        }
      }
      return;
    }
    const msg = u.message;
    if (!msg || String(msg.chat.id) !== c.chatId || !msg.reply_to_message || !msg.text?.trim()) return;
    const itemId = this.deps.repos.telegramMessages.itemOf(c.chatId, msg.reply_to_message.message_id);
    const item = itemId ? this.deps.repos.inbox.get(itemId) : undefined;
    if (!item) return;
    const result = this.tryAnswer(item, { text: msg.text.trim().slice(0, 20_000) });
    await this.api.call(c.token, 'sendMessage', {
      chat_id: c.chatId,
      text: result ?? '✓ Answered.',
      reply_to_message_id: msg.message_id,
    });
  }

  /** Answers as the owner; returns why it did not (null = answered). */
  private tryAnswer(item: InboxItem, input: InboxAnswerRequest): string | null {
    if (item.type === 'approval') {
      if (!approvalsAllowed(notificationSettings(this.deps.repos), 'telegram'))
        return 'Approvals are answered in VibeMachine.';
      // A text reply has no option: for an owner review it would count as the default (approve).
      if (input.option === undefined) return 'Answer an approval with its buttons.';
    }
    if (item.status !== 'open') return `Already ${item.status}.`;
    try {
      this.deps.answer(item, input);
      return null;
    } catch (err) {
      return (err as Error).message.slice(0, 180);
    }
  }

  /**
   * The poll loop (app start → close): long polls while the channel is on, checks every 30 s while it is off, backs
   * off 15 s after an error.
   */
  run(signal: AbortSignal, onError: (err: unknown) => void): void {
    const wait = (ms: number) =>
      new Promise<void>((resolve) => {
        const t = setTimeout(resolve, ms);
        t.unref?.();
        signal.addEventListener('abort', () => (clearTimeout(t), resolve()), { once: true });
      });
    void (async () => {
      while (!signal.aborted) {
        if (!this.configured()) {
          await wait(30_000);
          continue;
        }
        try {
          await this.poll(signal);
        } catch (err) {
          if (signal.aborted) break;
          onError(err);
          await wait(15_000);
        }
      }
    })();
  }
}
