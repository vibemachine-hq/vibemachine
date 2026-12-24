/**
 * Master-down watchdog, master side (task VM-144, SPEC §17.37). The inbox cannot announce the master's own outage, so
 * every node gets the push channels it may use on its own (`watchdog.config`): the enabled, configured ones of
 * the channels the notification table names (`notifications.routes`, VM-1734), ntfy and Telegram by name (`integrations`, VM-1354: the built-in channels and the notify
 * integrations the owner added, each with its own credentials) — and only over a channel that is TLS or loopback (or with the owner's opt-in
 * `VIBEM_NODE_SECRETS_INSECURE`), like session secrets. When the master is back, the outages the nodes queued
 * (`watchdog.events`) become one health item, key `master-down`: one item per open episode, later reports (other
 * nodes, the next outage while it is still open) are appended to it. The outage is over when the item appears, so it
 * does not resolve itself; after "Got it" an outage the acknowledged item does not name yet raises a new one (VM-2372).
 * It is low urgency (no second push) when every report says a real channel already
 * alerted the owner, normal otherwise (then the master's routing pushes it).
 */
import {
  NOTIFICATION_CHANNELS,
  type InboxItem,
  type IntegrationConfig,
  type NodeWatchdogConfigMessage,
  type WatchdogEvent,
  type WatchdogTarget,
  notifyChannelsOn,
} from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import type { IntegrationRow } from '../db/repositories/integrations.js';
import { ntfyAuth } from '../integrations/notify-ntfy.js';
import { addedNotify } from '../push/integration-channel.js';
import type { EventBus } from '../events/index.js';
import type { NodeChannelInfo } from '../nodes/service.js';
import { notificationSettings } from '../push/answer-links.js';
import { durationText, HealthItems } from './health.js';

export const MASTER_DOWN_KEY = 'master-down';
const BUILT_IN: ReadonlySet<string> = new Set(NOTIFICATION_CHANNELS);

export interface WatchdogConfigSources {
  repos: Pick<Repositories, 'config'>;
  /** ntfy server, topic and `Authorization` header while the channel is on (`NtfyChannel.configured`). */
  ntfy: () => { server: string; topic: string; authorization: string | null } | null;
  /** Bot token and chat while Telegram is on (`TelegramChannel.configured`). */
  telegram: () => { token: string; chatId: string } | null;
  /** VAPID keys, subject and the owner's subscriptions while web push is on and has devices. */
  webpush: () => NonNullable<NodeWatchdogConfigMessage['channels']['webpush']> | null;
  /**
   * A notify integration the owner added, by name (VM-1354): its ntfy / Telegram target with credentials while it is
   * enabled; null = not one, disabled, a provider the node cannot push to, or not set up.
   */
  integration?: (name: string) => WatchdogTarget | null;
  /** `VIBEM_NODE_SECRETS_INSECURE`: credentials may travel over a plain-text node channel too. */
  allowInsecure: boolean;
}

/**
 * A built-in channel as a source of {@link watchdogConfig} (VM-2879): what it is configured with now. While its external
 * secret ref (VM-852) has not been read, the nodes get the settings without it, and `refresh` sends them again once
 * the read succeeded.
 */
export function watchdogChannel<T>(
  channel: { configured(): T | null; setUp(): boolean; prepare(): Promise<void> },
  refresh: () => void,
): () => T | null {
  let reading = false;
  return () => {
    const now = channel.configured();
    if (!now && !reading && channel.setUp()) {
      reading = true;
      void channel
        .prepare()
        .then(
          () => channel.configured() !== null,
          () => false, // its failure is on the secrets integration; the next periodic refresh tries again
        )
        .then((ready) => {
          reading = false;
          if (ready) refresh();
        });
    }
    return now;
  };
}

