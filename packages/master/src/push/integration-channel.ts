/**
 * Notifications through notify integrations the owner added (task VM-1352, SPEC §17.44.5): the notification table
 * (`notifications.routes.*`, VM-1734) names such an integration (e.g. a second ntfy server `ntfy-phone`) besides the built-in
 * channels, whose names stay aliases of their migrated rows and keep their own senders. A routed event is sent through
 * the integration's adapter `notify` facet with the row's own config (credentials resolved on the master). ntfy rows
 * get the signed answer buttons of the ntfy channel (`notifications.approvals.ntfy` decides approvals for them too);
 * other providers list the options and link to the item, where it is answered.
 */
import { NOTIFICATION_CHANNELS, type IntegrationAdapter, type IntegrationConfig, type InboxItem } from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import type { IntegrationRow } from '../db/repositories/integrations.js';
import { answerable, notificationSettings, type AnswerLinks } from './answer-links.js';
import type { PushUrgency } from './webpush.js';

const BUILT_IN: ReadonlySet<string> = new Set(NOTIFICATION_CHANNELS);
/** ntfy shows at most three actions. */
const MAX_NTFY_ACTIONS = 3;

const URGENCY: Record<PushUrgency, 'low' | 'normal' | 'high'> = {
  high: 'high',
  normal: 'normal',
  low: 'low',
  'very-low': 'low',
};

/** A notify integration the owner added: not built in or mirrored from a legacy channel setting. */
export function addedNotify(row: Pick<IntegrationRow, 'kinds' | 'source'>): boolean {
  return row.kinds.includes('notify') && row.source !== 'builtin' && row.source !== 'migrated';
}

/** What the channel needs of the integration service. */
export interface NotifyIntegrations {
  rows(): IntegrationRow[];
  adapter(provider: string): IntegrationAdapter | undefined;
  prepare(row: IntegrationRow): Promise<void>;
  adapterConfig(row: IntegrationRow): IntegrationConfig;
}

export interface IntegrationChannelDeps {
  repos: Pick<Repositories, 'config'>;
  integrations: NotifyIntegrations;
  /** Signed answer links (the ntfy channel's): without them ntfy rows get no buttons. */
  links?: AnswerLinks | null;
}

export class IntegrationChannel {
  constructor(private readonly deps: IntegrationChannelDeps) {}

  /** Whether a notification target names an added notify integration (not a built-in channel). */
  static isIntegration(target: string): boolean {
    return !BUILT_IN.has(target);
  }

  /** The enabled added notify integration of that name with a notify facet, or null. */
  private row(name: string): { row: IntegrationRow; adapter: IntegrationAdapter } | null {
    if (BUILT_IN.has(name)) return null;
    const row = this.deps.integrations.rows().find((r) => r.name === name);
    if (!row || !row.enabled || !addedNotify(row)) return null;
    const adapter = this.deps.integrations.adapter(row.provider);
    return adapter?.facets?.notify ? { row, adapter } : null;
  }

  /** The added notify integration `ref` (its id, or its name in any case), enabled or not; null when there is none. */
  find(ref: string): IntegrationRow | null {
    const lower = ref.toLowerCase();
    return (
      this.deps.integrations.rows().find((r) => addedNotify(r) && (r.id === ref || r.name.toLowerCase() === lower)) ??
      null
    );
  }

  /** `POST /integrations/:ref/notify-test` (VM-2194): one real message through the integration `name`. */
  async test(name: string): Promise<{ ok: boolean; error: string | null }> {
    if (!this.configured(name)) return { ok: false, error: `${name} cannot send: enable it first` };
    try {
      await this.send(name, {
        title: 'VibeMachine test notification',
        body: `${name} works: the events routed to it arrive here.`,
        url: '/settings/notifications',
        urgency: 'normal',
      });
      return { ok: true, error: null };
    } catch (err) {
      return { ok: false, error: (err as Error).message.slice(0, 300) };
    }
  }

  /** Whether `name` can deliver now (enabled, a notify facet). */
  configured(name: string): boolean {
    return this.row(name) !== null;
  }

  /** Sends a notification through the integration `name`; a no-op when it cannot deliver. Throws on delivery errors. */
  async send(
    name: string,
    n: { title: string; body: string; url: string; urgency: PushUrgency; tag?: string },
    item?: InboxItem,
  ): Promise<void> {
    const found = this.row(name);
    if (!found) return;
    const { row, adapter } = found;
    await this.deps.integrations.prepare(row);
    const cfg = this.deps.integrations.adapterConfig(row);
    const ui = notificationSettings(this.deps.repos).ui_url?.replace(/\/+$/, '') ?? null;
    const links = this.deps.links;
    const buttons =
      row.provider === 'ntfy' && ui !== null && links != null && answerable(this.deps.repos, item, 'ntfy');
    const open = item && item.status === 'open' && item.options.length > 0;
    await adapter.facets!.notify!(cfg).send({
      key: item?.id ?? n.tag ?? n.url,
      title: n.title,
      body: n.body,
      urgency: URGENCY[n.urgency],
      ...(ui ? { url: `${ui}${n.url}` } : {}),
      ...(item?.project_id ? { project_id: item.project_id } : {}),
      ...(row.provider === 'ntfy'
        ? { hints: [item ? (item.urgency === 'urgent' ? 'rotating_light' : 'inbox_tray') : 'robot'] }
        : {}),
      ...(buttons
        ? {
            actions: item.options.slice(0, MAX_NTFY_ACTIONS).map((o, i) => ({
              id: String(i),
              label: o.label.slice(0, 40),
              url: `${ui}/api/v1/notifications/answer/${links.token(item.id, i, 'ntfy')}`,
            })),
          }
        : open
          ? {
              actions: item.options.map((o) => ({ id: o.key, label: o.label })),
              notes: [ui ? 'Answer in VibeMachine (open the link).' : 'Answer in VibeMachine.'],
            }
          : {}),
    });
  }
}
