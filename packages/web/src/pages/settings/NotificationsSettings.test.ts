import { DEFAULT_CONFIG, NOTIFY_EVENTS } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { keyBytes, NOTIFICATION_CARD_KEYS, NOTIFY_LABELS } from './NotificationsSettings.js';

describe('notification settings (task 86)', () => {
  it('decodes the VAPID key and labels every routed event', () => {
    const raw = new Uint8Array(65).map((_, i) => (i * 7) % 256);
    const b64u = Buffer.from(raw).toString('base64url');
    expect([...keyBytes(b64u)]).toEqual([...raw]);
    for (const e of NOTIFY_EVENTS) expect(NOTIFY_LABELS[e].label).toBeTruthy();
  });
});

describe('ntfy settings (task 289)', () => {
  it('generates long random topics', async () => {
    const { randomTopic } = await import('./NotificationsSettings.js');
    const a = randomTopic();
    expect(a).toMatch(/^vibem-[a-z0-9]{14}$/);
    expect(randomTopic()).not.toBe(a);
  });
});

describe('other notification keys (VM-360)', () => {
  it('lists only what no card edits: quiet-hours bypass, digest and the watchdog', () => {
    const leaves = (o: object, at: string): string[] =>
      Object.entries(o).flatMap(([k, v]) =>
        v && typeof v === 'object' && !Array.isArray(v) ? leaves(v as object, `${at}.${k}`) : [`${at}.${k}`],
      );
    const all = leaves(DEFAULT_CONFIG.notifications, 'notifications');
    const covered = (p: string) => NOTIFICATION_CARD_KEYS.some((k) => p === k || p.startsWith(`${k}.`));
    expect(all.filter((p) => !covered(p)).sort()).toEqual([
      'notifications.digest',
      'notifications.digest_inbox',
      'notifications.urgent_bypass_quiet',
      'notifications.watchdog.after_minutes',
      'notifications.watchdog.enabled',
    ]);
  });
});