/** The `watchdog.config` for one node channel. */
export function watchdogConfig(
  src: WatchdogConfigSources,
  channel: NodeChannelInfo,
): Omit<NodeWatchdogConfigMessage, 'type'> {
  const n = notificationSettings(src.repos);
  const base = {
    enabled: n.watchdog.enabled,
    after_s: n.watchdog.after_minutes * 60,
    ui_url: n.ui_url?.replace(/\/+$/, '') ?? null,
  };
  const none = { ntfy: null, telegram: null, webpush: null };
  if (!n.watchdog.enabled) return { ...base, channels: none, integrations: [], withheld: null };
  if (!channel.secure && !src.allowInsecure) {
    return {
      ...base,
      channels: none,
      integrations: [],
      withheld:
        'the node channel is plain HTTP: push credentials only go to nodes connected over https:// or on the ' +
        "master's machine (VIBEM_NODE_SECRETS_INSECURE=1 allows it on a trusted network); the node alerts in its log only",
    };
  }
  const safe = <T>(fn: () => T | null): T | null => {
    try {
      return fn();
    } catch {
      return null;
    }
  };
  // The channels that are on: those the notification table names (VM-1734).
  const on = notifyChannelsOn(n);
  const ntfy = on.includes('ntfy') ? safe(src.ntfy) : null;
  const telegram = on.includes('telegram') ? safe(src.telegram) : null;
  const webpush = on.includes('webpush') ? safe(src.webpush) : null;
  // By name (VM-1354), in the order of the notification table: the built-in ntfy / Telegram channels under their
  // channel names, then any added notify integration that is set up.
  const integrations: WatchdogTarget[] = [];
  for (const name of on) {
    if (integrations.length >= 20) break;
    if (name === 'ntfy' && ntfy) {
      integrations.push({
        name,
        provider: 'ntfy',
        server: ntfy.server,
        topic: ntfy.topic,
        authorization: ntfy.authorization,
      });
    } else if (name === 'telegram' && telegram) {
      integrations.push({ name, provider: 'telegram', token: telegram.token, chat_id: telegram.chatId });
    } else if (!BUILT_IN.has(name) && src.integration) {
      const target = safe(() => src.integration!(name));
      if (target) integrations.push({ ...target, name });
    }
  }
  return {
    ...base,
    channels: {
      ntfy: ntfy ? legacyNtfy(ntfy) : null,
      telegram: telegram ? { token: telegram.token, chat_id: telegram.chatId } : null,
      webpush: webpush && webpush.subscriptions.length > 0 ? webpush : null,
    },
    integrations,
    withheld: null,
  };
}

/**
 * The `channels.ntfy` slot of nodes before VM-1354, which send its token as Bearer: null for a Basic login, which the
 * slot cannot carry (VM-2398; those nodes alert on their other channels and in their log).
 */
function legacyNtfy(n: {
  server: string;
  topic: string;
  authorization: string | null;
}): NodeWatchdogConfigMessage['channels']['ntfy'] {
  const token = n.authorization === null ? null : /^Bearer (.+)$/.exec(n.authorization)?.[1];
  return token === undefined ? null : { server: n.server, topic: n.topic, token };
}

/** What {@link watchdogTarget} needs of the integration service. */
export interface WatchdogIntegrations {
  adapterConfig(row: IntegrationRow): IntegrationConfig;
}

const text = (v: unknown): string | null =>
  typeof v === 'string' && v.trim() ? v.trim() : typeof v === 'number' ? String(v) : null;

/**
 * The node-side target of an added notify integration (VM-1354): an enabled ntfy row with its server, topic and
 * `Authorization`, or a Telegram row with its bot token and chat; null for anything else or while it is not set up.
 * Credentials are resolved on the master (external refs as last read, VM-852).
 */
export function watchdogTarget(
  repos: Pick<Repositories, 'integrations'>,
  integrations: WatchdogIntegrations,
  name: string,
): WatchdogTarget | null {
  const row = repos.integrations.byName(name);
  if (!row || !row.enabled || !addedNotify(row)) return null;
  if (row.provider === 'ntfy') {
    const cfg = integrations.adapterConfig(row);
    const server = cfg.url?.replace(/\/+$/, '');
    const topic = text(cfg.settings.topic);
    if (!server || !topic) return null;
    return { name: row.name, provider: 'ntfy', server, topic, authorization: ntfyAuth(cfg) };
  }
  if (row.provider === 'telegram') {
    const cfg = integrations.adapterConfig(row);
    const token = cfg.auth.secret;
    const chat = text(cfg.settings.chat_id);
    if (!token || !chat) return null;
    return { name: row.name, provider: 'telegram', token, chat_id: chat };
  }
  return null;
}

/**
 * {@link watchdogTarget} by name for {@link watchdogConfig} (VM-2899): an added integration whose external secret ref
 * has not been read is read, then `refresh` sends the nodes their settings again, as for the built-in channels.
 */
