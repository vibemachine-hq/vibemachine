/**
 * Telegram channel (task 88, SPEC §11): the owner's own bot writes routed notifications into one chat — inbox items
 * with an inline button per option — and long-polls `getUpdates` for the answers: a button press answers the item with
 * that option, a text reply to an item's message answers it with the text. Only updates from the configured chat
 * count. Approvals get their buttons too while `notifications.approvals.telegram` allows them (decision 66,
 * task 488; checked again when a button is pressed); an approval is answered by a button only, never by a text reply.
 * With approvals off for Telegram their message links to the UI, so a hijacked account cannot grant a gated action.
 *
 * Two-way chat (task VM-842, the integration's `controller_chat`): a message from the configured chat that
 * answers no item goes to the global controller; the text of its turn comes back when the turn ends. Approvals the
 * global controller creates (its confirmations of destructive calls and gated actions) are never answered from
 * Telegram while the chat is on — no buttons, no answer — and while a turn started from Telegram runs, the global
 * controller cannot answer approvals itself (`chatTurnOpen`, checked by the inbox; held from the moment a message
 * arrives, also while it waits for another turn or a usage limit, VM-2339): what a Telegram message asks
 * for is granted in VibeMachine only, so a stolen Telegram session cannot approve it. Messages and button presses
 * from other chats are ignored and audited (`telegram.ignored`).
 *
 * Config: the `telegram` integration row (VM-1693, `channelSettings`: auth token = the bot token, settings `chat_id`,
 * `controller_chat`; links: `notifications.ui_url`); the channel is on while its integration is enabled and set up (the notification table picks its events, VM-1734)
 * and both the token and the chat id are set.
 */
import {
  approvalsAllowed,
  DEFAULT_CONFIG,
  resolveConfig,
  type ConfigOverrides,
  type InboxAnswerRequest,
  type InboxItem,
  type EventEnvelope,
  type IntegrationAdapter,
  type JsonObject,
} from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import { fetchTelegramApi, telegramChannel, type TelegramApi } from '../integrations/notify-telegram.js';
import { answerable as canAnswer, notificationSettings } from './answer-links.js';
import { channelSettings } from './channel-rows.js';
import { ChannelSecrets, type ChannelVault, type SecretReader } from './channel-secrets.js';

// The Bot API client lives with the telegram integration adapter (task VM-838).
export { fetchTelegramApi, type TelegramApi } from '../integrations/notify-telegram.js';

export interface TelegramDeps {
  repos: Pick<Repositories, 'config' | 'telegramMessages' | 'inbox' | 'integrations'> &
    Partial<Pick<Repositories, 'controllerPending'>>;
  vault?: ChannelVault;
  api?: TelegramApi;
  /** InboxService.answer as the owner. */
  answer: (item: InboxItem, input: InboxAnswerRequest) => InboxItem;
  /** The `telegram` integration adapter (task VM-838) whose `notify` facet sends; default one over `api`. */
  adapter?: IntegrationAdapter;
  /** The global controller (task VM-842): `say` delivers a chat message; `actor` = its audit actor. */
  controller?: { say(text: string): Promise<{ id: string }>; actor(): string | null };
  /** The event bus: `run.input*` say when a message goes in, the controller's `run.event`s carry its reply. */
  events?: { subscribe(listener: (event: EventEnvelope) => void): () => void };
  /** Audit log entry (an activity event) for ignored updates. */
  audit?: (summary: string, data: JsonObject) => void;
  now?: () => number;
}

/** The audit actor of the global controller (its token scope `controller:global`). */
export const GLOBAL_CONTROLLER_ACTOR = 'controller:global';

