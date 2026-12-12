/**
 * Notification channel settings → their integration rows (Settings v2, VM-1693; proposal VM-1597 §3.10).
 *
 * The built-in channels ntfy, Telegram, Discord, Slack, Matrix, email (`smtp`) and the signed webhook are configured
 * today in `notifications.<channel>.*` and mirrored into an integration row of the same name (VM-819,
 * `migrated_from {config, notifications.<channel>}`). Settings v2 drops those keys: the row becomes the channel's
 * only record. This data migration moves each channel's stored settings onto its row once — creating the row when the
 * channel is configured but has none (the owner deleted the mirrored one, or the mirror never ran) — and detaches the
 * row from the mirror (`migrated_table`/`migrated_key` cleared), which would otherwise delete a mirrored row whose
 * setting is gone. Values no mirror carried come along: Telegram's `controller_chat` (`settings.controller_chat`),
 * Slack's app-level token (`auth.extra.app_token`), email's `allow_self_signed`.
 *
 * It reads the **raw** stored global layer (the effective config already drops retired keys), so it must run before
 * the config sweep that removes them from the stored layers (data migrations run before the app starts; the sweep runs
 * in it). Idempotent: once the keys are gone from the stored layer and the rows are detached it changes nothing.
 *
 * The legacy mirror (`syncLegacyIntegrations`) derives no channel rows any more: it would give a detached channel a
 * mirrored twin (`telegram-2`).
 */
import type { IntegrationAuth, JsonObject } from '@vibem/shared';
import { eq } from 'drizzle-orm';
import type { MasterDatabase } from '../db/index.js';
import { newId } from '../db/ids.js';
import { UNKNOWN_HEALTH, type IntegrationRow } from '../db/repositories/integrations.js';
import { integrationLegacyState } from '../db/schema.js';

/** Id of the data migration (`vibem-master migrate status`). */
export const NOTIFY_CHANNELS_MIGRATION_ID = 'VM-1693-notify-channels';

/** The channels whose settings move (web push has no settings of its own). */
export const NOTIFY_SETTING_CHANNELS = ['ntfy', 'telegram', 'discord', 'slack', 'matrix', 'smtp', 'webhook'] as const;
export type NotifySettingChannel = (typeof NOTIFY_SETTING_CHANNELS)[number];

/** The settings keys a channel's row holds for it (replaced as a whole; other row settings stay). */
const CHANNEL_SETTING_KEYS: Readonly<Record<NotifySettingChannel, readonly string[]>> = {
  ntfy: ['topic'],
  telegram: ['chat_id', 'controller_chat'],
  discord: ['channel_id'],
  slack: ['channel_id'],
  matrix: ['room'],
  smtp: ['from', 'to', 'security', 'allow_self_signed'],
  webhook: [],
};

