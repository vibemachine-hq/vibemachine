// Health items (task VM-125): one open item per key, kept in the database (a new helper instance — a restart — sees
// it), resolved with "recovered after <duration>"; a new failure after recovery is a new episode.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { MasterDatabase } from '../db/index.js';
import { durationText, HealthItems } from './health.js';

let db: MasterDatabase;
beforeEach(() => {
  db = memoryDb();
});
afterEach(() => db.close());

describe('HealthItems', () => {
  it('dedups by key across instances, resolves with the duration, starts a new episode afterwards', () => {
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
    expect(resolved!.context).toMatch(/Recovered after 3 h 12 min: Docker runs\.$/);
    expect(new HealthItems({ repos: db.repos }).resolve('doctor:node.runtime@N1')).toBeNull();
    expect(raise().created).toBe(true);
    expect(db.repos.inbox.list({ type: 'health' })).toHaveLength(2);
  });

  it('durationText', () => {
    expect(durationText(10_000)).toBe('1 min');
    expect(durationText(59 * 60_000)).toBe('59 min');
    expect(durationText(2 * 3_600_000)).toBe('2 h');
    expect(durationText(3 * 86_400_000)).toBe('3 days');
  });
});
