/**
 * Notification channel (SPEC §11, §17.4): the `notify` facet of notification integrations (task VM-838: webpush, ntfy,
 * telegram). A channel renders and delivers one message; routing, quiet hours, digests and answer links stay in the
 * master's push service. Transport failures reject with a short message that never holds a credential.
 */
import type { Extension } from './registry.js';

export interface NotificationChannelCapabilities {
  /** Inline action buttons (approve/answer). */
  actions: boolean;
  /** Can deliver while quiet hours are on (urgent items). */
  urgentBypass: boolean;
  /** Max body length the channel shows. */
  maxBodyChars: number;
}

export interface NotificationMessage {
  /** Dedup key (an inbox item id, an event seq): a channel may drop repeats with the same key. */
  key: string;
  title: string;
  body: string;
  urgency: 'low' | 'normal' | 'high';
  /** Deep link into the UI (absolute for channels outside the browser: ntfy, Telegram). */
  url?: string;
  /**
   * Answer buttons. `id` names the answer (Telegram's callback data); `url`, when set, is a one-tap HTTP POST target
   * (a signed one-time answer link: ntfy and web push call it directly).
   */
  actions?: readonly { id: string; label: string; url?: string }[];
  /** Short hint lines a channel may show emphasised ("Tap an option to answer."; task VM-838). */
  notes?: readonly string[];
  /** Provider hints, e.g. ntfy tags (emoji names). */
  hints?: readonly string[];
  project_id?: string;
}

export interface NotificationResult {
  delivered: number;
  failed: number;
  /** Recipients/subscriptions that are gone (to be removed). */
  expired?: readonly string[];
  /** Provider ids of the delivered messages (Telegram message ids: replies to them answer the item). */
  refs?: readonly string[];
}

export interface NotificationChannel extends Extension<NotificationChannelCapabilities> {
  readonly name: string;
  send(message: NotificationMessage): Promise<NotificationResult>;
}
