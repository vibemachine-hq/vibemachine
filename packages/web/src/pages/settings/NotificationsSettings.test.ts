import { NOTIFY_EVENTS } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { keyBytes, NOTIFY_LABELS } from './NotificationsSettings.js';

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