/** Longest a chat turn is waited for (its approvals stay blocked meanwhile); then the reply is dropped. */
export const CHAT_TURN_MS = 30 * 60_000;
/** Telegram's message limit (4096) with room for the "…". */
const TG_TEXT_MAX = 4000;
/** The answer while a message waits for the controller's usage limit. */
const HELD_NOTE =
  'The Controller cannot answer now (usage limit or not running). Your message waits; the answer comes later.';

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
  private readonly secrets: ChannelSecrets;
  private offset = 0;
  /**
   * Turns a Telegram message started, by run id: the text so far and when the wait ends. `muted`: the reply was stopped,
   * what follows answers another message.
   */
  private readonly turns = new Map<string, { texts: string[]; until: number; muted?: boolean }>();
  /** Messages the controller got but did not start on yet (VM-2339), by input id; `until` null = until they go in. */
  private readonly waiting = new Map<string, { until: number | null }>();
  /** Messages being handed over right now, and how many `run.input` events of Telegram messages came. */
  private saying = 0;
  private inputs = 0;
  private unsubscribe: (() => void) | null = null;

  constructor(private readonly deps: TelegramDeps) {
    this.secrets = new ChannelSecrets(deps.vault);
    this.api = deps.api ?? fetchTelegramApi;
    this.unsubscribe = deps.events?.subscribe((e) => this.onEvent(e)) ?? null;
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /** Stops listening for the controller's replies. */
  close(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  /** Whether the two-way chat is on (channel configured or not). */
  chatOn(): boolean {
    return channelSettings(this.deps.repos, 'telegram').controller_chat && !!this.deps.controller;
  }

  /**
   * A chat turn started from Telegram is still running, or a Telegram message waits for its turn: the global controller
   * answers no approval meanwhile.
   */
  chatTurnOpen(): boolean {
    const now = this.now();
    for (const [id, t] of this.turns) if (t.until <= now) this.turns.delete(id);
    for (const [id, w] of this.waiting) if (w.until !== null && w.until <= now) this.waiting.delete(id);
    return this.saying > 0 || this.turns.size > 0 || this.waiting.size > 0 || this.held() > 0;
  }

  /** An approval the global controller asked for while the chat is on: answered in VibeMachine only. */
  private controllerApproval(item: InboxItem | undefined): boolean {
    if (item?.type !== 'approval' || !this.chatOn()) return false;
    const actor = this.deps.controller?.actor();
    return !!actor && item.created_by === actor;
  }

  private onEvent(e: EventEnvelope): void {
    if (e.type === 'activity') return this.onActivity(e.data as { type?: string; run_id?: string; data?: JsonObject });
    if (e.type !== 'run.event' || this.turns.size === 0) return;
    const data = e.data as { run_id?: string; entries?: { events?: { kind: string; text?: unknown }[] }[] } | null;
    const turn = data?.run_id ? this.turns.get(data.run_id) : undefined;
    if (!turn) return;
    for (const ev of (data!.entries ?? []).flatMap((x) => x.events ?? [])) {
      if (ev.kind === 'text' && typeof ev.text === 'string' && ev.text.trim()) turn.texts.push(ev.text.trim());
      else if (ev.kind === 'result') {
        this.turns.delete(data!.run_id!);
        if (turn.muted) return;
        // The turn failed on the usage limit: the message goes in again after the reset, its answer comes then.
        const text = turn.texts.join('\n\n') || (this.held() ? HELD_NOTE : '');
        void this.reply(text).catch(() => undefined);
        return;
      }
    }
  }

  /**
   * Where a Telegram message is (VM-2339): the turn it started begins when it goes into the session, not when it was
   * sent. One that is queued behind another turn waits until it is delivered or dropped.
   */
  private onActivity(row: { type?: string; run_id?: string; data?: JsonObject }): void {
    const run = row.run_id;
    if (!run || !row.type?.startsWith('run.')) return;
    const id = String(row.data?.['input_id'] ?? '');
    switch (row.type) {
      case 'run.input':
        if (row.data?.['via'] !== 'telegram') return;
        this.inputs++;
        if (row.data['queued'] === true) this.waiting.set(id, { until: null });
        else this.open(run);
        return;
      case 'run.input.delivered':
        if (this.waiting.delete(id)) this.open(run);
        return;
      case 'run.input.requeued':
        // Its wake-up failed (VM-2477): no turn runs, its turn begins when it is delivered.
        if (row.data?.['via'] !== 'telegram') return;
        this.turns.delete(run);
        this.waiting.set(id, { until: null });
        return;
      case 'run.input.dropped':
        this.waiting.delete(id);
        return;
      case 'run.turn_stopped': {
        const turn = this.turns.get(run);
        if (turn) turn.muted = true;
        return;
      }
      case 'run.resume_lost':
        // Its messages went to a fresh session, whose own `run.input` opened the turn there.
        this.turns.delete(run);
        this.waiting.delete(`run:${run}`);
    }
  }

  /** A turn with a Telegram message in it begins (messages that go in together share it). */
  private open(runId: string): void {
    const turn = this.turns.get(runId);
    const until = this.now() + CHAT_TURN_MS;
    if (turn && !turn.muted) turn.until = until;
    else this.turns.set(runId, { texts: [], until });
  }

  /** Telegram messages held for the controller's usage limit (stored, so they survive a master restart). */
  private held(): number {
    return this.deps.repos.controllerPending?.list().filter((m) => m.via === 'telegram').length ?? 0;
  }

  /** Sends the controller's reply to the chat, cut to Telegram's limit. */
  private async reply(text: string): Promise<void> {
    const loaded = this.secrets.load(this.build);
    const c = loaded instanceof Promise ? await loaded : loaded;
    if (!c) return;
    const body = text.trim() || '(The Controller finished without a reply.)';
    await this.api.call(c.token, 'sendMessage', {
      chat_id: c.chatId,
      text: body.length > TG_TEXT_MAX ? `${body.slice(0, TG_TEXT_MAX)}…` : body,
    });
  }

  /** An update from a chat other than the configured one: ignored, with an audit entry. */
  private ignored(kind: 'message' | 'button', chatId: unknown): void {
    this.deps.audit?.(`Telegram ${kind} from another chat ignored`, { kind, chat_id: String(chatId ?? '') });
  }

  private settings() {
    try {
      const global = this.deps.repos.config.get()?.data as ConfigOverrides | undefined;
      return resolveConfig(global ? { global } : {}).config.notifications;
    } catch {
      return DEFAULT_CONFIG.notifications;
    }
  }

  /** Token and chat when the channel is set up, else null (also when the secret is missing or unreadable). */
  configured(): { token: string; chatId: string; uiUrl: string | null } | null {
    return this.build(this.secrets.value);
  }

  /** Whether the channel is set up; an external secret ref (VM-852) counts without being read (VM-2879). */
  setUp(): boolean {
    return this.build(this.secrets.present) !== null;
  }

  /** Reads the channel's external secret refs, so {@link configured} has them; rejects when one cannot be read. */
  async prepare(): Promise<void> {
    await this.secrets.load(this.build);
  }

  private readonly build = (read: SecretReader): { token: string; chatId: string; uiUrl: string | null } | null => {
    const n = this.settings();
    const t = channelSettings(this.deps.repos, 'telegram');
    if (!t.chat_id) return null;
    const token = read(t.bot_token_secret);
    return token === null ? null : { token, chatId: t.chat_id, uiUrl: n.ui_url };
  };

  private link(uiUrl: string | null, path: string): string | null {
    return uiUrl ? `${uiUrl.replace(/\/+$/, '')}${path}` : null;
  }

  /** Sends a notification; an inbox item gets its option buttons (approvals: task 488). Throws on API errors. */
  async send(n: { title: string; body: string; url: string }, item?: InboxItem): Promise<void> {
    const loaded = this.secrets.load(this.build);
    const c = loaded instanceof Promise ? await loaded : loaded;
    if (!c) return;
    const link = this.link(c.uiUrl, n.url);
    const answerable = canAnswer(this.deps.repos, item, 'telegram') && !this.controllerApproval(item);
    const notes: string[] = [];
    if (item?.type === 'approval' && !answerable) notes.push('Approvals are answered in VibeMachine.');
    else if (item?.type === 'approval') notes.push('Tap an option to answer.');
    else if (answerable) notes.push('Tap an option or reply to this message.');
    // The channel's row (VM-1693) as an integration config; the adapter's facet renders and sends.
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
    if (!this.setUp()) {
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
    const loaded = this.secrets.load(this.build);
    const c = loaded instanceof Promise ? await loaded : loaded;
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
      if (String(q.message?.chat.id) !== c.chatId) {
        this.ignored('button', q.message?.chat.id);
        return void (await reply('Not this chat.'));
      }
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
    if (!msg) return;
    if (String(msg.chat.id) !== c.chatId) return this.ignored('message', msg.chat.id);
    if (!msg.text?.trim()) return;
    const itemId = msg.reply_to_message
      ? this.deps.repos.telegramMessages.itemOf(c.chatId, msg.reply_to_message.message_id)
      : undefined;
    const item = itemId ? this.deps.repos.inbox.get(itemId) : undefined;
    if (!item) return this.chat(c, msg);
    const result = this.tryAnswer(item, { text: msg.text.trim().slice(0, 20_000) });
    await this.api.call(c.token, 'sendMessage', {
      chat_id: c.chatId,
      text: result ?? '✓ Answered.',
      reply_to_message_id: msg.message_id,
    });
  }

  /** A chat message to the global controller (task VM-842); its reply comes back when the turn ends. */
  private async chat(c: { token: string; chatId: string }, msg: TgMessage): Promise<void> {
    if (!this.chatOn()) return;
    const [before, held] = [this.inputs, this.held()];
    this.saying++;
    try {
      const run = await this.deps.controller!.say(msg.text!.trim().slice(0, 20_000));
      if (this.held()) return await this.reply(HELD_NOTE);
      // Accepted, but its `run.input` is still to come: a fresh session starts for it.
      if (this.inputs === before) this.waiting.set(`run:${run.id}`, { until: this.now() + CHAT_TURN_MS });
      await this.api.call(c.token, 'sendChatAction', { chat_id: c.chatId, action: 'typing' });
    } catch (err) {
      if (this.held() > held) return await this.reply(HELD_NOTE);
      await this.api.call(c.token, 'sendMessage', {
        chat_id: c.chatId,
        text: `Not delivered: ${(err as Error).message.slice(0, 180)}`,
        reply_to_message_id: msg.message_id,
      });
    } finally {
      this.saying--;
    }
  }

  /** Answers as the owner; returns why it did not (null = answered). */
  private tryAnswer(item: InboxItem, input: InboxAnswerRequest): string | null {
    if (this.controllerApproval(item)) return 'Approve this in VibeMachine: the Controller asked for it.';
    if (item.type === 'approval') {
      if (!approvalsAllowed(notificationSettings(this.deps.repos), 'telegram'))
        return 'Approvals are answered in VibeMachine.';
      // A text reply has no option: an owner review would read it as a rejection, a gated approval has no use for it.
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
        if (!this.setUp()) {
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