/** What a row holds for its channel. */
export interface ChannelRowValues {
  url: string | null;
  auth: IntegrationAuth;
  settings: Record<string, unknown>;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
const none: IntegrationAuth = { method: 'none', username: null, secret: null, extra: {} };
const token = (secret: string | null, extra: Record<string, string> = {}): IntegrationAuth =>
  secret ? { method: 'token', username: null, secret, extra } : { ...none, extra };
const trimUrl = (v: unknown): string | null => str(v)?.replace(/\/+$/, '') ?? null;

/**
 * A channel's stored settings as its row's values; null = the stored object configures nothing (only defaults, no
 * credential, no address) and the channel is not switched on. `on` = the channel is in the stored
 * `notifications.channels`.
 */
export function channelRowValues(
  channel: NotifySettingChannel,
  s: Record<string, unknown>,
  on: boolean,
): ChannelRowValues | null {
  switch (channel) {
    case 'ntfy': {
      const topic = str(s.topic);
      if (!on && !topic && !str(s.token_secret)) return null;
      return {
        // The server's old default (public ntfy.sh) when the layer did not name one.
        url: trimUrl(s.server) ?? 'https://ntfy.sh',
        auth: token(str(s.token_secret)),
        settings: topic ? { topic } : {},
      };
    }
    case 'telegram': {
      const secret = str(s.bot_token_secret);
      const chat = str(s.chat_id);
      if (!on && !secret && !chat && s.controller_chat !== true) return null;
      return {
        url: null,
        auth: token(secret),
        settings: {
          ...(chat ? { chat_id: chat } : {}),
          ...(s.controller_chat === true ? { controller_chat: true } : {}),
        },
      };
    }
    case 'discord':
    case 'slack': {
      const secret = str(s.secret);
      const channelId = str(s.channel_id);
      const app = channel === 'slack' ? str(s.app_token_secret) : null;
      if (!on && !secret && !channelId && !app) return null;
      return {
        url: null,
        auth: token(secret, app ? { app_token: app } : {}),
        settings: channelId ? { channel_id: channelId } : {},
      };
    }
    case 'matrix': {
      const homeserver = trimUrl(s.homeserver);
      const room = str(s.room);
      if (!on && !homeserver && !room && !str(s.token_secret)) return null;
      return { url: homeserver, auth: token(str(s.token_secret)), settings: room ? { room } : {} };
    }
    case 'smtp': {
      const server = trimUrl(s.server);
      const to = Array.isArray(s.to) ? s.to.filter((x): x is string => typeof x === 'string' && !!x.trim()) : [];
      const from = str(s.from);
      const username = str(s.username);
      const password = str(s.password_secret);
      if (!on && !server && !from && !to.length && !username) return null;
      return {
        url: server,
        // A login is a username with its password secret; one without the other sends nothing (as before).
        auth: username && password ? { method: 'basic', username, secret: password, extra: {} } : none,
        settings: {
          ...(from ? { from } : {}),
          ...(to.length ? { to } : {}),
          ...(str(s.security) ? { security: str(s.security) } : {}),
          ...(s.allow_self_signed === true ? { allow_self_signed: true } : {}),
        },
      };
    }
    case 'webhook': {
      const url = str(s.url);
      const secret = str(s.secret);
      if (!on && !url && !secret) return null;
      return { url, auth: token(secret), settings: {} };
    }
  }
}

export interface NotifyChannelsReport {
  created: string[];
  updated: string[];
  detached: string[];
}

/** The row of a channel: the one mirrored from its setting, else one of that name and provider. */
function rowOf(rows: readonly IntegrationRow[], channel: NotifySettingChannel): IntegrationRow | undefined {
  return (
    rows.find((r) => r.migrated_table === 'config' && r.migrated_key === `notifications.${channel}`) ??
    rows.find((r) => r.name === channel && r.provider === channel)
  );
}

/** A free row name (`<channel>`, else `<channel>-2`, …). */
function freeName(rows: readonly IntegrationRow[], base: string): string {
  const taken = new Set(rows.map((r) => r.name.toLowerCase()));
  if (!taken.has(base)) return base;
  for (let i = 2; ; i++) if (!taken.has(`${base}-${i}`)) return `${base}-${i}`;
}

/** Whether the stored global layer holds a channel's settings or a channel row is still mirrored. */
export function notifyChannelsNeeded(db: MasterDatabase): boolean {
  const data = (db.repos.config.get()?.data ?? {}) as JsonObject;
  const n = isObj(data.notifications) ? data.notifications : {};
  return (
    NOTIFY_SETTING_CHANNELS.some((c) => isObj(n[c])) ||
    db.repos.integrations
      .list()
      .some((r) => r.migrated_table === 'config' && r.migrated_key?.startsWith('notifications.') === true)
  );
}

/**
 * Moves the stored `notifications.<channel>` settings of the global layer onto the channels' rows and detaches the
 * rows from the legacy mirror. Synchronous; callers wrap it in a transaction (the data migration does).
 */
export function migrateNotifyChannels(db: MasterDatabase): NotifyChannelsReport {
  const { repos } = db;
  const report: NotifyChannelsReport = { created: [], updated: [], detached: [] };
  const data = (repos.config.get()?.data ?? {}) as JsonObject;
  const n = isObj(data.notifications) ? data.notifications : {};
  const channels = Array.isArray(n.channels) ? (n.channels as unknown[]) : [];
  for (const channel of NOTIFY_SETTING_CHANNELS) {
    const rows = repos.integrations.list();
    const row = rowOf(rows, channel);
    const stored = isObj(n[channel]) ? n[channel] : null;
    const values = stored ? channelRowValues(channel, stored, channels.includes(channel)) : null;
    if (values) {
      if (row) {
        const settings = { ...row.settings };
        for (const k of CHANNEL_SETTING_KEYS[channel]) delete settings[k];
        repos.integrations.update(row.id, {
          url: values.url,
          auth: values.auth,
          settings: { ...settings, ...values.settings },
          migrated_table: null,
          migrated_key: null,
        });
        report.updated.push(row.name);
      } else {
        const created = repos.integrations.create({
          id: newId(),
          name: freeName(rows, channel),
          provider: channel,
          kinds: ['notify'],
          url: values.url,
          auth: values.auth,
          settings: values.settings,
          capabilities: [],
          allowed_projects: [],
          enabled: true,
          mcp: { enabled: false },
          health: UNKNOWN_HEALTH,
          source: 'migrated',
          migrated_table: null,
          migrated_key: null,
        });
        report.created.push(created.name);
      }
    } else if (row?.migrated_table === 'config') {
      // Mirrored, but the stored layer holds nothing for it (only the channel switch): keep the row as it is.
      repos.integrations.update(row.id, { migrated_table: null, migrated_key: null });
      report.detached.push(row.name);
    }
    db.db
      .delete(integrationLegacyState)
      .where(eq(integrationLegacyState.key, `row:config:notifications.${channel}`))
      .run();
  }
  return report;
}
