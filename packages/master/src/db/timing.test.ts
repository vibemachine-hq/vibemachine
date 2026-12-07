// Database query timing (task VM-1136): normalized SQL, the histogram, a real temp-file database through the
// repositories (writes, reads, nested transactions counted once), a real SQLITE_BUSY from a second connection, the
// reset, the per-minute and 15-minute buckets of the statistics, and the overhead per statement.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import Database from 'better-sqlite3';
import { DEFAULT_CONFIG, DbStats, type Config } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DbStatsService } from '../dbmaint/stats.js';
import { createMasterDatabase, type MasterDatabase } from './index.js';
import { DurationHistogram, normalizeSql, QueryTiming } from './timing.js';

describe('normalized SQL and the histogram (VM-1136)', () => {
  it('replaces literals and IN lists, keeps identifiers and parameters', () => {
    expect(normalizeSql(`select "t1"."id" from "tasks" "t1" where "key" = 'VM-12' and n > 42 and x in (?, ?, ?)`)).toBe(
      'select "t1"."id" from "tasks" "t1" where "key" = ? and n > ? and x in (?…)',
    );
    expect(normalizeSql("insert into a values ('it''s', -1.5e3, x'ff')\n  limit 10")).toBe(
      'insert into a values (?…) limit ?',
    );
    expect(normalizeSql('select * from node_samples_2 where seq > ?')).toBe(
      'select * from node_samples_2 where seq > ?',
    );
    expect(normalizeSql(`select '${'x'.repeat(600)}', ${'a'.repeat(600)}`)).toHaveLength(501);
  });

  it('quantiles within a bucket (25 %), never above the max', () => {
    const h = new DurationHistogram();
    expect(h.quantile(0.95)).toBeNull();
    for (let i = 1; i <= 100; i++) h.add(i / 10);
    const p50 = h.quantile(0.5)!;
    const p95 = h.quantile(0.95)!;
    expect(p50).toBeGreaterThanOrEqual(5);
    expect(p50).toBeLessThanOrEqual(5 * 1.25);
    expect(p95).toBeGreaterThanOrEqual(9.5);
    expect(p95).toBeLessThanOrEqual(10);
    expect(h.quantile(1)).toBe(10);
    h.add(100_000);
    expect(h.quantile(1)).toBe(100_000);
  });
});

let dir: string;
let mdb: MasterDatabase;
let dbPath: string;
let clock: number;
const T0 = Date.parse('2026-12-07T10:00:00Z');

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'vibem-dbtiming-'));
  dbPath = join(dir, 'vibemachine.db');
  clock = T0;
  mdb = createMasterDatabase({ path: dbPath, clock: () => clock });
});
afterEach(async () => {
  mdb.close();
  await rm(dir, { recursive: true, force: true });
});

