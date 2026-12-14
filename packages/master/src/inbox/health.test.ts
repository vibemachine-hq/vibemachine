// Health items (task VM-125): one open item per key, kept in the database (a new helper instance — a restart — sees
// it), resolved with "recovered after <duration>"; a new failure after recovery reopens the same item (VM-1619, one
// live status per cause VM-1760).
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { MasterDatabase } from '../db/index.js';
import { healthEpisode, hideMarkers } from '@vibem/shared';
import { durationText, HEALTH_REOPEN_COOLDOWN_MS, HEALTH_SEEN_EVERY_MS, HealthItems } from './health.js';

let db: MasterDatabase;
beforeEach(() => {
  db = memoryDb();
});
afterEach(() => db.close());

describe('HealthItems', () => {
  it('dedups by key across instances, resolves with the duration; after a quiet cool-down the same item reopens and notifies (VM-1760)', () => {
    const raise = () =>
      new HealthItems({ repos: db.repos }).raise({
        key: 'doctor:node.runtime@N1',
        title: 'Docker down on pi',
        context: 'docker_ok false',
        urgency: 'urgent',
      });
    const first = raise();
    expect(first.created).toBe(true);
    expect(first.item).toMatchObject({ type: 'health', urgency: 'urgent', status: 'open', created_by: 'system' });
    expect(raise()).toMatchObject({ created: false, item: { id: first.item.id } });
    const later = Date.parse(first.item.created_at) + 3 * 3_600_000 + 12 * 60_000;
    const resolved = new HealthItems({ repos: db.repos, now: () => later }).resolve(
      'doctor:node.runtime@N1',
      'Docker runs',
    );
    expect(resolved).toMatchObject({ status: 'resolved' });
    expect(hideMarkers(resolved!.context)).toMatch(/Recovered after 3 h 12 min: Docker runs\.$/);
    expect(new HealthItems({ repos: db.repos, now: () => later }).resolve('doctor:node.runtime@N1')).toBeNull();
    // After a quiet cool-down the cause keeps its item (VM-1760): reopened with the counter, announced like an opening.
    const quiet = later + HEALTH_REOPEN_COOLDOWN_MS;
    const published: { type: string }[] = [];
    const back = new HealthItems({
      repos: db.repos,
      now: () => quiet,
      events: { publish: (e) => (published.push(e), e as never) },
    }).raise({ key: 'doctor:node.runtime@N1', title: 'Docker down on pi', context: 'docker_ok false' });
    expect(back).toMatchObject({ created: false, reopened: true, item: { id: first.item.id, status: 'open' } });
    expect(back.item.title).toBe('Docker down on pi (2×)');
    expect(published.map((e) => e.type)).toEqual(['inbox.updated', 'inbox.created']);
    expect(db.repos.inbox.list({ type: 'health' })).toHaveLength(1);
  });

  it('a check that comes back within the cool-down reopens its item with a counter and notifies nobody (VM-1619)', () => {
    let now = Date.parse('2026-12-04T08:00:00Z');
    db.close();
    db = memoryDb(now); // created_at on the same clock
    const published: { type: string }[] = [];
    const h = new HealthItems({
      repos: db.repos,
      now: () => now,
      events: { publish: (e) => (published.push(e), e as never) },
    });
    const key = 'node-agent-memory:N1';
    const raise = (pct: number) =>
      h.raise({ key, title: 'Node master: the node agent is near its memory limit', context: `at ${pct}%` });
    const first = raise(86);
    expect(first.created).toBe(true);
    now += 5 * 60_000;
    h.resolve(key, 'back to 60%');
    now += 20 * 60_000;
    const again = raise(91);
    expect(again).toMatchObject({ created: false, reopened: true, item: { id: first.item.id, status: 'open' } });
    expect(again.item.title).toBe('Node master: the node agent is near its memory limit (2×)');
    const text = hideMarkers(again.item.context);
    expect(text).toContain('at 91%');
    expect(text).not.toContain('at 86%');
    expect(text).toMatch(/Came back 2× since 2026-12-04T08:00:0\d\.\d{3}Z; one item for this cause\.$/);
    expect(healthEpisode(again.item)).toMatchObject({
      count: 2,
      resolved: null,
      last_seen: new Date(now).toISOString(),
    });
    expect(published.map((e) => e.type)).toEqual(['inbox.created', 'inbox.resolved', 'inbox.updated']);
    // Recovery counts from the reopen, not from the first occurrence.
    now += 10 * 60_000;
    expect(hideMarkers(h.resolve(key)!.context)).toMatch(/Recovered after 10 min\.$/);
    now += 60_000;
    expect(raise(88).item.title).toMatch(/\(3×\)$/);
    expect(db.repos.inbox.list({ type: 'health' })).toHaveLength(1);
  });

  it('one-shot reports and items closed by hand are never reopened', () => {
    let now = Date.parse('2026-12-04T08:00:00Z');
    const h = new HealthItems({ repos: db.repos, now: () => now });
    const one = h.raise({ key: 'guard:R1', title: 'Run stopped', context: 'x', oneShot: true }).item;
    db.repos.inbox.update(one.id, { status: 'resolved' });
    now += 60_000;
    expect(h.raise({ key: 'guard:R1', title: 'Run stopped', context: 'x', oneShot: true }).created).toBe(true);
    const manual = h.raise({ key: 'k', title: 't', context: 'c' }).item;
    db.repos.inbox.update(manual.id, { status: 'resolved' });
    expect(h.raise({ key: 'k', title: 't', context: 'c' }).created).toBe(true);
  });

  it('replay of 2026-12-03..05: 95 flaps of one check in three days are one item; limit waits one all day', () => {
    let now = 0;
    const h = new HealthItems({ repos: db.repos, now: () => now });
    const key = 'node-agent-memory:N1';
    // Each day a burst from 08:00: open for a minute ("Recovered after 1 min"), back 8 min later.
    for (const [day, flaps] of [
      ['2026-12-03', 19],
      ['2026-12-04', 60],
      ['2026-12-05', 16],
    ] as const) {
      now = Date.parse(`${day}T08:00:00Z`);
      for (let i = 0; i < flaps; i++) {
        h.raise({ key, title: 'Node master: the node agent is near its memory limit', context: `flap ${i}` });
        now += 60_000;
        h.resolve(key);
        now += 8 * 60_000;
      }
    }
    const items = db.repos.inbox.list({ type: 'health' });
    expect(items.map((i) => i.title)).toEqual(['Node master: the node agent is near its memory limit (95×)']);
    // A provider's 5 h limit windows: limited 3 h, through for 2 h, limited again — one item all day.
    now = Date.parse('2026-12-06T00:00:00Z');
    for (let i = 0; i < 5; i++) {
      h.raise({ key: 'limit-wait:P1:claude', title: 'Runs of X wait for claude usage limits', context: 'wait' });
      now += 3 * 3_600_000;
      h.resolve('limit-wait:P1:claude');
      now += 2 * 3_600_000;
    }
    expect(db.repos.inbox.list({ type: 'health' }).filter((i) => i.dedup_key === 'limit-wait:P1:claude')).toHaveLength(
      1,
    );
  });

  it('a repeat while open refreshes the facts and last seen quietly; a higher urgency escalates and notifies once (VM-1760)', () => {
    let now = Date.parse('2026-12-04T08:00:00Z');
    db.close();
    db = memoryDb(now);
    const published: { type: string }[] = [];
    const h = new HealthItems({
      repos: db.repos,
      now: () => now,
      events: { publish: (e) => (published.push(e), e as never) },
    });
    const raise = (context: string, urgency?: 'low' | 'normal' | 'urgent') =>
      h.raise({ key: 'crash-loop:P1', title: 'Runs of shop keep failing', context, ...(urgency ? { urgency } : {}) });
    const first = raise('runs R1 R2 R3 failed', 'normal').item;
    expect(published.map((e) => e.type)).toEqual(['inbox.created']);
    // Same facts again at once: nothing written, nobody told.
    now += 60_000;
    expect(raise('runs R1 R2 R3 failed', 'normal').item.context).toBe(first.context);
    // New facts: written with the last-seen time, the UI hears it, nobody is notified.
    now += 60_000;
    const newer = raise('runs R2 R3 R4 failed', 'normal');
    expect(newer).toMatchObject({ created: false, item: { id: first.id, urgency: 'normal' } });
    expect(hideMarkers(newer.item.context)).toBe('runs R2 R3 R4 failed');
    expect(healthEpisode(newer.item)).toMatchObject({ count: 1, last_seen: new Date(now).toISOString() });
    expect(published.map((e) => e.type)).toEqual(['inbox.created', 'inbox.updated']);
    // Same facts after a while: only the last-seen time moves.
    now += HEALTH_SEEN_EVERY_MS;
    expect(healthEpisode(raise('runs R2 R3 R4 failed', 'normal').item).last_seen).toBe(new Date(now).toISOString());
    // Escalation: urgency rises, announced once; a lower urgency never lowers it.
    published.length = 0;
    const urgent = raise('runs R2 R3 R4 failed', 'urgent');
    expect(urgent).toMatchObject({ escalated: true, item: { urgency: 'urgent' } });
    expect(published.map((e) => e.type)).toEqual(['inbox.updated', 'inbox.created']);
    published.length = 0;
    expect(raise('runs R2 R3 R4 failed', 'urgent').escalated).toBeUndefined();
    expect(raise('runs R2 R3 R4 failed', 'low').item.urgency).toBe('urgent');
    expect(published).toEqual([]);
    expect(db.repos.inbox.list({ type: 'health' })).toHaveLength(1);
  });

  it('durationText', () => {
    expect(durationText(10_000)).toBe('1 min');
    expect(durationText(59 * 60_000)).toBe('59 min');
    expect(durationText(2 * 3_600_000)).toBe('2 h');
    expect(durationText(3 * 86_400_000)).toBe('3 days');
  });
});
