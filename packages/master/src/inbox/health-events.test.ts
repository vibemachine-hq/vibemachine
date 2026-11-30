// Event-driven health items (task VM-165): a node going offline raises its health item at once, by code — no run,
// controller or provider involved — under the self-test's key; coming back resolves it.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/bus.js';
import { HealthEvents, nodeOfflineKey } from './health-events.js';

let db: MasterDatabase;
let events: EventBus;
beforeEach(() => {
  db = memoryDb();
  events = new EventBus({ repos: db.repos, transaction: db.transaction });
});
afterEach(() => db.close());

const status = (s: string) => ({ type: 'node.status', data: { node_id: 'N1', name: 'pi5', status: s } });

describe('HealthEvents (task VM-165)', () => {
  it('node offline: one urgent item at once; back: resolved; nothing else is started', () => {
    const h = new HealthEvents({ repos: db.repos, events });
    const item = h.onEvent(status('unreachable'));
    expect(item).toMatchObject({
      type: 'health',
      urgency: 'urgent',
      title: 'Node pi5 is offline',
      dedup_key: nodeOfflineKey('N1'),
      node_id: 'N1',
      created_by: 'system',
    });
    expect(h.onEvent(status('unreachable'))!.id).toBe(item!.id); // no duplicate
    expect(db.repos.inbox.list({ status: 'open' })).toHaveLength(1);
    const done = h.onEvent(status('ready'));
    expect(done).toMatchObject({ id: item!.id, status: 'resolved' });
    expect(done!.context).toMatch(/Recovered after .*: pi5 is back\./);
    expect(db.repos.runs.list()).toEqual([]);
    expect(db.repos.events.list({ type: 'inbox.created' })).toHaveLength(1);
  });

  it('ignores other events and other statuses without an open item', () => {
    const h = new HealthEvents({ repos: db.repos, events });
    expect(h.onEvent({ type: 'run.ended', data: {} })).toBeNull();
    expect(h.onEvent(status('ready'))).toBeNull();
    expect(db.repos.inbox.list()).toEqual([]);
  });
});
