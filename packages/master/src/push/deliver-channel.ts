/**
 * A deliver-only notification channel over an integration adapter's `notify` facet (task VM-841: `smtp` email and the
 * signed `webhook`): its integration row's settings (VM-1693) are turned into an integration config (secrets revealed
 * from the vault) while the channel is on; inbox items list their options and link to the item in VibeMachine
 * (`notifications.ui_url`), where they are answered — these channels have no answer buttons.
 */
import type { IntegrationAdapter, IntegrationConfig, InboxItem } from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import { notificationSettings } from './answer-links.js';
import { channelSettings, type ChannelViews } from './channel-rows.js';
import { ChannelSecrets, type ChannelVault, type SecretReader } from './channel-secrets.js';
import type { PushUrgency } from './webpush.js';

export interface DeliverChannelDeps {
  repos: Pick<Repositories, 'config' | 'integrations'>;
  vault?: ChannelVault;
  adapter: IntegrationAdapter;
}

export interface DeliverChannelSpec<C extends 'smtp' | 'webhook' = 'smtp' | 'webhook'> {
  /** The channel name in the notification table (`notifications.routes`, = the provider). */
  name: C;
  /** Human name for messages ("Email"). */
  label: string;
  /** The integration config of the channel's row, null while something is missing. `reveal` reads a vault secret. */
  config(s: ChannelViews[C], reveal: SecretReader): IntegrationConfig | null;
  /** What the test answers while the channel is not set up. */
  notSetUp: string;
}

const URGENCY: Record<PushUrgency, 'low' | 'normal' | 'high'> = {
  high: 'high',
  normal: 'normal',
  low: 'low',
  'very-low': 'low',
};

export class DeliverChannel {
  private readonly secrets: ChannelSecrets;

  constructor(
    private readonly deps: DeliverChannelDeps,
    readonly spec: DeliverChannelSpec,
  ) {
    this.secrets = new ChannelSecrets(deps.vault);
  }

  /** The integration config while the channel is set up, else null (the notification table picks its events). */
  configured(): { cfg: IntegrationConfig; uiUrl: string | null } | null {
    return this.build(this.secrets.value);
  }

  /** Whether the channel is set up; an external secret ref (VM-852) counts without being read (VM-2879). */
  setUp(): boolean {
    return this.build(this.secrets.present) !== null;
  }

  private readonly build = (read: SecretReader): { cfg: IntegrationConfig; uiUrl: string | null } | null => {
    const n = notificationSettings(this.deps.repos);
    const cfg = this.spec.config(channelSettings(this.deps.repos, this.spec.name), read);
    return cfg ? { cfg, uiUrl: n.ui_url?.replace(/\/+$/, '') ?? null } : null;
  };

  /** Sends a notification; an inbox item lists its options and links to the item. Throws on delivery errors. */
  async send(
    n: { title: string; body: string; url: string; urgency: PushUrgency; tag?: string },
    item?: InboxItem,
  ): Promise<void> {
    const loaded = this.secrets.load(this.build);
    const c = loaded instanceof Promise ? await loaded : loaded;
    if (!c) return;
    const open = item && item.status === 'open' && item.options.length > 0;
    await this.deps.adapter.facets!.notify!(c.cfg).send({
      key: item?.id ?? n.tag ?? n.url,
      title: n.title,
      body: n.body,
      urgency: URGENCY[n.urgency],
      ...(c.uiUrl ? { url: `${c.uiUrl}${n.url}` } : {}),
      ...(item?.project_id ? { project_id: item.project_id } : {}),
      ...(open
        ? {
            actions: item.options.map((o) => ({ id: o.key, label: o.label })),
            notes: [c.uiUrl ? 'Answer in VibeMachine (open the link).' : 'Answer in VibeMachine.'],
          }
        : {}),
    });
  }

  /** `POST /notifications/<channel>/test`. */
  async test(): Promise<{ ok: boolean; error: string | null }> {
    if (!this.setUp()) return { ok: false, error: this.spec.notSetUp };
    try {
      await this.send({
        title: 'VibeMachine test notification',
        body: `${this.spec.label} works.`,
        url: '/settings?section=notifications',
        urgency: 'normal',
      });
      return { ok: true, error: null };
    } catch (err) {
      return { ok: false, error: (err as Error).message.slice(0, 300) };
    }
  }
}

/** Email (the `smtp` row) as the `smtp` integration config. */
export const SMTP_CHANNEL: DeliverChannelSpec<'smtp'> = {
  name: 'smtp',
  label: 'Email',
  notSetUp: 'Email is not set up: set the server, sender and recipients (and the login), and enable the channel',
  config(s, reveal) {
    if (!s.server || !s.from || !s.to.length) return null;
    const password = s.username ? reveal(s.password_secret) : null;
    if (s.username && !password) return null;
    return {
      id: 'notifications.smtp',
      name: 'smtp',
      provider: 'smtp',
      kinds: ['notify'],
      url: s.server.replace(/\/+$/, ''),
      settings: {
        from: s.from,
        to: [...s.to],
        ...(s.security ? { security: s.security } : {}),
        ...(s.allow_self_signed ? { allow_self_signed: true } : {}),
      },
      auth: s.username
        ? { method: 'basic', username: s.username, secret: password, extra: {} }
        : { method: 'none', username: null, secret: null, extra: {} },
    };
  },
};

/** The signed webhook (the `webhook` row) as the `webhook` integration config. */
export const WEBHOOK_CHANNEL: DeliverChannelSpec<'webhook'> = {
  name: 'webhook',
  label: 'The webhook',
  notSetUp: 'The webhook is not set up: set the receiver URL and the signing secret, and enable the channel',
  config(w, reveal) {
    const secret = reveal(w.secret);
    if (!w.url || !secret) return null;
    return {
      id: 'notifications.webhook',
      name: 'webhook',
      provider: 'webhook',
      kinds: ['notify'],
      url: w.url,
      settings: {},
      auth: { method: 'token', username: null, secret, extra: {} },
    };
  },
};
