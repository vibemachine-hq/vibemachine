/**
 * ntfy channel (task 289, decision 48): routed notifications are published to an ntfy topic — public ntfy.sh or a
 * self-hosted server (compose profile `ntfy`) — with title, priority, tags, a click URL into the UI and, for inbox
 * items, up to three answer buttons. A button is an ntfy `http` action that POSTs to the master's **signed answer
 * URL** `/api/v1/notifications/answer/<token>`: the token names the item and option, expires after 7 days and is
 * signed with an HMAC key the master keeps in the vault (`VIBEM_ANSWER_KEY`). It works once — the item is answered
 * afterwards, so a replay is refused. Approvals get no buttons (answered in the UI only, like Telegram).
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  DEFAULT_CONFIG,
  resolveConfig,
  type ConfigOverrides,
  type InboxAnswerRequest,
  type InboxItem,
} from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import type { PushUrgency } from './webpush.js';

export const ANSWER_KEY_SECRET = 'VIBEM_ANSWER_KEY';
export const ANSWER_TTL_MS = 7 * 24 * 3600_000;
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
  now?: () => number;
}

const PRIORITY: Record<PushUrgency, number> = { high: 5, normal: 3, low: 2, 'very-low': 1 };

export class NtfyChannel {
  private readonly transport: NtfyTransport;
  private readonly now: () => number;
  private key: Buffer | null = null;

  constructor(private readonly deps: NtfyDeps) {
    this.transport = deps.transport ?? fetchNtfy;
    this.now = deps.now ?? Date.now;
  }

  private settings() {
    try {
      const global = this.deps.repos.config.get()?.data as ConfigOverrides | undefined;
      return resolveConfig(global ? { global } : {}).config.notifications;
    } catch {
      return DEFAULT_CONFIG.notifications;
    }
  }

  /** Server, topic and token when the channel is on (`ntfy` in channels and a topic set), else null. */
  configured(): { server: string; topic: string; token: string | null; uiUrl: string | null } | null {
    const n = this.settings();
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

  private hmacKey(): Buffer {
    if (this.key) return this.key;
    const vault = this.deps.vault;
    if (!vault) throw new Error('answer buttons need the secrets vault');
    if (vault.get(ANSWER_KEY_SECRET)) {
      try {
        const k = Buffer.from(vault.reveal(ANSWER_KEY_SECRET), 'base64url');
        if (k.length >= 32) return (this.key = k);
      } catch {
        // replaced below (older buttons stop working)
      }
    }
    const fresh = randomBytes(32);
    vault.put({ name: ANSWER_KEY_SECRET, value: fresh.toString('base64url') });
    return (this.key = fresh);
  }

  private sign(payload: string): string {
    return createHmac('sha256', this.hmacKey()).update(payload).digest('base64url').slice(0, 32);
  }

  /** `<item>.<option index>.<expiry, base36 ms>.<signature>` — URL-safe. */
  answerToken(itemId: string, index: number): string {
    const payload = `${itemId}.${index}.${(this.now() + ANSWER_TTL_MS).toString(36)}`;
    return `${payload}.${this.sign(payload)}`;
  }

  /** `POST /notifications/answer/:token` (public): answers the item once, as the owner. */
  answerByToken(token: string): { ok: boolean; message: string } {
    const m = /^([0-9A-Z]{26})\.(\d{1,2})\.([0-9a-z]{1,12})\.([A-Za-z0-9_-]{32})$/.exec(token);
    if (!m) return { ok: false, message: 'Invalid link.' };
    const [, itemId, idx, exp, sig] = m as unknown as [string, string, string, string, string];
    const expected = Buffer.from(this.sign(`${itemId}.${idx}.${exp}`));
    if (expected.length !== sig.length || !timingSafeEqual(expected, Buffer.from(sig))) {
      return { ok: false, message: 'Invalid link.' };
    }
    if (parseInt(exp, 36) < this.now())
      return { ok: false, message: 'This button has expired — answer in VibeMachine.' };
    const item = this.deps.repos.inbox.get(itemId);
    const option = item?.options[Number(idx)];
    if (!item || !option) return { ok: false, message: 'The item is gone.' };
    if (item.type === 'approval') return { ok: false, message: 'Approvals are answered in VibeMachine.' };
    if (item.status !== 'open') return { ok: false, message: `Already ${item.status}.` };
    try {
      this.deps.answer(item, { option: option.key });
      return { ok: true, message: `Answered: ${option.label}` };
    } catch (err) {
      return { ok: false, message: (err as Error).message.slice(0, 180) };
    }
  }

  /** Publishes a notification; inbox items get answer buttons. Throws on publish errors. */
  async send(
    n: { title: string; body: string; url: string; urgency: PushUrgency; tag?: string },
    item?: InboxItem,
  ): Promise<void> {
    const c = this.configured();
    if (!c) return;
    const answerable = item && item.status === 'open' && item.type !== 'approval' && c.uiUrl !== null;
    const actions = answerable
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
