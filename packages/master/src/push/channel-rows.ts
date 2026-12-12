/**
 * The built-in notification channels' settings as their integration rows hold them (Settings v2, VM-1693): once
 * `notifications.<channel>.*` is dropped, a channel's sender reads the row named like the channel (provider = the
 * channel) in the shape the senders read today, so their `config()` builders stay as they are. The inverse of
 * {@link channelRowValues} (the data migration that moves the stored settings onto the rows).
 */
import type { Repositories } from '../db/index.js';
import type { IntegrationRow } from '../db/repositories/integrations.js';
import type { NotifySettingChannel } from '../integrations/notify-channels-migration.js';

/** What each channel's sender reads (the former `notifications.<channel>` objects). */
export interface ChannelViews {
  ntfy: { server: string; topic: string | null; token_secret: string | null };
  telegram: { bot_token_secret: string | null; chat_id: string | null; controller_chat: boolean };
  discord: { secret: string | null; channel_id: string | null };
  slack: { secret: string | null; channel_id: string | null; app_token_secret: string | null };
  matrix: { homeserver: string | null; token_secret: string | null; room: string | null };
  smtp: {
    server: string | null;
    security: 'starttls' | 'tls' | 'none' | null;
    username: string | null;
    password_secret: string | null;
    from: string | null;
    to: string[];
    allow_self_signed: boolean;
  };
  webhook: { url: string | null; secret: string | null };
}

/** A channel without a row: nothing set up (the former defaults). */
export const UNSET_CHANNELS: Readonly<ChannelViews> = {
  ntfy: { server: 'https://ntfy.sh', topic: null, token_secret: null },
  telegram: { bot_token_secret: null, chat_id: null, controller_chat: false },
  discord: { secret: null, channel_id: null },
  slack: { secret: null, channel_id: null, app_token_secret: null },
  matrix: { homeserver: null, token_secret: null, room: null },
  smtp: {
    server: null,
    security: null,
    username: null,
    password_secret: null,
    from: null,
    to: [],
    allow_self_signed: false,
  },
  webhook: { url: null, secret: null },
};

const str = (v: unknown): string | null => {
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return typeof v === 'string' && v.trim() ? v.trim() : null;
};
/** Email recipients: a list, or `a, b` as the integration dialog stores them. */
const list = (v: unknown): string[] =>
  (Array.isArray(v) ? v : typeof v === 'string' ? v.split(/[,;\s]+/) : [])
    .filter((x): x is string => typeof x === 'string')
    .map((x) => x.trim())
    .filter(Boolean);

/**
 * The enabled notify row of a built-in channel: the one named like it of its provider, else the row the settings
 * migration made under a free name (`webhook-2`: the name was taken by another provider); undefined = not set up.
 */
export function channelRow<R extends Pick<IntegrationRow, 'name' | 'provider' | 'kinds' | 'enabled' | 'source'>>(
  rows: readonly R[],
  channel: NotifySettingChannel,
): R | undefined {
  const usable = rows.filter((r) => r.provider === channel && r.kinds.includes('notify') && r.enabled);
  return usable.find((r) => r.name === channel) ?? usable.find((r) => r.source === 'migrated');
}

type RowParts = Pick<IntegrationRow, 'url' | 'auth' | 'settings'>;

/** A channel's settings as its row holds them; no row = {@link UNSET_CHANNELS}. */
export function channelView<C extends NotifySettingChannel>(channel: C, row: RowParts | undefined): ChannelViews[C] {
  if (!row) return structuredClone(UNSET_CHANNELS[channel]);
  const s = row.settings;
  const secret = row.auth.method === 'none' ? null : str(row.auth.secret);
  const views: { [K in NotifySettingChannel]: () => ChannelViews[K] } = {
    ntfy: () => ({ server: str(row.url) ?? UNSET_CHANNELS.ntfy.server, topic: str(s.topic), token_secret: secret }),
    telegram: () => ({
      bot_token_secret: secret,
      chat_id: str(s.chat_id),
      controller_chat: s.controller_chat === true,
    }),
    discord: () => ({ secret, channel_id: str(s.channel_id) }),
    slack: () => ({ secret, channel_id: str(s.channel_id), app_token_secret: str(row.auth.extra.app_token) }),
    matrix: () => ({ homeserver: str(row.url), token_secret: secret, room: str(s.room) }),
    smtp: () => ({
      server: str(row.url),
      security: s.security === 'starttls' || s.security === 'tls' || s.security === 'none' ? s.security : null,
      username: row.auth.method === 'basic' ? str(row.auth.username) : null,
      password_secret: row.auth.method === 'basic' ? secret : null,
      from: str(s.from),
      to: list(s.to),
      allow_self_signed: s.allow_self_signed === true,
    }),
    webhook: () => ({ url: str(row.url), secret }),
  };
  return views[channel]() as ChannelViews[C];
}

/** A built-in channel's settings now: its row's ({@link channelRow}), else not set up. */
export function channelSettings<C extends NotifySettingChannel>(
  repos: Pick<Repositories, 'integrations'>,
  channel: C,
): ChannelViews[C] {
  return channelView(channel, channelRow(repos.integrations.list(), channel));
}
