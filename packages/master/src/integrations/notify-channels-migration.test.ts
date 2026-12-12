// Settings v2 (VM-1693): the stored notifications.<channel> settings move onto the channels' integration rows, which
// leave the legacy mirror; values no mirror carried (Telegram's controller chat, Slack's app token, email's
// self-signed switch) come along; a rerun once the keys are gone changes nothing.
import type { JsonObject } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createMasterDatabase, type MasterDatabase } from '../db/index.js';
import { UNKNOWN_HEALTH } from '../db/repositories/integrations.js';
import { syncLegacyIntegrations } from './legacy.js';
import { channelRowValues, migrateNotifyChannels } from './notify-channels-migration.js';

const NOTIFICATIONS: JsonObject = {
  channels: ['webpush', 'telegram', 'ntfy', 'slack'],
  telegram: { bot_token_secret: 'TELEGRAM_BOT_TOKEN', chat_id: '-1001234', controller_chat: true },
  ntfy: { topic: 'vm-alerts', token_secret: null },
  slack: { secret: 'SLACK_BOT', channel_id: 'C0123ABCDEF', app_token_secret: 'SLACK_APP' },
  smtp: {
    server: 'smtps://mail.example.com:465/',
    username: 'vm',
    password_secret: 'SMTP_PASSWORD',
    from: 'vm@example.com',
    to: ['owner@example.com'],
    allow_self_signed: true,
  },
};

describe('notification channel settings → integration rows (VM-1693)', () => {
  let db: MasterDatabase;
  beforeEach(() => {
    db = createMasterDatabase({ path: ':memory:' });
    db.repos.config.put({ notifications: NOTIFICATIONS });
  });
  afterEach(() => db.close());

  const row = (name: string) => db.repos.integrations.byName(name)!;

  it('moves every value onto the mirrored rows and detaches them; a rerun once the keys are gone is a no-op', () => {
    syncLegacyIntegrations(db);
    expect(row('telegram').migrated_key).toBe('notifications.telegram');
    expect(row('telegram').settings).toEqual({ chat_id: '-1001234' }); // the mirror never carried controller_chat
    const report = migrateNotifyChannels(db);
    expect(report.updated.sort()).toEqual(['ntfy', 'slack', 'smtp', 'telegram']);
    expect(report.created).toEqual([]);
    const tg = row('telegram');
    expect(tg).toMatchObject({
      provider: 'telegram',
      source: 'migrated',
      migrated_table: null,
      migrated_key: null,
      auth: { method: 'token', secret: 'TELEGRAM_BOT_TOKEN' },
      settings: { chat_id: '-1001234', controller_chat: true },
    });
    expect(row('ntfy')).toMatchObject({
      url: 'https://ntfy.sh',
      auth: { method: 'none' },
      settings: { topic: 'vm-alerts' },
    });
    expect(row('slack').auth).toMatchObject({ secret: 'SLACK_BOT', extra: { app_token: 'SLACK_APP' } });
    expect(row('smtp')).toMatchObject({
      url: 'smtps://mail.example.com:465',
      auth: { method: 'basic', username: 'vm', secret: 'SMTP_PASSWORD' },
      settings: { from: 'vm@example.com', to: ['owner@example.com'], allow_self_signed: true },
    });
    // The keys gone from the stored layer (the config sweep's part): nothing left to do. (The legacy mirror's notify
    // blocks go in the same change that registers this migration: they would recreate the channels' rows.)
    db.repos.config.put({ notifications: { channels: NOTIFICATIONS.channels } });
    expect(migrateNotifyChannels(db)).toEqual({ created: [], updated: [], detached: [] });
  });

  it('creates the row of a configured channel that has none (the mirror never ran, or its row was deleted)', () => {
    const report = migrateNotifyChannels(db);
    expect(report.created.sort()).toEqual(['ntfy', 'slack', 'smtp', 'telegram']);
    expect(row('telegram')).toMatchObject({ kinds: ['notify'], enabled: true, migrated_table: null });
    // A row of that name for another provider keeps its name; the channel's row gets a free one.
    db.close();
    db = createMasterDatabase({ path: ':memory:' });
    db.repos.config.put({
      notifications: { channels: ['webpush'], webhook: { url: 'https://hooks.example.com/vm', secret: 'HOOK' } },
    });
    db.repos.integrations.create({
      name: 'webhook',
      provider: 'ntfy',
      kinds: ['notify'],
      url: 'https://ntfy.example.com',
      auth: { method: 'none', username: null, secret: null, extra: {} },
      settings: { topic: 't' },
      capabilities: [],
      allowed_projects: [],
      enabled: true,
      mcp: { enabled: false },
      health: UNKNOWN_HEALTH,
      source: 'owner',
      migrated_table: null,
      migrated_key: null,
    });
    expect(migrateNotifyChannels(db).created).toEqual(['webhook-2']);
    expect(row('webhook-2')).toMatchObject({
      provider: 'webhook',
      url: 'https://hooks.example.com/vm',
      auth: { secret: 'HOOK' },
    });
    expect(row('webhook').provider).toBe('ntfy');
  });

  it('a channel that is only switched on keeps its mirrored row as it is; nothing configured makes no row', () => {
    expect(channelRowValues('discord', {}, false)).toBeNull();
    expect(channelRowValues('discord', {}, true)).toEqual({
      url: null,
      auth: { method: 'none', username: null, secret: null, extra: {} },
      settings: {},
    });
    expect(channelRowValues('smtp', { username: 'vm', server: 'smtp://m.example.com' }, false)?.auth.method).toBe(
      'none',
    );
    expect(
      channelRowValues('matrix', { homeserver: 'https://m.example.com/', room: '#vm:example.com' }, false),
    ).toEqual({
      url: 'https://m.example.com',
      auth: { method: 'none', username: null, secret: null, extra: {} },
      settings: { room: '#vm:example.com' },
    });
  });
});
