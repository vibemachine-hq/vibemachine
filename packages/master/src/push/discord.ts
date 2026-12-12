/**
 * Discord channel (task VM-839): routed notifications are posted to a Discord channel through a channel webhook or a
 * bot (its `discord` integration row, VM-1693: the vault secret holding the webhook URL or the bot token, and the channel id for a
 * bot). It sends through the `discord` integration adapter's `notify` facet. Discord has no answer buttons that could
 * call the signed answer links, so inbox items list their options and link to the item in VibeMachine
 * (`notifications.ui_url`), where they are answered.
 */
import type { IntegrationAdapter, IntegrationConfig, InboxItem } from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import { DiscordIntegrationAdapter } from '../integrations/notify-discord.js';
import { notificationSettings } from './answer-links.js';
import { channelSettings } from './channel-rows.js';
import type { PushUrgency } from './webpush.js';

export interface DiscordDeps {
  repos: Pick<Repositories, 'config' | 'integrations'>;
  vault?: { get(name: string): unknown; reveal(name: string): string };
  /** The `discord` integration adapter (default: one over fetch). */
  adapter?: IntegrationAdapter;
}

const URGENCY: Record<PushUrgency, 'low' | 'normal' | 'high'> = {
  high: 'high',
  normal: 'normal',
  low: 'low',
  'very-low': 'low',
};

export class DiscordChannel {
  private readonly adapter: IntegrationAdapter;

  constructor(private readonly deps: DiscordDeps) {
    this.adapter = deps.adapter?.facets?.notify ? deps.adapter : new DiscordIntegrationAdapter();
  }

  /** The secret's value and the channel id while the channel is on (`discord` in channels, the secret readable). */
  configured(): { secret: string; channelId: string | null; uiUrl: string | null } | null {
    const n = notificationSettings(this.deps.repos);
    const d = channelSettings(this.deps.repos, 'discord');
    if (!n.channels.includes('discord') || !d.secret) return null;
    if (!this.deps.vault?.get(d.secret)) return null;
    let secret: string;
    try {
      secret = this.deps.vault.reveal(d.secret);
    } catch {
      return null;
    }
    return { secret, channelId: d.channel_id, uiUrl: n.ui_url?.replace(/\/+$/, '') ?? null };
  }

  /** Posts a notification; an inbox item lists its options and links to the item. Throws on API errors. */
  async send(
    n: { title: string; body: string; url: string; urgency: PushUrgency; tag?: string },
    item?: InboxItem,
  ): Promise<void> {
    const c = this.configured();
    if (!c) return;
    const facet = this.adapter.facets!.notify!(this.config(c));
    const open = item && item.status === 'open' && item.options.length > 0;
    await facet.send({
      key: item?.id ?? n.tag ?? n.url,
      title: n.title,
      body: n.body,
      urgency: URGENCY[n.urgency],
      ...(c.uiUrl ? { url: `${c.uiUrl}${n.url}` } : {}),
      ...(open
        ? {
            actions: item.options.map((o, i) => ({ id: String(i), label: o.label })),
            notes: [c.uiUrl ? 'Answer in VibeMachine (open the title).' : 'Answer in VibeMachine.'],
          }
        : {}),
    });
  }

  /** The adapter config of the channel's settings (read from its row). */
  private config(c: { secret: string; channelId: string | null }): IntegrationConfig {
    return {
      id: 'notifications.discord',
      name: 'discord',
      provider: 'discord',
      kinds: ['notify'],
      url: null,
      settings: c.channelId ? { channel_id: c.channelId } : {},
      auth: { method: 'token', username: null, secret: c.secret, extra: {} },
    };
  }

  async test(): Promise<{ ok: boolean; error: string | null }> {
    if (!this.configured()) {
      return {
        ok: false,
        error:
          'Discord is not set up: store the webhook URL (or a bot token and the channel id) and enable the channel',
      };
    }
    try {
      await this.send({
        title: 'VibeMachine test notification',
        body: 'Discord works.',
        url: '/settings?section=notifications',
        urgency: 'normal',
      });
      return { ok: true, error: null };
    } catch (err) {
      return { ok: false, error: (err as Error).message.slice(0, 300) };
    }
  }
}
