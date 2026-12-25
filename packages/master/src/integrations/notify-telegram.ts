/**
 * Telegram on the integration core (SPEC §17.44.2, task VM-838): the `telegram` notification adapter — the owner's own
 * bot (auth `token` = the bot token) writing into one chat (setting `chat_id`). Its `notify` facet sends one HTML
 * message (bold title, body, emphasised notes, an "Open in VibeMachine" link) with one inline button per answer action
 * (`callback_data` = the action id); the push service's Telegram channel (task 88) sends through it and keeps the
 * long poll that turns button presses and replies into answers (`two_way`).
 *
 * Test: `getMe` (the bot; 401 = a revoked token) and `getChat` for the chat id (the bot must be in it). The Bot API
 * puts the token in the URL path, so no error ever carries the URL.
 */
import type {
  IntegrationAdapter,
  IntegrationCapability,
  IntegrationConfig,
  IntegrationHealthOutcome,
  IntegrationKind,
  IntegrationTestOutcome,
  NotificationChannel,
  NotificationMessage,
  NotificationResult,
} from '@vibem/shared';
import { z } from 'zod';
import { fetchFailure, type FetchLike } from '../git/fetch.js';

const MAX_TEXT = 4000;

/** One Bot API call (fetch in production, a fake in tests). Resolves with `result`, throws with the description. */
export interface TelegramApi {
  call(token: string, method: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>;
}

/** A Bot API error: the description and the HTTP status (401 = the token is revoked), never the URL. */
export class TelegramApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = 'TelegramApiError';
  }
}

