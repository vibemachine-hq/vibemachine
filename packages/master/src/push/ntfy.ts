/**
 * ntfy channel (task 289, decision 48): routed notifications are published to an ntfy topic — public ntfy.sh or a
 * self-hosted server (compose profile `ntfy`) — with title, priority, tags, a click URL into the UI and, for inbox
 * items, up to three answer buttons. A button is an ntfy `http` action that POSTs to the master's **signed answer
 * URL** `/api/v1/notifications/answer/<token>`: the token names the item and option, expires after 7 days and is
 * signed with an HMAC key the master keeps in the vault (`VIBEM_ANSWER_KEY`). It works once — the item is answered
 * afterwards, so a replay is refused (`AnswerLinks`). Approvals get buttons while `notifications.allow_approvals`
 * allows them for ntfy (decision 66, task 488).
 */
import type { InboxAnswerRequest, InboxItem } from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import { AnswerLinks, answerable, notificationSettings } from './answer-links.js';
import type { PushUrgency } from './webpush.js';

export { ANSWER_KEY_SECRET, ANSWER_TTL_MS } from './answer-links.js';
/** ntfy shows at most three action buttons. */
const MAX_ACTIONS = 3;

/** One HTTP publish (fetch in production, a fake in tests). */
export interface NtfyTransport {
  publish(
    server: string,
    body: Record<string, unknown>,
    token: string | null,
  ): Promise<{ status: number; body: string }>;
}

export const fetchNtfy: NtfyTransport = {
  async publish(server, body, token) {
    const res = await fetch(server.replace(/\/+$/, ''), {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    return { status: res.status, body: res.ok ? '' : (await res.text()).slice(0, 300) };
  },
};

export interface NtfyDeps {
  repos: Pick<Repositories, 'config' | 'inbox'>;
  vault?: {
    get(name: string): unknown;
    reveal(name: string): string;
    put(input: { name: string; value: string }): unknown;
  };
  transport?: NtfyTransport;
  answer: (item: InboxItem, input: InboxAnswerRequest) => InboxItem;
  /** Shared signed links (the app passes one for ntfy and web push); default: its own over `answer`. */
  links?: AnswerLinks;
  now?: () => number;
}

const PRIORITY: Record<PushUrgency, number> = { high: 5, normal: 3, low: 2, 'very-low': 1 };

export class NtfyChannel {
  private readonly transport: NtfyTransport;
  readonly links: AnswerLinks;

  constructor(private readonly deps: NtfyDeps) {
    this.transport = deps.transport ?? fetchNtfy;
    this.links =
      deps.links ??
      new AnswerLinks({
        repos: deps.repos,
        ...(deps.vault ? { vault: deps.vault } : {}),
        ...(deps.now ? { now: deps.now } : {}),
        answer: (item, input) => deps.answer(item, input),
      });
  }

  /** Server, topic and token when the channel is on (`ntfy` in channels and a topic set), else null. */
  configured(): { server: string; topic: string; token: string | null; uiUrl: string | null } | null {
    const n = notificationSettings(this.deps.repos);
    if (!n.channels.includes('ntfy') || !n.ntfy.topic) return null;
    let token: string | null = null;
    if (n.ntfy.token_secret) {
      if (!this.deps.vault?.get(n.ntfy.token_secret)) return null;
      try {
        token = this.deps.vault.reveal(n.ntfy.token_secret);
      } catch {
        return null;
      }
    }
    return { server: n.ntfy.server, topic: n.ntfy.topic, token, uiUrl: n.ui_url?.replace(/\/+$/, '') ?? null };
  }

  /** A signed answer token for an ntfy button. */
  answerToken(itemId: string, index: number): string {
    return this.links.token(itemId, index, 'ntfy');
  }

  /** `POST /notifications/answer/:token` (public): answers the item once, as the owner. */
  answerByToken(token: string): { ok: boolean; message: string } {
    return this.links.answerByToken(token);
  }

  /** Publishes a notification; inbox items get answer buttons. Throws on publish errors. */
  async send(
    n: { title: string; body: string; url: string; urgency: PushUrgency; tag?: string },
    item?: InboxItem,
  ): Promise<void> {
    const c = this.configured();
    if (!c) return;
    const actions =
      c.uiUrl !== null && answerable(this.deps.repos, item, 'ntfy')
        ? item.options.slice(0, MAX_ACTIONS).map((o, i) => ({
            action: 'http',
            label: o.label.slice(0, 40),
            url: `${c.uiUrl}/api/v1/notifications/answer/${this.answerToken(item.id, i)}`,
            method: 'POST',
            clear: true,
          }))
        : [];
    const res = await this.transport.publish(
      c.server,
      {
        topic: c.topic,
        title: n.title.slice(0, 250),
        message: (n.body.trim() || n.title).slice(0, 3500),
        priority: PRIORITY[n.urgency],
        tags: [item ? (item.urgency === 'urgent' ? 'rotating_light' : 'inbox_tray') : 'robot'],
        ...(c.uiUrl ? { click: `${c.uiUrl}${n.url}` } : {}),
        ...(actions.length ? { actions } : {}),
      },
      c.token,
    );
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`ntfy answered ${res.status}${res.body ? `: ${res.body}` : ''}`);
    }
  }

  async test(): Promise<{ ok: boolean; error: string | null }> {
    if (!this.configured()) {
      return {
        ok: false,
        error: 'ntfy is not set up: pick a topic (and a token secret for a protected server) and enable the channel',
      };
    }
    try {
      await this.send({
        title: 'VibeMachine test notification',
        body: 'ntfy works.',
        url: '/settings?section=notifications',
        urgency: 'normal',
      });
      return { ok: true, error: null };
    } catch (err) {
      return { ok: false, error: (err as Error).message.slice(0, 300) };
    }
  }
}
