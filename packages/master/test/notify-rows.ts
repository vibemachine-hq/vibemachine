/**
 * Tests that configure notification channels (VM-1693): a channel's own settings live on its integration row, the
 * rest of `notifications` in the global config. {@link putNotifications} takes the former shape
 * (`{channels, telegram: {bot_token_secret, chat_id}, …}`) and writes both, like a `config.put` of it did before:
 * the global config is replaced and a channel not named loses its row.
 */
import type { JsonObject } from '@vibem/shared';
import type { Repositories } from '../src/db/index.js';
import { UNKNOWN_HEALTH } from '../src/db/repositories/integrations.js';
import { channelRowValues, NOTIFY_SETTING_CHANNELS } from '../src/integrations/notify-channels-migration.js';

type Repos = Pick<Repositories, 'config' | 'integrations'>;

/** Writes the row of one channel from its former settings (created or replaced). */
export function putChannelRow(repos: Repos, channel: (typeof NOTIFY_SETTING_CHANNELS)[number], settings: object): void {
  const values = channelRowValues(channel, settings as Record<string, unknown>, true)!;
  const row = repos.integrations.list().find((r) => r.name === channel && r.provider === channel);
  if (row) {
    repos.integrations.update(row.id, { url: values.url, auth: values.auth, settings: values.settings, enabled: true });
    return;
  }
  repos.integrations.create({
    name: channel,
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
    source: 'owner',
    migrated_table: null,
    migrated_key: null,
  });
}

/** `config.put({...rest, notifications})` of the former shape: channel settings to rows, the rest to the config. */
export function putNotifications(repos: Repos, notifications: JsonObject, rest: JsonObject = {}): void {
  const config: JsonObject = {};
  for (const [k, v] of Object.entries(notifications)) {
    if (!(NOTIFY_SETTING_CHANNELS as readonly string[]).includes(k)) config[k] = v;
  }
  repos.config.put({ ...rest, notifications: config });
  for (const channel of NOTIFY_SETTING_CHANNELS) {
    const settings = notifications[channel];
    if (settings && typeof settings === 'object' && !Array.isArray(settings)) putChannelRow(repos, channel, settings);
    else {
      const row = repos.integrations.list().find((r) => r.name === channel && r.provider === channel);
      if (row) repos.integrations.delete(row.id);
    }
  }
}

/** `config.put(doc)` of a document in the former shape (its `notifications` split as {@link putNotifications}). */
export function putConfig(repos: Repos, doc: JsonObject): void {
  const { notifications, ...rest } = doc;
  putNotifications(
    repos,
    notifications && typeof notifications === 'object' && !Array.isArray(notifications)
      ? (notifications as Record<string, unknown>)
      : {},
    rest as JsonObject,
  );
}