describe('query timing on a real database (VM-1136)', () => {
  it('times reads and write transactions through the repositories; a nested transaction counts once', () => {
    const timing = mdb.timing!;
    timing.takeWindow();
    timing.reset();
    const p = mdb.repos.projects.create({ slug: 'p', name: 'P' });
    for (let i = 0; i < 5; i++) mdb.repos.projects.get(p.id);
    mdb.transaction(() => {
      mdb.repos.projects.update(p.id, { name: 'Q' } as never);
      mdb.transaction(() => mdb.repos.projects.update(p.id, { name: 'R' } as never));
    });
    const w = timing.takeWindow();
    expect(w.read.count).toBeGreaterThanOrEqual(5);
    // The create (autocommit or its own transaction) and the outer transaction; the inner one is part of the outer.
    expect(w.write.count).toBeGreaterThanOrEqual(2);
    expect(w.write.count).toBeLessThanOrEqual(4);
    expect(w.lock_failures).toBe(0);
    expect(timing.takeWindow().write.count).toBe(0);
    const top = timing.top(50);
    expect(top.statements).toBeGreaterThan(1);
    const update = top.top.find((q) => q.kind === 'write' && /^update "projects"/.test(q.sql));
    expect(update?.hist.count).toBeGreaterThanOrEqual(2);
    expect(top.top.every((q) => !q.sql.includes("'P'") && !q.sql.includes(p.id))).toBe(true);
    // Most total time first.
    const totals = top.top.map((q) => q.hist.total);
    expect([...totals].sort((a, b) => b - a)).toEqual(totals);
    clock += 5000;
    expect(timing.reset()).toBe(new Date(clock).toISOString());
    expect(timing.top().statements).toBe(0);
  });

  it('a write that still finds the database locked after the busy wait counts as a lock failure', () => {
    mdb.sqlite.pragma('busy_timeout = 0');
    const other = new Database(dbPath);
    try {
      other.prepare('BEGIN IMMEDIATE').run();
      mdb.timing!.takeWindow();
      expect(() => mdb.repos.projects.create({ slug: 'locked', name: 'L' })).toThrow(/locked|busy/i);
      other.prepare('ROLLBACK').run();
      expect(mdb.timing!.takeWindow().lock_failures).toBeGreaterThanOrEqual(1);
    } finally {
      other.close();
    }
  });

  it('the statistics carry the last minute, the buckets and the slow statements; off without timing', () => {
    const stats = new DbStatsService({
      sqlite: mdb.sqlite,
      dbPath,
      repo: mdb.repos.dbSamples,
      config: () => DEFAULT_CONFIG as Config,
      timing: mdb.timing,
      now: () => clock,
    });
    stats.tick();
    for (let minute = 1; minute <= 2; minute++) {
      clock = T0 + minute * 60_000;
      for (let i = 0; i < 3; i++) mdb.repos.projects.create({ slug: `p${minute}-${i}`, name: 'P' });
      stats.tick();
    }
    const s = stats.get();
    expect(DbStats.parse(s)).toBeTruthy();
    expect(s.timing).toMatchObject({ lock_failures: 0 });
    expect(s.timing!.write_count).toBeGreaterThanOrEqual(3);
    expect(s.timing!.write_p95_ms).not.toBeNull();
    expect(s.timing!.write_max_ms).toBeGreaterThanOrEqual(s.timing!.write_p50_ms!);
    const [, m1, m2] = s.history.samples;
    expect(m1!.write_count).toBeGreaterThanOrEqual(3);
    expect(m2!.write_count).toBeGreaterThanOrEqual(3);
    // The 15-minute bucket holds all three minutes.
    const [q] = mdb.repos.dbSamples.list('15m', '2026-12-07T00:00:00.000Z');
    expect(q!.write_count).toBeGreaterThanOrEqual(m1!.write_count! + m2!.write_count!);
    expect(s.queries!.top.length).toBeGreaterThan(0);
    expect(s.queries!.top.length).toBeLessThanOrEqual(10);
    expect(s.queries!.top[0]).toMatchObject({ kind: expect.stringMatching(/read|write/) });
    expect(s.queries!.top.some((x) => /^insert into "projects"/.test(x.sql))).toBe(true);
    const off = createMasterDatabase({ path: ':memory:', timing: false });
    try {
      expect(off.timing).toBeUndefined();
      const offStats = new DbStatsService({
        sqlite: off.sqlite,
        dbPath: ':memory:',
        repo: off.repos.dbSamples,
        config: () => undefined,
      });
      offStats.tick();
      const r = offStats.get();
      expect(r.timing).toBeNull();
      expect(r.queries).toBeNull();
      expect(r.history.samples[0]!.write_count).toBeNull();
      expect(offStats.resetQueries()).toBeNull();
    } finally {
      off.close();
    }
  });

  it('overhead: a few microseconds per statement', () => {
    const plain = new Database(':memory:');
    const timed = new Database(':memory:');
    new QueryTiming().instrument(timed);
    const N = 20_000;
    const run = (db: Database.Database) => {
      db.exec('CREATE TABLE IF NOT EXISTS t (id INTEGER PRIMARY KEY, v TEXT)');
      db.prepare('INSERT INTO t (v) VALUES (?)').run('x');
      const stmt = db.prepare('SELECT v FROM t WHERE id = ?');
      const t0 = performance.now();
      for (let i = 0; i < N; i++) stmt.get(1);
      return (performance.now() - t0) / N;
    };
    run(plain);
    run(timed);
    const base = Math.min(run(plain), run(plain));
    const withTiming = Math.min(run(timed), run(timed));
    const overheadUs = (withTiming - base) * 1000;
    process.stderr.write(
      `db timing overhead: ${overheadUs.toFixed(2)} µs per statement (plain ${(base * 1000).toFixed(2)} µs)\n`,
    );
    expect(overheadUs).toBeLessThan(10);
    plain.close();
    timed.close();
  });
});
