/**
 * Signed one-time answer links (task 289, extended by task 488): a notification button POSTs to the public
 * `/api/v1/notifications/answer/<token>`; the token names the item, the option and the channel that showed it, expires
 * after 7 days and is HMAC-signed with a key the master keeps in the vault (`VIBEM_ANSWER_KEY`). It works once — the
 * item is answered afterwards, so a replay is refused. Approvals are answered this way only while
 * the channel's flag `notifications.approvals.<channel>` (VM-1734) allows it for the token's channel, checked when the button is
 * pressed — turning it off disables buttons already sent (decision 66).
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  approvalsAllowed,
  DEFAULT_CONFIG,
  resolveConfig,
  type ConfigOverrides,
  type InboxAnswerRequest,
  type InboxItem,
} from '@vibem/shared';
import type { Repositories } from '../db/index.js';

export const ANSWER_KEY_SECRET = 'VIBEM_ANSWER_KEY';
export const ANSWER_TTL_MS = 7 * 24 * 3600_000;

/** Channels that answer through signed links (Telegram answers through its own bot updates). */
export type LinkChannel = 'ntfy' | 'webpush';
const CHANNEL_CODE: Record<LinkChannel, string> = { ntfy: 'n', webpush: 'w' };
const CODE_CHANNEL: Record<string, LinkChannel> = { n: 'ntfy', w: 'webpush' };

export interface AnswerLinksDeps {
  repos: Pick<Repositories, 'config' | 'inbox'>;
  vault?: {
    get(name: string): unknown;
    reveal(name: string): string;
    put(input: { name: string; value: string }): unknown;
  };
  /** Answers as the owner; `channel` names where the button was pressed (activity). */
  answer: (item: InboxItem, input: InboxAnswerRequest, channel: LinkChannel) => InboxItem;
  now?: () => number;
}

/** The effective `notifications` config (defaults when the stored config is unreadable). */
export function notificationSettings(repos: Pick<Repositories, 'config'>) {
  try {
    const global = repos.config.get()?.data as ConfigOverrides | undefined;
    return resolveConfig(global ? { global } : {}).config.notifications;
  } catch {
    return DEFAULT_CONFIG.notifications;
  }
}

/** Whether an open inbox item gets answer buttons in `channel` now (approvals: task 488). */
export function answerable(
  repos: Pick<Repositories, 'config'>,
  item: InboxItem | undefined,
  channel: LinkChannel | 'telegram' | 'slack',
): item is InboxItem {
  if (!item || item.status !== 'open' || item.options.length === 0) return false;
  return item.type !== 'approval' || approvalsAllowed(notificationSettings(repos), channel);
}

export class AnswerLinks {
  private readonly now: () => number;
  private key: Buffer | null = null;

  constructor(private readonly deps: AnswerLinksDeps) {
    this.now = deps.now ?? Date.now;
  }

  private hmacKey(): Buffer {
    const vault = this.deps.vault;
    if (!vault) throw new Error('answer buttons need the secrets vault');
    // Deleting the secret rotates the key (VM-1248): the cache holds only while it exists.
    if (this.key && vault.get(ANSWER_KEY_SECRET)) return this.key;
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

  /** `<item>.<option index>.<channel>.<expiry, base36 ms>.<signature>` — URL-safe. */
  token(itemId: string, index: number, channel: LinkChannel): string {
    const payload = `${itemId}.${index}.${CHANNEL_CODE[channel]}.${(this.now() + ANSWER_TTL_MS).toString(36)}`;
    return `${payload}.${this.sign(payload)}`;
  }

  /** `POST /notifications/answer/:token` (public): answers the item once, as the owner. */
  answerByToken(token: string): { ok: boolean; message: string } {
    // Tokens before task 488 carry no channel segment: they were ntfy's.
    const m = /^([0-9A-Z]{26})\.(\d{1,2})\.(?:([nw])\.)?([0-9a-z]{1,12})\.([A-Za-z0-9_-]{32})$/.exec(token);
    if (!m) return { ok: false, message: 'Invalid link.' };
    const [, itemId, idx, code, exp, sig] = m as unknown as [
      string,
      string,
      string,
      string | undefined,
      string,
      string,
    ];
    const payload = code ? `${itemId}.${idx}.${code}.${exp}` : `${itemId}.${idx}.${exp}`;
    const expected = Buffer.from(this.sign(payload));
    if (expected.length !== sig.length || !timingSafeEqual(expected, Buffer.from(sig))) {
      return { ok: false, message: 'Invalid link.' };
    }
    if (parseInt(exp, 36) < this.now())
      return { ok: false, message: 'This button has expired — answer in VibeMachine.' };
    const channel = CODE_CHANNEL[code ?? 'n']!;
    const item = this.deps.repos.inbox.get(itemId);
    const option = item?.options[Number(idx)];
    if (!item || !option) return { ok: false, message: 'The item is gone.' };
    if (item.type === 'approval' && !approvalsAllowed(notificationSettings(this.deps.repos), channel)) {
      return { ok: false, message: 'Approvals are answered in VibeMachine.' };
    }
    if (item.status !== 'open') return { ok: false, message: `Already ${item.status}.` };
    try {
      this.deps.answer(item, { option: option.key }, channel);
      return { ok: true, message: `Answered: ${option.label}` };
    } catch (err) {
      return { ok: false, message: (err as Error).message.slice(0, 180) };
    }
  }
}
