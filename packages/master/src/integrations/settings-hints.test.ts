// A wrong provider setting is refused with a sentence that says what is allowed (VM-2991; ntfy: VM-2630).
import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import { DiscordIntegrationAdapter } from './notify-discord.js';
import { MatrixIntegrationAdapter } from './notify-matrix.js';
import { SlackIntegrationAdapter } from './notify-slack.js';
import { SmtpIntegrationAdapter } from './notify-smtp.js';
import { TelegramIntegrationAdapter } from './notify-telegram.js';
import { VaultIntegrationAdapter } from './secrets-vault.js';

const adapters: Record<string, { settingsSchema: z.ZodType }> = {
  slack: new SlackIntegrationAdapter(),
  discord: new DiscordIntegrationAdapter(),
  matrix: new MatrixIntegrationAdapter(),
  smtp: new SmtpIntegrationAdapter(),
  telegram: new TelegramIntegrationAdapter(),
  vault: new VaultIntegrationAdapter(),
};
const messages = (provider: string, settings: Record<string, unknown>) =>
  adapters[provider]!.settingsSchema.safeParse(settings).error?.issues.map((i) => i.message) ?? [];

describe('wrong provider settings', () => {
  it.each<[string, string, unknown[], RegExp]>([
    ['slack', 'channel_id', ['#general', 'c0123abcdef', 7], /^Use the channel id, not its name: .*C0123ABCDEF$/],
    ['discord', 'channel_id', ['general', '12', 1.5, true], /^Use the channel id, not its name: 5 to 25 digits/],
    ['discord', 'webhook_id', ['https://discord.com/x', {}], /^Use the number in the webhook URL: 5 to 25 digits/],
    ['matrix', 'room', ['general', '#my room:example.com', 7], /^Use a room id such as !id:example.com or an alias/],
    ['smtp', 'from', ['me', 'Me <me@example.com>', 7], /^Use one email address without a name/],
    ['smtp', 'to', ['me', 'me@example.com, team', ['me'], [7], 7], /^Use email addresses without names/],
    ['telegram', 'chat_id', ['1'.repeat(65), 1.5, true], /^Use the chat id, at most 64 characters/],
    ['vault', 'namespace', ['/admin', 'my team', 7], /^Only letters, digits, _, \. and - are allowed, with \//],
    ['vault', 'approle_mount', ['auth/approle', 'a b', 7], /^Only letters, digits and .* are allowed, without \/$/],
  ])('%s %s is refused with a sentence', (provider, key, bad, sentence) => {
    for (const value of bad) {
      const got = messages(provider, { [key]: value });
      expect(got, JSON.stringify(value)).toHaveLength(1);
      expect(got[0]).toMatch(sentence);
    }
  });

  it.each<[string, Record<string, unknown>]>([
    ['slack', { channel_id: 'C0123ABCDEF' }],
    ['discord', { channel_id: '123456789012345678', webhook_id: 12345678 }],
    ['matrix', { room: '#vibemachine:example.com' }],
    ['matrix', { room: '!abc:example.com:8448' }],
    ['smtp', { from: 'vm@example.com', to: 'me@example.com, team@example.com; ops@example.com' }],
    ['smtp', { to: ['me@example.com'] }],
    ['telegram', { chat_id: -1001234567890 }],
    ['telegram', { chat_id: '@mychannel' }],
    ['vault', { namespace: 'admin/team/', approle_mount: 'approle' }],
    ['smtp', {}],
  ])('%s takes %j', (provider, settings) => {
    expect(messages(provider, settings)).toEqual([]);
  });
});
