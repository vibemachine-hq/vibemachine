import { DEFAULT_CONFIG, NOTIFY_EVENTS, SCHEDULE_TIME_KEYS, type Integration } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import {
  BUILTIN_CHANNELS,
  channelIntegration,
  keyBytes,
  NOTIFICATION_CARD_KEYS,
  NOTIFY_LABELS,
  withArticle,
} from './NotificationsSettings.js';

describe('notification settings (task 86)', () => {
  it('decodes the VAPID key and labels every routed event', () => {
    const raw = new Uint8Array(65).map((_, i) => (i * 7) % 256);
    const b64u = Buffer.from(raw).toString('base64url');
    expect([...keyBytes(b64u)]).toEqual([...raw]);
    for (const e of NOTIFY_EVENTS) expect(NOTIFY_LABELS[e].label).toBeTruthy();
  });
});

describe('built-in channels (VM-1693)', () => {
  it("a channel sends through the enabled notify integration named like it, else the migration's renamed one", () => {
    const r = (name: string, provider: string, over: object = {}) => ({
      name,
      provider,
      kinds: ['notify'] as Integration['kinds'],
      enabled: true,
      source: 'owner' as Integration['source'],
      ...over,
    });
    const rows = [r('webhook', 'ntfy'), r('webhook-2', 'webhook', { source: 'migrated' }), r('telegram', 'telegram')];
    expect(channelIntegration(rows, 'webhook')?.name).toBe('webhook-2');
    expect(channelIntegration(rows, 'telegram')?.name).toBe('telegram');
    expect(channelIntegration([r('telegram', 'telegram', { enabled: false })], 'telegram')).toBeUndefined();
    expect(channelIntegration([r('tg-team', 'telegram')], 'telegram')).toBeUndefined();
    expect(BUILTIN_CHANNELS.map((c) => c.name)).toEqual([
      'telegram',
      'ntfy',
      'discord',
      'slack',
      'matrix',
      'smtp',
      'webhook',
    ]);
  });
});

describe('other notification keys (VM-360)', () => {
  it('lists only what no card and no Schedule block edits: the digest inbox item, the watchdog and the weekly report (VM-1736, VM-1939)', () => {
    const leaves = (o: object, at: string): string[] =>
      Object.entries(o).flatMap(([k, v]) =>
        v && typeof v === 'object' && !Array.isArray(v) ? leaves(v as object, `${at}.${k}`) : [`${at}.${k}`],
      );
    const all = leaves(DEFAULT_CONFIG.notifications, 'notifications');
    const covered = (p: string) =>
      [...NOTIFICATION_CARD_KEYS, ...SCHEDULE_TIME_KEYS].some((k) => p === k || p.startsWith(`${k}.`));
    expect(all.filter((p) => !covered(p)).sort()).toEqual([
      'notifications.digest_inbox',
      'notifications.watchdog.after_minutes',
      'notifications.watchdog.enabled',
      'notifications.weekly_report.enabled',
      'notifications.weekly_report.summary',
    ]);
  });
});

describe('channel wording (VM-1862)', () => {
  it('picks the article by the first letter', () => {
    expect(withArticle('Email')).toBe('an Email');
    expect(withArticle('Telegram')).toBe('a Telegram');
    expect(withArticle('Slack')).toBe('a Slack');
  });
});