export function fetchTelegramApiOver(fetchFn: FetchLike = (url, init) => fetch(url, init)): TelegramApi {
  return {
    async call(token, method, body, signal) {
      let res: Response;
      try {
        res = await fetchFn(`https://api.telegram.org/bot${token}/${method}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
          signal: signal ?? AbortSignal.timeout(40_000),
        });
      } catch (err) {
        // Never the URL (it holds the token).
        throw new TelegramApiError(`Telegram is unreachable (${fetchFailure(err, 40_000)})`, 0);
      }
      const json = (await res.json().catch(() => ({}))) as { ok?: boolean; result?: unknown; description?: string };
      if (!json.ok) {
        const text = (json.description ?? `HTTP ${res.status}`).replaceAll(token, '[token]').slice(0, 200);
        throw new TelegramApiError(`Telegram ${method}: ${text}`, res.status);
      }
      return json.result;
    },
  };
}

export const fetchTelegramApi: TelegramApi = fetchTelegramApiOver();

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const str = (v: unknown): string | null =>
  typeof v === 'number' ? String(v) : typeof v === 'string' && v.trim() ? v.trim() : null;

/** The `notify` facet: one `sendMessage` per message; `refs` = the message id (replies to it answer the item). */
export function telegramChannel(cfg: IntegrationConfig, api: TelegramApi): NotificationChannel {
  const chatId = str(cfg.settings.chat_id);
  return {
    name: 'telegram',
    capabilities: { actions: true, urgentBypass: true, maxBodyChars: MAX_TEXT },
    async send(m: NotificationMessage): Promise<NotificationResult> {
      const token = cfg.auth.secret;
      if (!token || !chatId)
        throw new Error('Telegram is not set up: the integration needs the bot token and a chat id');
      const lines = [`<b>${esc(m.title)}</b>`];
      if (m.body.trim()) lines.push(esc(m.body.trim()));
      for (const n of m.notes ?? []) lines.push(`<i>${esc(n)}</i>`);
      if (m.url && /^https?:\/\//.test(m.url)) lines.push(`<a href="${esc(m.url)}">Open in VibeMachine</a>`);
      const buttons = (m.actions ?? []).map((a) => [{ text: a.label.slice(0, 60), callback_data: a.id.slice(0, 64) }]);
      const sent = (await api.call(token, 'sendMessage', {
        chat_id: chatId,
        text: lines.join('\n').slice(0, MAX_TEXT),
        parse_mode: 'HTML',
        disable_web_page_preview: true,
        ...(buttons.length ? { reply_markup: { inline_keyboard: buttons } } : {}),
      })) as { message_id?: unknown } | null;
      const id = typeof sent?.message_id === 'number' ? String(sent.message_id) : null;
      return { delivered: 1, failed: 0, ...(id ? { refs: [id] } : {}) };
    },
  };
}

const CHAT_HINT = 'Use the chat id, at most 64 characters, such as 123456789';

export interface TelegramAdapterOptions {
  api?: TelegramApi;
  fetch?: FetchLike;
}

export class TelegramIntegrationAdapter implements IntegrationAdapter {
  readonly name = 'telegram';
  readonly kinds: readonly IntegrationKind[] = ['notify'];
  readonly authMethods = ['token'] as const;
  readonly capabilities = { dryRun: true };
  readonly needsUrl = false;
  readonly settingsSchema = z
    .object({
      chat_id: z.union([z.string().max(64, CHAT_HINT), z.number().int(CHAT_HINT)], { error: CHAT_HINT }).optional(),
      /** Two-way chat with the Controller (VM-842; the row's setting since VM-1692). */
      controller_chat: z.boolean().optional(),
    })
    .passthrough();
  readonly facets = {
    notify: (cfg: IntegrationConfig): NotificationChannel => telegramChannel(cfg, this.api),
  };
  private readonly api: TelegramApi;

  constructor(opts: TelegramAdapterOptions = {}) {
    this.api = opts.api ?? fetchTelegramApiOver(opts.fetch);
  }

  private async probe(
    cfg: IntegrationConfig,
  ): Promise<
    | { ok: true; identity: string; caps: IntegrationCapability[] }
    | { ok: false; reachable: boolean; revoked: boolean; error: string }
  > {
    const token = cfg.auth.secret;
    if (!token) return { ok: false, reachable: true, revoked: false, error: 'no bot token set' };
    let me: { username?: unknown } | null;
    try {
      me = (await this.api.call(token, 'getMe', {}, AbortSignal.timeout(10_000))) as { username?: unknown } | null;
    } catch (err) {
      const e = err as TelegramApiError;
      if (e.status === 401 || e.status === 404) {
        return {
          ok: false,
          reachable: true,
          revoked: true,
          error: 'Telegram rejected the bot token (401): revoked or wrong',
        };
      }
      return { ok: false, reachable: e.status > 0, revoked: false, error: e.message.slice(0, 300) };
    }
    const identity = typeof me?.username === 'string' ? `@${me.username}` : 'bot';
    const chatId = str(cfg.settings.chat_id);
    let chat: { ok: boolean; detail: string | null } = { ok: false, detail: 'no chat id is set' };
    if (chatId) {
      try {
        await this.api.call(token, 'getChat', { chat_id: chatId }, AbortSignal.timeout(10_000));
        chat = { ok: true, detail: null };
      } catch (err) {
        chat = { ok: false, detail: `the bot cannot reach chat ${chatId} (${(err as Error).message.slice(0, 120)})` };
      }
    }
    const cap = (name: string, ok: boolean, detail: string | null): IntegrationCapability => ({
      name,
      ok,
      missing_scopes: [],
      detail,
    });
    return {
      ok: true,
      identity,
      caps: [
        // What it lacks is the bot's membership in the chat (named like a scope, so the UI can say it).
        chat.ok || !chatId
          ? cap('send', chat.ok, chat.detail)
          : { name: 'send', ok: false, missing_scopes: [`member:${chatId}`], detail: chat.detail },
        cap('actions', chat.ok, chat.ok ? null : chat.detail),
        cap('two_way', chat.ok, chat.ok ? 'button presses and replies answer inbox items' : chat.detail),
        cap('attachments', false, 'not sent by VibeMachine'),
      ],
    };
  }

  async test(cfg: IntegrationConfig): Promise<IntegrationTestOutcome> {
    const r = await this.probe(cfg);
    if (!r.ok) return { ok: false, reachable: r.reachable, capabilities: [], error: r.error };
    return { ok: true, reachable: true, version: null, identity: r.identity, capabilities: r.caps, error: null };
  }

  async detect(cfg: IntegrationConfig): Promise<readonly IntegrationCapability[]> {
    const r = await this.probe(cfg);
    if (!r.ok) {
      if (!r.reachable) throw new Error(r.error);
      return [];
    }
    return r.caps;
  }

  async health(cfg: IntegrationConfig): Promise<IntegrationHealthOutcome> {
    const r = await this.probe(cfg);
    if (r.ok) return { ok: true };
    return { ok: false, error: r.error, ...(r.revoked ? { revoked: true } : {}) };
  }
}
