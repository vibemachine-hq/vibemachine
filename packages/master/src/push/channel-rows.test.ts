// Settings v2 (VM-1693): a channel's row read back in the shape its sender reads — the inverse of the settings
// migration (stored settings → row → the same settings), and which row stands for a channel.
import { describe, expect, it } from 'vitest';
import type { IntegrationRow } from '../db/repositories/integrations.js';
import { channelRowValues, NOTIFY_SETTING_CHANNELS } from '../integrations/notify-channels-migration.js';
import { channelRow, channelView, UNSET_CHANNELS, type ChannelViews } from './channel-rows.js';

const STORED: ChannelViews = {
  ntfy: { server: 'https://ntfy.example.com', topic: 'vm-alerts', token_secret: 'NTFY_TOKEN' },
  telegram: { bot_token_secret: 'TELEGRAM_BOT_TOKEN', chat_id: '-1001234', controller_chat: true },
  discord: { secret: 'DISCORD_HOOK', channel_id: '123456789012345678' },
  slack: { secret: 'SLACK_BOT', channel_id: 'C0123ABCDEF', app_token_secret: 'SLACK_APP' },
  matrix: { homeserver: 'https://matrix.example.com', token_secret: 'MATRIX_TOKEN', room: '#vm:example.com' },
  smtp: {
    server: 'smtps://mail.example.com:465',
    security: 'tls',
    username: 'vm',
    password_secret: 'SMTP_PASSWORD',
    from: 'vm@example.com',
    to: ['owner@example.com', 'team@example.com'],
    allow_self_signed: true,
  },
  webhook: { url: 'https://hooks.example.com/vm', secret: 'HOOK_SECRET' },
};

describe('channel rows (VM-1693)', () => {
  it.each(NOTIFY_SETTING_CHANNELS)('%s: stored settings → row → the same settings', (channel) => {
    const values = channelRowValues(channel, { ...STORED[channel] }, true)!;
    expect(channelView(channel, values)).toEqual(STORED[channel]);
  });

  it('no row reads as not set up; a row without a login reads without secrets', () => {
    expect(channelView('telegram', undefined)).toEqual(UNSET_CHANNELS.telegram);
    expect(
      channelView('ntfy', {
        url: null,
        auth: { method: 'none', username: null, secret: null, extra: {} },
        settings: {},
      }),
    ).toEqual(UNSET_CHANNELS.ntfy);
    // Values as the integration dialog stores them: a numeric chat id, recipients as text.
    expect(
      channelView('telegram', {
        url: null,
        auth: { method: 'token', username: null, secret: 'T', extra: {} },
        settings: { chat_id: 42 },
      }).chat_id,
    ).toBe('42');
    expect(
      channelView('smtp', {
        url: 'smtp://m.example.com',
        auth: { method: 'none', username: null, secret: null, extra: {} },
        settings: { to: 'a@example.com, b@example.com' },
      }).to,
    ).toEqual(['a@example.com', 'b@example.com']);
  });

  it("a channel's row: named like it and of its provider, else the migration's renamed one; disabled = none", () => {
    type Row = Pick<IntegrationRow, 'name' | 'provider' | 'kinds' | 'enabled' | 'source'>;
    const r = (name: string, provider: string, over: Partial<Row> = {}): Row => ({
      name,
      provider,
      kinds: ['notify'],
      enabled: true,
      source: 'owner',
      ...over,
    });
    const rows = [r('webhook', 'ntfy'), r('webhook-2', 'webhook', { source: 'migrated' }), r('telegram', 'telegram')];
    expect(channelRow(rows, 'webhook')).toMatchObject({ name: 'webhook-2' });
    expect(channelRow(rows, 'telegram')).toMatchObject({ name: 'telegram' });
    expect(channelRow([r('telegram', 'telegram', { enabled: false })], 'telegram')).toBeUndefined();
    expect(channelRow([r('tg-team', 'telegram')], 'telegram')).toBeUndefined();
  });
});
