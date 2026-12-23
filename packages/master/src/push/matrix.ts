/**
 * Matrix channel (task VM-840): routed notifications are posted as `m.notice` messages into one Matrix room
 * (its `matrix` integration row, VM-1693: homeserver, the vault secret holding the posting account's access token, the room id or
 * alias). It sends through the `matrix` integration adapter's `notify` facet. Matrix has no buttons, so inbox items
 * list their options and link to the item in VibeMachine (`notifications.ui_url`), where they are answered.
 */
import type { IntegrationAdapter, IntegrationConfig, InboxItem } from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import { MatrixIntegrationAdapter } from '../integrations/notify-matrix.js';
import { notificationSettings } from './answer-links.js';
import { channelConfig } from './channel-rows.js';
import { ChannelSecrets, type ChannelVault, type SecretReader } from './channel-secrets.js';
import type { PushUrgency } from './webpush.js';

export interface MatrixDeps {
  repos: Pick<Repositories, 'config' | 'integrations'>;
  vault?: ChannelVault;
  /** The `matrix` integration adapter (default: one over fetch). */
  adapter?: IntegrationAdapter;
}

const URGENCY: Record<PushUrgency, 'low' | 'normal' | 'high'> = {
  high: 'high',
  normal: 'normal',
  low: 'low',
  'very-low': 'low',
};

export class MatrixChannel {
  private readonly adapter: IntegrationAdapter;
  private readonly secrets: ChannelSecrets;

  constructor(private readonly deps: MatrixDeps) {
    this.secrets = new ChannelSecrets(deps.vault);
    this.adapter = deps.adapter?.facets?.notify ? deps.adapter : new MatrixIntegrationAdapter();
  }

  /** The adapter config of the channel's row while it is set up (homeserver, token and room set, the secret readable). */
  configured(): { cfg: IntegrationConfig; uiUrl: string | null } | null {
    return this.build(this.secrets.value);
  }

  /** Whether the channel is set up; an external secret ref (VM-852) counts without being read (VM-2879). */
  setUp(): boolean {
    return this.build(this.secrets.present) !== null;
  }

  private readonly build = (read: SecretReader): { cfg: IntegrationConfig; uiUrl: string | null } | null => {
    const cfg = channelConfig(this.deps.repos, read, 'matrix');
    if (!cfg?.url || !cfg.auth.secret || !(cfg.settings.room || cfg.settings.room_id)) return null;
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
    const open = item && item.status === 'open' && item.options.length > 0;
    await this.adapter.facets!.notify!(c.cfg).send({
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

  /** `POST /notifications/matrix/test`. */
  async test(): Promise<{ ok: boolean; error: string | null }> {
    if (!this.setUp()) {
      return {
        ok: false,
        error: 'Matrix is not set up: set the homeserver, the access token secret and the room, and enable the channel',
      };
    }
    try {
      await this.send({
        title: 'VibeMachine test notification',
        body: 'Matrix works.',
        url: '/settings?section=notifications',
        urgency: 'normal',
      });
      return { ok: true, error: null };
    } catch (err) {
      return { ok: false, error: (err as Error).message.slice(0, 300) };
    }
  }
}
