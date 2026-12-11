// Database statistics (task VM-1135): a real temp-file database in WAL mode with the master's migrations; sizes from
// dbstat and from row counts, growth per day over a fake clock, the unbounded tables with their retention, the 15-minute
// table cadence, gc, and the cost of a sample.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CONFIG, DbStats, type Config } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createMasterDatabase, type MasterDatabase } from '../db/index.js';
import type { DbHealthValues, DbHealthWatch } from './health.js';
import { DB_STATS_TOP, DbStatsService } from './stats.js';

let dir: string;
let mdb: MasterDatabase;
let dbPath: string;
let clock: number;
const T0 = Date.parse('2026-12-07T10:00:00Z');

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'vibem-dbstats-'));
  dbPath = join(dir, 'vibemachine.db');
  mdb = createMasterDatabase({ path: dbPath });
  clock = T0;
});
afterEach(async () => {
  mdb.close();
  await rm(dir, { recursive: true, force: true });
});

function service(extra: { noDbstat?: boolean; config?: Config | undefined; watch?: DbHealthWatch } = {}) {
  return new DbStatsService({
    sqlite: mdb.sqlite,
    dbPath,
    repo: mdb.repos.dbSamples,
    config: () => ('config' in extra ? extra.config : (DEFAULT_CONFIG as Config)),
    now: () => clock,
    ...(extra.noDbstat ? { noDbstat: true } : {}),
    ...(extra.watch ? { watch: extra.watch } : {}),
  });
}

let seq = 0;
const addEvents = (n: number) => {
  const insert = mdb.sqlite.prepare(
    "INSERT INTO events (id, ts, type, actor, data) VALUES (?, ?, 'task.updated', 'owner', ?)",
  );
  mdb.sqlite.transaction(() => {
    for (let i = 0; i < n; i++)
      insert.run(`e${seq++}`, new Date(clock).toISOString(), JSON.stringify({ pad: 'x'.repeat(200), i }));
  })();
};

const events = (s: DbStats) => s.tables.find((t) => t.name === 'events');

