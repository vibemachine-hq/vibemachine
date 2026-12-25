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
import { channelConfig } from './channel-rows.js';
import { ChannelSecrets, type ChannelVault, type SecretReader } from './channel-secrets.js';
import type { PushUrgency } from './webpush.js';

export interface DiscordDeps {
  repos: Pick<Repositories, 'config' | 'integrations'>;
  vault?: ChannelVault;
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
  private readonly secrets: ChannelSecrets;

  constructor(private readonly deps: DiscordDeps) {
    this.secrets = new ChannelSecrets(deps.vault);
    this.adapter = deps.adapter?.facets?.notify ? deps.adapter : new DiscordIntegrationAdapter();
  }

  /** The adapter config of the channel's row while it is set up (its integration enabled, the secret readable). */
  configured(): { cfg: IntegrationConfig; uiUrl: string | null } | null {
    return this.build(this.secrets.value);
  }

  /** Whether the channel is set up; an external secret ref (VM-852) counts without being read (VM-2879). */
  setUp(): boolean {
    return this.build(this.secrets.present) !== null;
  }

  private readonly build = (read: SecretReader): { cfg: IntegrationConfig; uiUrl: string | null } | null => {
    const cfg = channelConfig(this.deps.repos, read, 'discord');
    if (!cfg?.auth.secret) return null;
    return { cfg, uiUrl: notificationSettings(this.deps.repos).ui_url?.replace(/\/+$/, '') ?? null };
  };

  /** Posts a notification; an inbox item lists its options and links to the item. Throws on API errors. */
  async send(
    n: { title: string; body: string; url: string; urgency: PushUrgency; tag?: string },
    item?: InboxItem,
  ): Promise<void> {
    const loaded = this.secrets.load(this.build);
    const c = loaded instanceof Promise ? await loaded : loaded;
    if (!c) return;
    const facet = this.adapter.facets!.notify!(c.cfg);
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

  async test(): Promise<{ ok: boolean; error: string | null }> {
    if (!this.setUp()) {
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
