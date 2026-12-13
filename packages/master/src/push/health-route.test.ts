// Health items push on their own (owner decision 2026-11-29, tasks VM-166/VM-145): code-raised `health` items have
// their own route `notifications.routes.health` (default: web push) unless they are low urgency; a node's offline item
// stays with `node_offline`. Quiet hours hold normal ones for the digest; urgent ones bypass with `urgent_bypass_quiet`.
import { createECDH, randomBytes } from 'node:crypto';
import type { EventEnvelope, InboxItem } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MasterDatabase } from '../db/index.js';
import { memoryDb } from '../../test/db.js';
import { eventOf, PushService } from './service.js';
import { generateVapidKeys, type PushTransport } from './webpush.js';

let db: MasterDatabase;
beforeEach(() => (db = memoryDb()));
afterEach(() => db.close());

const created = (item: Partial<InboxItem>): EventEnvelope => ({
  seq: 1,
  ts: new Date().toISOString(),
  type: 'inbox.created',
  data: { id: 'i1', title: 'x', context: '', options: [], blocking: false, ...item } as unknown as InboxItem,
});

const keys = () => {
  const e = createECDH('prime256v1');
  e.generateKeys();
  return { p256dh: e.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') };
};

/** A push service with one device, sending at `at` (UTC), recording the topics it pushed. */
function sending(at: string) {
  const sent: string[] = [];
  const vapid = generateVapidKeys();
  const transport: PushTransport = {
    post: async (_url, headers) => {
      sent.push(headers.topic ?? '');
      return { status: 201 };
    },
  };
  db.repos.pushSubscriptions.create({ endpoint: 'https://push.example/1', keys: keys() });
  const vault = { get: () => ({}), reveal: () => JSON.stringify(vapid), put: () => ({}) };
  const push = new PushService({ repos: db.repos, vault, transport, now: () => Date.parse(at) } as never);
  return { push, sent };
}

describe('push routes of health items (VM-166, VM-145)', () => {
  it('normal and urgent health items use the health route, low ones questions, node offline none', () => {
    const push = new PushService({
      repos: db.repos,
      vault: { get: () => ({}), reveal: () => '', put: () => ({}) },
    } as never);
    const kind = (item: Partial<InboxItem>) => push.payloadFor(eventOf(created(item)))?.kind ?? null;
    expect(kind({ type: 'health', urgency: 'normal', dedup_key: 'disk-full:n1' })).toBe('health');
    expect(kind({ type: 'health', urgency: 'urgent', dedup_key: 'account:a1' })).toBe('health');
    expect(kind({ type: 'health', urgency: 'low', dedup_key: 'tool-update:claude@2.0.0@n1' })).toBe('inbox_question');
    expect(kind({ type: 'health', urgency: 'urgent', dedup_key: 'doctor:node.connection@n1' })).toBeNull();
    expect(kind({ type: 'question', urgency: 'normal' })).toBe('inbox_question');
    expect(kind({ type: 'question', urgency: 'urgent' })).toBe('inbox_blocking');
    // An owner check the controller does (VM-1761) pushes only once it is handed back.
    expect(kind({ type: 'owner_task', urgency: 'normal', handled_by: 'controller:p1' })).toBeNull();
    expect(kind({ type: 'owner_task', urgency: 'normal', handled_by: null })).toBe('inbox_question');
    // Urgent health pushes are high priority, normal ones normal.
    const urgent = push.payloadFor(eventOf(created({ type: 'health', urgency: 'urgent', dedup_key: 'doctor:db' })));
    expect(urgent?.urgent).toBe(true);
    expect(urgent?.payload.urgency).toBe('high');
  });

  it('the default health route pushes; quiet hours hold normal items and urgent ones bypass', async () => {
    db.repos.config.put({ schedule: { timezone: 'UTC', quiet_hours: '23:00-08:00' } });
    const { push, sent } = sending('2026-11-30T02:00:00Z');
    await push.onEvent(created({ id: 'n', type: 'health', urgency: 'normal', dedup_key: 'doctor:disk' }));
    await push.onEvent(created({ id: 'u', type: 'health', urgency: 'urgent', dedup_key: 'doctor:db' }));
    expect(sent).toEqual(['inbox-u']);
    expect(db.repos.pushHeld.list().map((h) => h.kind)).toEqual(['health']);
  });

  it('without the urgent bypass urgent health items wait for the digest too', async () => {
    db.repos.config.put({
      schedule: { timezone: 'UTC', quiet_hours: '23:00-08:00' },
      notifications: { urgent_bypass_quiet: false },
    });
    const { push, sent } = sending('2026-11-30T02:00:00Z');
    await push.onEvent(created({ id: 'u', type: 'health', urgency: 'urgent', dedup_key: 'doctor:db' }));
    expect(sent).toEqual([]);
    expect(db.repos.pushHeld.list()).toHaveLength(1);
  });

  it('an empty health route keeps health items in the UI only, other inbox routes untouched', async () => {
    db.repos.config.put({ schedule: { quiet_hours: null }, notifications: { routes: { health: [] } } });
    const { push, sent } = sending('2026-11-30T12:00:00Z');
    await push.onEvent(created({ id: 'h', type: 'health', urgency: 'urgent', dedup_key: 'doctor:db' }));
    await push.onEvent(created({ id: 'q', type: 'question', urgency: 'urgent' }));
    expect(sent).toEqual(['inbox-q']);
  });
});
