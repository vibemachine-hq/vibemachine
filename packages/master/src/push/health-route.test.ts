// Health items push on their own (owner decision 2026-11-29, task VM-166): code-raised `health` items route like
// blocking ones (default route: web push) unless they are low urgency; a node's offline item stays with `node_offline`.
import type { EventEnvelope, InboxItem } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MasterDatabase } from '../db/index.js';
import { memoryDb } from '../../test/db.js';
import { eventOf, PushService } from './service.js';

let db: MasterDatabase;
beforeEach(() => (db = memoryDb()));
afterEach(() => db.close());

const created = (item: Partial<InboxItem>): EventEnvelope => ({
  seq: 1,
  ts: new Date().toISOString(),
  type: 'inbox.created',
  data: { id: 'i1', title: 'x', context: '', options: [], blocking: false, ...item } as unknown as InboxItem,
});

describe('push routes of health items (VM-166)', () => {
  it('normal and urgent health items are blocking pushes, low ones questions, node offline none', () => {
    const push = new PushService({
      repos: db.repos,
      vault: { get: () => ({}), reveal: () => '', put: () => ({}) },
    } as never);
    const kind = (item: Partial<InboxItem>) => push.payloadFor(eventOf(created(item)))?.kind ?? null;
    expect(kind({ type: 'health', urgency: 'normal', dedup_key: 'disk-full:n1' })).toBe('inbox_blocking');
    expect(kind({ type: 'health', urgency: 'urgent', dedup_key: 'account:a1' })).toBe('inbox_blocking');
    expect(kind({ type: 'health', urgency: 'low', dedup_key: 'tool-update:claude@2.0.0@n1' })).toBe('inbox_question');
    expect(kind({ type: 'health', urgency: 'urgent', dedup_key: 'doctor:node.connection@n1' })).toBeNull();
    expect(kind({ type: 'question', urgency: 'normal' })).toBe('inbox_question');
  });
});
