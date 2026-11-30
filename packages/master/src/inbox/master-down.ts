/**
 * Master-down watchdog, master side (task VM-144, SPEC §17.37). The inbox cannot announce the master's own outage, so
 * every node gets the push channels it may use on its own (`watchdog.config`): the enabled, configured ones of
 * `notifications.channels` — and only over a channel that is TLS or loopback (or with the owner's opt-in
 * `VIBEM_NODE_SECRETS_INSECURE`), like session secrets. When the master is back, the outages the nodes queued
 * (`watchdog.events`) become one health item, key `master-down`: one item per open episode, later reports (other
 * nodes, the next outage while it is still open) are appended to it. The outage is over when the item appears, so it
 * does not resolve itself; it is low urgency (no second push) when every report says a real channel already
 * alerted the owner, normal otherwise (then the master's routing pushes it).
 */
import type { InboxItem, NodeWatchdogConfigMessage, WatchdogEvent } from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import type { EventBus } from '../events/index.js';
import type { NodeChannelInfo } from '../nodes/service.js';
import { notificationSettings } from '../push/answer-links.js';
import { durationText, HealthItems } from './health.js';

export const MASTER_DOWN_KEY = 'master-down';

export interface WatchdogConfigSources {
  repos: Pick<Repositories, 'config'>;
  /** ntfy server, topic and token while the channel is on (`NtfyChannel.configured`). */
  ntfy: () => { server: string; topic: string; token: string | null } | null;
  /** Bot token and chat while Telegram is on (`TelegramChannel.configured`). */
  telegram: () => { token: string; chatId: string } | null;
  /** VAPID keys, subject and the owner's subscriptions while web push is on and has devices. */
  webpush: () => NonNullable<NodeWatchdogConfigMessage['channels']['webpush']> | null;
  /** `VIBEM_NODE_SECRETS_INSECURE`: credentials may travel over a plain-text node channel too. */
  allowInsecure: boolean;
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
  if (!n.watchdog.enabled) return { ...base, channels: none, withheld: null };
  if (!channel.secure && !src.allowInsecure) {
    return {
      ...base,
      channels: none,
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
  const ntfy = n.channels.includes('ntfy') ? safe(src.ntfy) : null;
  const telegram = n.channels.includes('telegram') ? safe(src.telegram) : null;
  const webpush = n.channels.includes('webpush') ? safe(src.webpush) : null;
  return {
    ...base,
    channels: {
      ntfy: ntfy ? { server: ntfy.server, topic: ntfy.topic, token: ntfy.token } : null,
      telegram: telegram ? { token: telegram.token, chat_id: telegram.chatId } : null,
      webpush: webpush && webpush.subscriptions.length > 0 ? webpush : null,
    },
    withheld: null,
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
    const lines = events.map((e) => outageLine(nodeName, e));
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
