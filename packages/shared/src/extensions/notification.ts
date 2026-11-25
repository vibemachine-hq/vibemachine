/** Notification channel (SPEC §11, §17.4): web push now; e-mail, Telegram, … later. */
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
  /** Deep link into the UI. */
  url?: string;
  actions?: readonly { id: string; label: string }[];
  project_id?: string;
}

export interface NotificationResult {
  delivered: number;
  failed: number;
  /** Recipients/subscriptions that are gone (to be removed). */
  expired?: readonly string[];
}

export interface NotificationChannel extends Extension<NotificationChannelCapabilities> {
  readonly name: string;
  send(message: NotificationMessage): Promise<NotificationResult>;
}
