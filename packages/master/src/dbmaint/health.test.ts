// Database health items (task VM-1138): thresholds over N samples in a row open one health item per check, N good
// samples resolve it, a check turned off resolves its item, unknown values count neither way; a restart (a new watch)
// resolves an item a previous master opened. Fake clock, real inbox (memory database).
import { DEFAULT_CONFIG, type Config } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { MasterDatabase } from '../db/index.js';
import { HealthItems } from '../inbox/health.js';
import { DbHealthWatch, dbHealthKey, type DbHealthValues } from './health.js';

let db: MasterDatabase;
let clock: number;
const T0 = Date.parse('2026-12-07T10:00:00Z');
beforeEach(() => {
  db = memoryDb();
  clock = T0;
});
afterEach(() => db.close());

const thresholds = (over: Partial<Config['db_health']> = {}): Config['db_health'] => ({
  ...DEFAULT_CONFIG.db_health,
  ...over,
});
const ok: DbHealthValues = { growth_mb_per_day: 10, wal_mb: 4, write_p95_ms: 2, lock_failures: 0 };
const watch = () => new DbHealthWatch({ health: new HealthItems({ repos: db.repos, now: () => clock }) });
const items = () => db.repos.inbox.list({ type: 'health' });
/** One sample a minute. */
const feed = (w: DbHealthWatch, v: Partial<DbHealthValues>, n: number, t = thresholds()) => {
  for (let i = 0; i < n; i++) {
    clock += 60_000;
    w.observe({ ...ok, ...v }, t);
  }
};

describe('DbHealthWatch (VM-1138)', () => {
  it('defaults: growth 200 MiB/day, WAL 512 MiB, write p95 100 ms, any lock failure, 5 samples', () => {
    expect(DEFAULT_CONFIG.db_health).toEqual({
      growth_mb_per_day: 200,
      wal_mb: 512,
      write_p95_ms: 100,
      lock_failures: 0,
      samples: 5,
    });
  });

  it('opens one item after N bad samples in a row and resolves it after N good ones', () => {
    const w = watch();
    feed(w, { wal_mb: 800 }, 4);
    expect(items()).toHaveLength(0);
    feed(w, { wal_mb: 800 }, 1);
    expect(items()).toHaveLength(1);
    expect(items()[0]).toMatchObject({
      status: 'open',
      dedup_key: dbHealthKey('wal'),
      title: 'Database WAL is 800 MiB (over 512 MiB)',
    });
    expect(items()[0]!.context).toContain('db_health.wal_mb');
    feed(w, { wal_mb: 900 }, 10);
    expect(items()).toHaveLength(1);
    // A blip back under resets the recovery count.
    feed(w, {}, 4);
    feed(w, { wal_mb: 900 }, 1);
    feed(w, {}, 4);
    expect(items()[0]!.status).toBe('open');
    feed(w, {}, 1);
    expect(items()[0]!.status).toBe('resolved');
    expect(items()[0]!.context).toMatch(/Recovered after .+: 4 MiB, under 512 MiB\.$/);
    // The next episode is a new item.
    feed(w, { wal_mb: 600 }, 5);
    expect(items().filter((i) => i.status === 'open')).toHaveLength(1);
  });

  it('a bad streak broken by a good sample starts over; one item per check', () => {
    const w = watch();
    feed(w, { write_p95_ms: 250, lock_failures: 3 }, 3);
    feed(w, {}, 1);
    feed(w, { write_p95_ms: 250, lock_failures: 3 }, 4);
    expect(items()).toHaveLength(0);
    feed(w, { write_p95_ms: 250, lock_failures: 3, growth_mb_per_day: 450 }, 5);
    expect(
      items()
        .map((i) => i.dedup_key)
        .sort(),
    ).toEqual([dbHealthKey('growth'), dbHealthKey('lock_failures'), dbHealthKey('write_p95')].sort());
    expect(
      items()
        .map((i) => i.title)
        .sort(),
    ).toEqual([
      'Database grows 450 MiB per day (over 200 MiB)',
      'Database lock failures: 3 per minute (over 0)',
      'Database writes are slow: p95 250 ms (over 100 ms)',
    ]);
  });

  it('unknown values (no writes, no history) count neither way', () => {
    const w = watch();
    feed(w, { write_p95_ms: 250 }, 4);
    feed(w, { write_p95_ms: null }, 10);
    feed(w, { write_p95_ms: 250 }, 1);
    expect(items()).toHaveLength(1);
    feed(w, { write_p95_ms: null }, 10);
    expect(items()[0]!.status).toBe('open');
  });

  it('uses the configured threshold and sample count; a check turned off resolves its item', () => {
    const w = watch();
    const t = thresholds({ wal_mb: 100, samples: 2 });
    feed(w, { wal_mb: 150 }, 2, t);
    expect(items()).toHaveLength(1);
    feed(w, { wal_mb: 150 }, 3, thresholds({ wal_mb: null, samples: 2 }));
    expect(items()[0]!.status).toBe('resolved');
    expect(items()[0]!.context).toContain('db_health.wal_mb turned off');
    // Invalid config (undefined): nothing changes.
    feed(w, { wal_mb: 150 }, 5, undefined as unknown as Config['db_health']);
    expect(items()).toHaveLength(1);
  });

  it('after a restart a new watch resolves the item a previous master opened', () => {
    feed(watch(), { lock_failures: 2 }, 5);
    expect(items()[0]!.status).toBe('open');
    const again = watch();
    feed(again, {}, 4);
    expect(items()[0]!.status).toBe('open');
    feed(again, {}, 1);
    expect(items()[0]!.status).toBe('resolved');
  });
});