export function watchdogTargets(
  repos: Pick<Repositories, 'integrations'>,
  integrations: WatchdogIntegrations & { prepare(row: IntegrationRow): Promise<void> },
  refresh: () => void,
): (name: string) => WatchdogTarget | null {
  const sources = new Map<string, () => WatchdogTarget | null>();
  const rowOf = (name: string) => {
    const row = repos.integrations.byName(name);
    return row?.enabled && addedNotify(row) && (row.provider === 'ntfy' || row.provider === 'telegram') ? row : null;
  };
  return (name) => {
    let source = sources.get(name);
    if (!source) {
      source = watchdogChannel(
        {
          configured: () => {
            try {
              return watchdogTarget(repos, integrations, name);
            } catch {
              return null; // a secret that is not read yet, or gone
            }
          },
          setUp: () => rowOf(name) !== null,
          prepare: async () => {
            const row = rowOf(name);
            if (row) await integrations.prepare(row);
          },
        },
        refresh,
      );
      sources.set(name, source);
    }
    return source();
  };
}

export interface MasterDownItemsOptions {
  repos: Pick<Repositories, 'inbox' | 'nodes'>;
  events?: Pick<EventBus, 'publish'> | undefined;
  now?: () => number;
}

const minute = (iso: string) => iso.replace('T', ' ').slice(0, 16);

/** One line per reported outage (deterministic, so a report repeated after a lost ack is not added twice). */
export function outageLine(nodeName: string, e: WatchdogEvent): string {
  const end = e.ended_at ?? e.detected_at;
  const lasted = durationText(Math.max(0, Date.parse(end) - Date.parse(e.started_at)));
  const via = e.pushed.filter((c) => c !== 'local');
  const alerted = via.length > 0 ? `alerted via ${via.join(', ')}` : 'no push channel reached you (node log only)';
  const failed = e.errors.length > 0 ? `; failed: ${e.errors.join('; ')}` : '';
  return (
    `- Node ${nodeName}: no master from ${minute(e.started_at)} to ${minute(end)} UTC (${lasted}); ` +
    `${alerted}${failed}. Last error: ${e.reason}`
  );
}

export class MasterDownItems {
  private readonly health: HealthItems;

  constructor(private readonly opts: MasterDownItemsOptions) {
    this.health = new HealthItems({ repos: opts.repos, events: opts.events, ...(opts.now ? { now: opts.now } : {}) });
  }

  /** Turns a node's queued outages into the `master-down` health item (raised, or appended to the open one). */
  record(nodeId: string, events: readonly WatchdogEvent[]): InboxItem | null {
    if (events.length === 0) return null;
    const nodeName = this.opts.repos.nodes.get(nodeId)?.name ?? nodeId;
    let lines = events.map((e) => outageLine(nodeName, e));
    const open = this.health.open(MASTER_DOWN_KEY);
    if (open) {
      const fresh = lines.filter((l) => !open.context.includes(l));
      if (fresh.length === 0) return open;
      const updated =
        this.opts.repos.inbox.update(open.id, {
          context: `${open.context}\n${fresh.join('\n')}`.slice(0, 65_536),
        }) ?? open;
      return updated;
    }
    const seen = this.health.acknowledged(MASTER_DOWN_KEY);
    if (seen) {
      events = events.filter((_, i) => !seen.context.includes(lines[i]!));
      if (events.length === 0) return seen;
      lines = events.map((e) => outageLine(nodeName, e));
      this.health.resolve(MASTER_DOWN_KEY);
    }
    const longest = Math.max(...events.map((e) => Date.parse(e.ended_at ?? e.detected_at) - Date.parse(e.started_at)));
    const announced = events.every((e) => e.pushed.some((c) => c !== 'local'));
    const { item } = this.health.raise({
      key: MASTER_DOWN_KEY,
      title: `The master was unreachable for ${durationText(longest)}`,
      context:
        'Nodes could not reach the master — the process, its database or the network was down — so the inbox and ' +
        "the master's notifications were unavailable meanwhile. The nodes alerted on their own. Look at the " +
        "master's logs around these times for a crash, a restart or database errors, then dismiss this item.\n\n" +
        lines.join('\n'),
      urgency: announced ? 'low' : 'normal',
      node_id: nodeId,
      by: 'system',
    });
    return item;
  }
}
