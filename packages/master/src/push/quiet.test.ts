/**
 * Quiet hours and the morning digest (task 87), time-mocked: non-urgent notifications are held during the quiet hours
 * and go out as one digest at the digest time; urgent ones bypass when `urgent_bypass_quiet` is on.
 */
import { createECDH, randomBytes } from 'node:crypto';
import type { EventEnvelope, InboxItem } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MasterDatabase } from '../db/index.js';
import { memoryDb } from '../../test/db.js';
import { digestPayload, PushService } from './service.js';
import { generateVapidKeys, type PushTransport } from './webpush.js';

let db: MasterDatabase;
let t: number;
let sent: string[];

const keys = () => {
  const e = createECDH('prime256v1');
  e.generateKeys();
  return { p256dh: e.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') };
};

beforeEach(() => {
  db = memoryDb();
  sent = [];
  db.repos.config.put({
    schedule: { timezone: 'UTC', quiet_hours: '23:00-08:00' },
    notifications: { digest: '08:30', routes: { inbox_question: ['webpush'] } },
  });
  db.repos.pushSubscriptions.create({ endpoint: 'https://push.example/1', keys: keys() });
});
afterEach(() => db.close());

function service() {
  const vapid = generateVapidKeys();
  const transport: PushTransport = {
    post: async (_url, headers) => {
      sent.push(headers.topic ?? '');
      return { status: 201 };
    },
  };
  const vault = { get: () => ({}), reveal: () => JSON.stringify(vapid), put: () => ({}) };
  return new PushService({ repos: db.repos, vault, transport, now: () => t });
}

const item = (id: string, urgency: 'normal' | 'urgent', blocking = false): EventEnvelope => ({
  seq: 1,
  ts: new Date(t).toISOString(),
  type: 'inbox.created',
  data: {
    id,
    title: `Item ${id}`,
    context: '',
    options: [],
    type: 'question',
    urgency,
    blocking,
  } as unknown as InboxItem,
});

describe('quiet hours and digest (task 87)', () => {
  it('holds non-urgent pushes at night, lets urgent ones through, sends one digest at 08:30', async () => {
    const push = service();
    t = Date.parse('2026-11-28T23:30:00Z');
    expect(await push.onEvent(item('A', 'normal'))).toBeNull();
    expect(await push.onEvent(item('B', 'normal', true))).toBeNull();
    expect(sent).toEqual([]);
    expect(await push.onEvent(item('C', 'urgent'))).toMatchObject({ sent: 1 });
    expect(sent).toEqual(['inbox-C']);
    expect(db.repos.pushHeld.list()).toHaveLength(2);
    // Still quiet at 07:59; after quiet hours but before the digest time nothing goes either.
    t = Date.parse('2026-11-29T07:59:00Z');
    expect(await push.tick()).toBeNull();
    t = Date.parse('2026-11-29T08:10:00Z');
    expect(await push.tick()).toBeNull();
    // Daytime pushes go out at once.
    expect(await push.onEvent(item('D', 'normal'))).toMatchObject({ sent: 1 });
    t = Date.parse('2026-11-29T08:30:00Z');
    expect(await push.tick()).toMatchObject({ sent: 1 });
    expect(sent).toEqual(['inbox-C', 'inbox-D', 'vibem-digest']);
    expect(db.repos.pushHeld.list()).toEqual([]);
    expect(await push.tick()).toBeNull();
  });

  it('without the urgent bypass even urgent items wait; no digest time = at the end of quiet hours', async () => {
    db.repos.config.put({
      schedule: { timezone: 'UTC', quiet_hours: '23:00-08:00' },
      notifications: { digest: null, urgent_bypass_quiet: false, routes: { inbox_question: ['webpush'] } },
    });
    const push = service();
    t = Date.parse('2026-11-28T23:30:00Z');
    await push.onEvent(item('A', 'urgent'));
    expect(sent).toEqual([]);
    t = Date.parse('2026-11-29T08:00:00Z');
    expect(await push.tick()).toMatchObject({ sent: 1 });
  });

  it('a digest time inside the quiet hours goes out when they end', async () => {
    db.repos.config.put({
      schedule: { timezone: 'UTC', quiet_hours: '22:00-07:00' },
      notifications: { digest: '23:00', routes: { inbox_question: ['webpush'] } },
    });
    const push = service();
    t = Date.parse('2026-11-28T22:30:00Z');
    await push.onEvent(item('A', 'normal'));
    t = Date.parse('2026-11-29T07:00:00Z');
    expect(await push.tick()).toMatchObject({ sent: 1 });
  });

  it('routes to Telegram too: an urgent item at night goes there at once (task 88)', async () => {
    db.repos.config.put({
      schedule: { timezone: 'UTC', quiet_hours: '23:00-08:00' },
      notifications: { channels: ['webpush', 'telegram'], routes: { inbox_blocking: ['webpush', 'telegram'] } },
    });
    const push = service();
    const tg: { title: string; item?: string }[] = [];
    push.telegram = {
      configured: () => ({ token: 't', chatId: '1', uiUrl: null }),
      send: async (p: { title: string }, item?: { id: string }) =>
        void tg.push({ title: p.title, ...(item ? { item: item.id } : {}) }),
    } as never;
    t = Date.parse('2026-11-28T23:30:00Z');
    await push.onEvent(item('U', 'urgent'));
    await push.onEvent(item('N', 'normal', true));
    expect(tg).toEqual([{ title: 'Item U', item: 'U' }]);
    t = Date.parse('2026-11-29T08:30:00Z');
    await push.tick();
    expect(tg.map((x) => x.title)).toEqual(['Item U', 'While you were away: 1 notification']);
  });

  it('the digest names the first items and links to the inbox', () => {
    const held = ['a', 'b', 'c', 'd', 'e', 'f'].map((x) => ({
      kind: 'inbox_question',
      title: x,
      url: `/inbox?item=${x}`,
    }));
    const p = digestPayload(held);
    expect(p.title).toBe('While you were away: 6 notifications');
    expect(p.body.split('\n')).toEqual(['• a', '• b', '• c', '• d', '… and 2 more']);
    expect(p.url).toBe('/inbox');
    expect(digestPayload([{ kind: 'run_failed', title: 'x', url: '/projects/a/runs/1' }]).url).toBe(
      '/projects/a/runs/1',
    );
  });
});
