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
import { channelSettings } from './channel-rows.js';
import type { PushUrgency } from './webpush.js';

export interface MatrixDeps {
  repos: Pick<Repositories, 'config' | 'integrations'>;
  vault?: { get(name: string): unknown; reveal(name: string): string };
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

  constructor(private readonly deps: MatrixDeps) {
    this.adapter = deps.adapter?.facets?.notify ? deps.adapter : new MatrixIntegrationAdapter();
  }

  /** Homeserver, token and room while the channel is on (`matrix` in channels, all three set, the secret readable). */
  configured(): { homeserver: string; token: string; room: string; uiUrl: string | null } | null {
    const n = notificationSettings(this.deps.repos);
    const m = channelSettings(this.deps.repos, 'matrix');
    if (!n.channels.includes('matrix') || !m.homeserver || !m.token_secret || !m.room) return null;
    if (!this.deps.vault?.get(m.token_secret)) return null;
    try {
      const token = this.deps.vault.reveal(m.token_secret);
      return { homeserver: m.homeserver, token, room: m.room, uiUrl: n.ui_url?.replace(/\/+$/, '') ?? null };
    } catch {
      return null;
    }
  }

  private config(c: { homeserver: string; token: string; room: string }): IntegrationConfig {
    return {
      id: 'notifications.matrix',
      name: 'matrix',
      provider: 'matrix',
      kinds: ['notify'],
      url: c.homeserver,
      settings: { room: c.room },
      auth: { method: 'token', username: null, secret: c.token, extra: {} },
    };
  }

  /** Posts a notification; an inbox item lists its options and links to the item. Throws on API errors. */
  async send(
    n: { title: string; body: string; url: string; urgency: PushUrgency; tag?: string },
    item?: InboxItem,
  ): Promise<void> {
    const c = this.configured();
    if (!c) return;
    const open = item && item.status === 'open' && item.options.length > 0;
    await this.adapter.facets!.notify!(this.config(c)).send({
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
    if (!this.configured()) {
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
