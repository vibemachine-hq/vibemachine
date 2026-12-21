import { DEFAULT_CONFIG, NOTIFY_EVENTS, SCHEDULE_TIME_KEYS, type Integration } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import {
  BUILTIN_CHANNELS,
  channelIntegration,
  keyBytes,
  lastDelivery,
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

describe('last delivery per channel (VM-2188)', () => {
  const health = (delivery?: Integration['health']['delivery']) => ({
    state: 'ok' as const,
    error: null,
    checked_at: null,
    since: null,
    failures: 0,
    ...(delivery !== undefined ? { delivery } : {}),
  });
  const r = (name: string, provider: string, delivery?: Integration['health']['delivery']) => ({
    name,
    provider,
    kinds: ['notify'] as Integration['kinds'],
    enabled: true,
    source: 'owner' as Integration['source'],
    health: health(delivery),
  });
  const at = '2026-12-21T10:00:00.000Z';
  const col = (key: string, integration = false, off: string | null = null) => ({ key, integration, off });

  it("a channel's comes from its integration's health; never sent = none yet; loading or off = unknown", () => {
    const rows = [
      r('ntfy', 'ntfy', { at, ok: false, error: 'ntfy answered 403' }),
      r('phone', 'ntfy', { at, ok: true, error: null }),
      r('telegram', 'telegram'),
    ];
    expect(lastDelivery(col('ntfy'), rows, [])).toEqual({ state: 'failed', at, error: 'ntfy answered 403' });
    expect(lastDelivery(col('phone', true), rows, [])).toEqual({ state: 'ok', at, error: null });
    expect(lastDelivery(col('telegram'), rows, [])).toMatchObject({ state: 'none', note: 'none yet' });
    expect(lastDelivery(col('ntfy'), undefined, [])).toEqual({ state: 'unknown' });
    expect(lastDelivery(col('gone', true, 'no such integration: nothing is sent'), rows, [])).toEqual({
      state: 'unknown',
    });
  });

  it('web push: no device, a failing device, else the newest delivered push', () => {
    const dev = (label: string, last_ok_at: string | null, failures = 0, last_error: string | null = null) => ({
      label,
      last_ok_at,
      failures,
      last_error,
    });
    expect(lastDelivery(col('webpush'), [], undefined)).toEqual({ state: 'unknown' });
    expect(lastDelivery(col('webpush'), [], [])).toMatchObject({ state: 'none', note: 'no device' });
    expect(lastDelivery(col('webpush'), [], [dev('a', null)])).toMatchObject({ state: 'none', note: 'none yet' });
    expect(lastDelivery(col('webpush'), [], [dev('a', at), dev('b', '2026-12-21T11:00:00.000Z')])).toEqual({
      state: 'ok',
      at: '2026-12-21T11:00:00.000Z',
      error: null,
    });
    expect(lastDelivery(col('webpush'), [], [dev('a', at), dev('Pixel · Chrome', null, 2, '403')])).toEqual({
      state: 'failed',
      at: null,
      error: 'Pixel · Chrome: 403',
    });
  });
});

describe('other notification keys (VM-360)', () => {
  it('lists only what no card and no Schedule block edits: the digest inbox item and the watchdog (VM-1736)', () => {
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
