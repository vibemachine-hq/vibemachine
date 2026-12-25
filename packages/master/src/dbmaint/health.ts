/**
 * Database health items (task VM-1138, part 4 of VM-1065; SPEC §15 "Database statistics"): every statistics sample
 * (each minute) is checked against the `db_health` thresholds. A check over its threshold for `samples` samples in a
 * row opens one `health` inbox item (`db-health:<check>`, the episode); `samples` good samples in a row resolve it with
 * "recovered after …". A check turned off resolves its open item. Code only, no LLM; restarts keep the open items (the
 * inbox) and start counting again.
 */
import type { Config } from '@vibem/shared';
import type { HealthItems } from '../inbox/health.js';

export const DB_HEALTH_CHECKS = ['growth', 'wal', 'write_p95', 'lock_failures'] as const;
export type DbHealthCheck = (typeof DB_HEALTH_CHECKS)[number];

/** Key of a check's inbox item. */
export const dbHealthKey = (check: DbHealthCheck) => `db-health:${check}`;

/** One sample's values; null = not known this time (no writes, timing off, under an hour of history). */
export interface DbHealthValues {
  growth_mb_per_day: number | null;
  wal_mb: number;
  write_p95_ms: number | null;
  lock_failures: number | null;
}

type Thresholds = Config['db_health'];

const SPEC: Record<
  DbHealthCheck,
  {
    setting: Exclude<keyof Thresholds, 'samples'>;
    value: (v: DbHealthValues) => number | null;
    title: (value: string, limit: string) => string;
    fmt: (n: number) => string;
    hint: string;
  }
> = {
  growth: {
    setting: 'growth_mb_per_day',
    value: (v) => v.growth_mb_per_day,
    title: (value, limit) => `Database grows ${value} per day (over ${limit})`,
    fmt: (n) => `${round(n)} MiB`,
    hint: 'Settings → Diagnostics → Database statistics (expert mode) lists the biggest tables and the ones no retention setting bounds.',
  },
  wal: {
    setting: 'wal_mb',
    value: (v) => v.wal_mb,
    title: (value, limit) => `Database WAL is ${value} (over ${limit})`,
    fmt: (n) => `${round(n)} MiB`,
    hint: 'A WAL that keeps growing means a long read keeps SQLite from checkpointing it; `vibem admin db stats` shows it.',
  },
  write_p95: {
    setting: 'write_p95_ms',
    value: (v) => v.write_p95_ms,
    title: (value, limit) => `Database writes are slow: p95 ${value} (over ${limit})`,
    fmt: (n) => `${round(n)} ms`,
    hint: 'Settings → Diagnostics → Database statistics (expert mode) shows the slowest statements; a slow disk or a busy node on the same disk is likely.',
  },
  lock_failures: {
    setting: 'lock_failures',
    value: (v) => v.lock_failures,
    title: (value, limit) => `Database lock failures: ${value} per minute (over ${limit})`,
    fmt: (n) => `${round(n)}`,
    hint: 'Writes failed because the database was busy (SQLITE_BUSY); Settings → Diagnostics → Database statistics (expert mode) shows the slowest statements.',
  },
};

const round = (n: number) => (n >= 100 ? String(Math.round(n)) : String(Math.round(n * 10) / 10));

export interface DbHealthWatchOptions {
  health: Pick<HealthItems, 'raise' | 'resolve'>;
}

export class DbHealthWatch {
  /** Samples in a row over (bad) and under (good) each check's threshold. */
  private readonly streak = new Map<DbHealthCheck, { bad: number; good: number; off: boolean }>();

  constructor(private readonly opts: DbHealthWatchOptions) {}

  /** Checks one sample against `thresholds` (the global `db_health`; undefined = config invalid: nothing changes). */
  observe(values: DbHealthValues, thresholds: Thresholds | undefined): void {
    if (!thresholds) return;
    const need = thresholds.samples;
    for (const check of DB_HEALTH_CHECKS) {
      const spec = SPEC[check];
      const limit = thresholds[spec.setting];
      const s = this.streak.get(check) ?? { bad: 0, good: 0, off: false };
      this.streak.set(check, s);
      if (limit === null) {
        // Turned off (once per change): its open item has nothing left to wait for.
        if (!s.off) this.opts.health.resolve(dbHealthKey(check), `db_health.${spec.setting} turned off`);
        Object.assign(s, { bad: 0, good: 0, off: true });
        continue;
      }
      s.off = false;
      const value = spec.value(values);
      if (value === null) continue;
      if (value > limit) {
        s.bad++;
        s.good = 0;
        if (s.bad >= need) {
          this.opts.health.raise({
            key: dbHealthKey(check),
            title: spec.title(spec.fmt(value), spec.fmt(limit)),
            context:
              `${spec.title(spec.fmt(value), spec.fmt(limit))} for ${s.bad} samples in a row (one a minute). ` +
              `${spec.hint} The threshold is db_health.${spec.setting} (Settings → Advanced); it resolves by itself ` +
              `after ${need} good samples in a row.`,
          });
        }
      } else {
        s.good++;
        s.bad = 0;
        // Once per recovery (also after a restart, for an item a previous master opened).
        if (s.good === need) {
          this.opts.health.resolve(dbHealthKey(check), `${spec.fmt(value)}, under ${spec.fmt(limit)}`);
        }
      }
    }
  }
}