describe('database statistics (VM-1135)', () => {
  it('reports file, WAL and pages of a real database and the tables by size from dbstat', () => {
    addEvents(500);
    const s = service();
    s.tick();
    const stats = s.get();
    expect(DbStats.parse(stats)).toBeTruthy();
    expect(stats.file).toBe('vibemachine.db');
    expect(stats.journal_mode).toBe('wal');
    expect(stats.file_bytes).toBeGreaterThan(0);
    expect(stats.wal_bytes).toBeGreaterThan(0);
    expect(stats.page_count * stats.page_size).toBeGreaterThan(0);
    expect(stats.sizes_from).toBe('dbstat');
    expect(stats.table_count).toBeGreaterThan(50);
    expect(stats.tables).toHaveLength(DB_STATS_TOP);
    expect(stats.tables[0]).toMatchObject({ name: 'events', rows: 500 });
    expect(stats.tables[0]!.bytes).toBeGreaterThan(100_000);
    // Biggest first.
    const sizes = stats.tables.map((t) => t.bytes ?? 0);
    expect([...sizes].sort((a, b) => b - a)).toEqual(sizes);
    expect(stats.history).toMatchObject({ range: '24h', by: '1m', step_s: 60 });
    expect(stats.history.samples).toHaveLength(1);
    expect(stats.history.samples[0]).toMatchObject({ at: '2026-12-07T10:00:00.000Z', samples: 1 });
    expect(stats.cost_ms.sample).not.toBeNull();
    expect(stats.cost_ms.tables).not.toBeNull();
  });

  it('lists the unbounded tables with the retention setting in effect', () => {
    const s = service();
    s.tick();
    const byTable = new Map(s.get().unbounded.map((u) => [u.name, u]));
    expect(byTable.get('events')).toMatchObject({
      label: 'activity log',
      setting: 'activity.retention_days',
      retention: '180 days',
      bounded: true,
    });
    expect(byTable.get('entity_history')).toMatchObject({
      setting: 'history.retention_days',
      retention: 'task 90 days; project, milestone, config kept',
      bounded: false,
    });
    expect(byTable.get('master_samples')).toMatchObject({ bounded: true });
    expect(byTable.get('usage_buckets')).toMatchObject({ retention: 'none', bounded: false });
    const all = service({
      config: {
        ...(DEFAULT_CONFIG as Config),
        history: { retention_days: { task: 30, project: 30, milestone: 30, config: 30 } },
        activity: { retention_days: null },
      },
    });
    all.tick();
    expect(all.get().unbounded.find((u) => u.name === 'events')).toMatchObject({
      retention: 'none (keep all)',
      bounded: false,
    });
    expect(all.get().unbounded.find((u) => u.name === 'entity_history')).toMatchObject({
      retention: 'task 30 days; project 30 days; milestone 30 days; config 30 days',
      bounded: true,
    });
  });

  it('without dbstat: rows only; growth per day after an hour of history; tables every 15 minutes', () => {
    const s = service({ noDbstat: true });
    addEvents(100);
    s.tick();
    let stats = s.get('7d');
    expect(stats.sizes_from).toBe('rows');
    expect(stats.tables.every((t) => t.bytes === null)).toBe(true);
    expect(events(stats)).toMatchObject({ rows: 100, rows_per_day: null });
    expect(stats.file_bytes_per_day).toBeNull();
    // 10 minutes later: file sampled, tables not measured again yet.
    clock += 10 * 60_000;
    addEvents(100);
    s.tick();
    expect(events(s.get('7d'))).toMatchObject({ rows: 100 });
    // 2 hours in, measured again: 200 more rows over 2 h = 2400 a day.
    clock = T0 + 2 * 3600_000;
    addEvents(100);
    s.tick();
    stats = s.get('7d');
    expect(stats.history).toMatchObject({ by: '15m', step_s: 900 });
    expect(stats.history.samples.map((x) => x.at)).toEqual(['2026-12-07T10:00:00.000Z', '2026-12-07T12:00:00.000Z']);
    expect(events(stats)).toMatchObject({ rows: 300, rows_per_day: 2400 });
    expect(stats.unbounded.find((u) => u.name === 'events')).toMatchObject({ rows: 300, rows_per_day: 2400 });
    expect(stats.file_bytes_per_day).not.toBeNull();
  });

  it('the WAL high-water mark and the gc of old buckets', () => {
    const s = service();
    s.tick();
    addEvents(300);
    s.tick();
    const [bucket] = mdb.repos.dbSamples.list('1m', '2026-12-07T00:00:00.000Z');
    expect(bucket!.samples).toBe(2);
    expect(bucket!.wal_max_bytes).toBeGreaterThanOrEqual(bucket!.wal_bytes);
    mdb.sqlite.pragma('wal_checkpoint(TRUNCATE)');
    s.tick();
    const [after] = mdb.repos.dbSamples.list('1m', '2026-12-07T00:00:00.000Z');
    expect(after!.wal_bytes).toBe(0);
    expect(after!.wal_max_bytes).toBe(bucket!.wal_max_bytes);
    clock = T0 + 2 * 86_400_000;
    expect(s.gc()).toEqual({ '1m': 1, '15m': 0 });
    clock = T0 + 31 * 86_400_000;
    expect(s.gc()).toEqual({ '1m': 0, '15m': 1 });
  });

  it('a sample costs well under a few milliseconds; the table measurement is reported', () => {
    addEvents(2000);
    const s = service();
    s.tick();
    const times: number[] = [];
    for (let i = 0; i < 20; i++) {
      clock += 60_000;
      s.tick();
      times.push(s.get().cost_ms.sample ?? Infinity);
    }
    times.sort((a, b) => a - b);
    expect(times[10]).toBeLessThan(5);
    expect(s.get().cost_ms.tables).toBeLessThan(1000);
  });
});

describe('database health check per sample (VM-1138)', () => {
  it('every sample hands the WAL, the growth over 24 h (after an hour) and the thresholds to the watch', () => {
    const seen: [DbHealthValues, Config['db_health'] | undefined][] = [];
    const watch = { observe: (v: DbHealthValues, t: Config['db_health'] | undefined) => seen.push([v, t]) };
    const s = service({ watch: watch as unknown as DbHealthWatch });
    s.tick();
    expect(seen).toHaveLength(1);
    expect(seen[0]![0]).toMatchObject({ growth_mb_per_day: null, write_p95_ms: null, lock_failures: null });
    expect(seen[0]![0].wal_mb).toBeGreaterThanOrEqual(0);
    expect(seen[0]![1]).toEqual(DEFAULT_CONFIG.db_health);
    addEvents(5000);
    mdb.sqlite.pragma('wal_checkpoint(TRUNCATE)');
    clock += 2 * 3600_000;
    s.tick();
    const growth = seen[1]![0].growth_mb_per_day;
    expect(growth).not.toBeNull();
    expect(growth!).toBeGreaterThan(0);
  });
});
