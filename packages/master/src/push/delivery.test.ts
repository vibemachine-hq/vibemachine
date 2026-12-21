// Each send through a channel reports its result (VM-2188): the app stores it on the channel's integration, where a
// failed send counts as a failed health check. Web push keeps its own per-device record.
import type { EventEnvelope, InboxItem } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { MasterDatabase } from '../db/index.js';
import { PushService } from './service.js';

let db: MasterDatabase;
beforeEach(() => {
  db = memoryDb();
  db.repos.config.put({ notifications: { routes: { inbox_blocking: ['ntfy', 'telegram', 'phone'] } } });
});
afterEach(() => db.close());

const urgent: EventEnvelope = {
  seq: 1,
  ts: '2026-12-21T10:00:00.000Z',
  type: 'inbox.created',
  data: {
    id: 'i1',
    title: 'Blocked',
    context: '',
    options: [],
    type: 'question',
    urgency: 'urgent',
    blocking: true,
  } as unknown as InboxItem,
};

const settle = () => new Promise((r) => setImmediate(r));

describe('delivery results of channels (VM-2188)', () => {
  it('reports a failed and a delivered send per channel, an added integration by its name', async () => {
    const reports: [string, { ok: boolean; error?: string }][] = [];
    const errors: unknown[] = [];
    const push = new PushService({
      repos: db.repos,
      vault: { get: () => ({}), reveal: () => '', put: () => ({}) },
      onError: (err) => errors.push(err),
      onDelivery: (channel, outcome) => reports.push([channel, outcome]),
    });
    push.ntfy = {
      configured: () => ({}),
      send: () => Promise.reject(new Error('ntfy answered 403 forbidden')),
    } as never;
    push.telegram = { configured: () => ({}), send: () => Promise.resolve() } as never;
    push.integrations = { configured: () => true, send: () => Promise.resolve() } as never;
    await push.onEvent(urgent);
    await settle();
    expect(reports).toEqual(
      expect.arrayContaining([
        ['ntfy', { ok: false, error: 'ntfy answered 403 forbidden' }],
        ['telegram', { ok: true }],
        ['phone', { ok: true }],
      ]),
    );
    expect(reports).toHaveLength(3);
    // The failure is still logged.
    expect(errors).toHaveLength(1);
  });

  it('a throwing delivery hook is logged, never breaks the send', async () => {
    const errors: unknown[] = [];
    const push = new PushService({
      repos: db.repos,
      vault: { get: () => ({}), reveal: () => '', put: () => ({}) },
      onError: (err) => errors.push(err),
      onDelivery: () => {
        throw new Error('db closed');
      },
    });
    push.telegram = { configured: () => ({}), send: () => Promise.resolve() } as never;
    await push.onEvent(urgent);
    await settle();
    expect(errors.map((e) => (e as Error).message)).toEqual(['db closed']);
    push.noteDelivery('telegram', { ok: false, error: null });
    expect(errors).toHaveLength(2);
  });
});
