/**
 * Database statistics history (task VM-1135): one row per resolution and bucket; each minute sample overwrites the
 * bucket's values (sizes are levels, not rates), the WAL keeps its highest, table sizes stay once measured in it.
 */
import type { DbTiming, NodeHistoryResolution } from '@vibem/shared';
import { and, asc, eq, gte, isNotNull, lt, sql } from 'drizzle-orm';
import { dbSamples } from '../schema.js';
import type { RepoContext } from './context.js';

export interface DbSampleInput {
  file_bytes: number;
  wal_bytes: number;
  page_count: number;
  freelist_pages: number;
  /** Table sizes when measured with this sample: name → [rows, bytes or null]. */
  tables?: Record<string, [number, number | null]> | undefined;
  /** Query timing of the whole bucket so far (task VM-1136): replaces the stored one. */
  timing?: DbTiming | undefined;
}

export interface DbSampleRow extends DbTiming {
  at: string;
  samples: number;
  file_bytes: number;
  wal_bytes: number;
  wal_max_bytes: number;
  page_count: number;
  freelist_pages: number;
}

export function dbSampleRepository({ db }: RepoContext) {
  const t = dbSamples;
  return {
    /** Folds one sample into the bucket starting at `at` (ISO) of resolution `by`. */
    add(by: NodeHistoryResolution, at: string, input: DbSampleInput): void {
      const tables = input.tables ? JSON.stringify(input.tables) : null;
      const tm = input.timing;
      const timing = {
        write_count: tm?.write_count ?? null,
        write_p50: tm?.write_p50_ms ?? null,
        write_p95: tm?.write_p95_ms ?? null,
        write_max: tm?.write_max_ms ?? null,
        read_count: tm?.read_count ?? null,
        read_p95: tm?.read_p95_ms ?? null,
        lock_failures: tm?.lock_failures ?? null,
      };
      db.insert(t)
        .values({
          by,
          at,
          samples: 1,
          file_bytes: input.file_bytes,
          wal_bytes: input.wal_bytes,
          wal_max: input.wal_bytes,
          page_count: input.page_count,
          freelist_pages: input.freelist_pages,
          tables,
          ...timing,
        })
        .onConflictDoUpdate({
          target: [t.by, t.at],
          set: {
            samples: sql`${t.samples} + 1`,
            file_bytes: sql`excluded.file_bytes`,
            wal_bytes: sql`excluded.wal_bytes`,
            wal_max: sql`max(${t.wal_max}, excluded.wal_max)`,
            page_count: sql`excluded.page_count`,
            freelist_pages: sql`excluded.freelist_pages`,
            tables: sql`coalesce(excluded.tables, ${t.tables})`,
            ...(tm ? timing : {}),
          },
        })
        .run();
    },

    /** The buckets of `by` starting at or after `since` (ISO), oldest first. */
    list(by: NodeHistoryResolution, since: string): DbSampleRow[] {
      return db
        .select()
        .from(t)
        .where(and(eq(t.by, by), gte(t.at, since)))
        .orderBy(asc(t.at))
        .all()
        .map((r) => ({
          at: r.at,
          samples: r.samples,
          file_bytes: r.file_bytes,
          wal_bytes: r.wal_bytes,
          wal_max_bytes: r.wal_max,
          page_count: r.page_count,
          freelist_pages: r.freelist_pages,
          write_count: r.write_count,
          write_p50_ms: r.write_p50,
          write_p95_ms: r.write_p95,
          write_max_ms: r.write_max,
          read_count: r.read_count,
          read_p95_ms: r.read_p95,
          lock_failures: r.lock_failures,
        }));
    },

    /** The oldest bucket of `by` starting at or after `since` (ISO): its start and file size (VM-1138 growth check). */
    first(by: NodeHistoryResolution, since: string): { at: string; file_bytes: number } | null {
      return (
        db
          .select({ at: t.at, file_bytes: t.file_bytes })
          .from(t)
          .where(and(eq(t.by, by), gte(t.at, since)))
          .orderBy(asc(t.at))
          .limit(1)
          .get() ?? null
      );
    },

    /** The table sizes measured in buckets of `by` since `since`, oldest first. */
    tables(
      by: NodeHistoryResolution,
      since: string,
    ): { at: string; tables: Record<string, [number, number | null]> }[] {
      return db
        .select({ at: t.at, tables: t.tables })
        .from(t)
        .where(and(eq(t.by, by), gte(t.at, since), isNotNull(t.tables)))
        .orderBy(asc(t.at))
        .all()
        .flatMap((r) => {
          try {
            return [{ at: r.at, tables: JSON.parse(r.tables ?? '{}') as Record<string, [number, number | null]> }];
          } catch {
            return [];
          }
        });
    },

    /** Removes the buckets of `by` that start before `before` (ISO); returns how many. */
    purge(by: NodeHistoryResolution, before: string): number {
      return db
        .delete(t)
        .where(and(eq(t.by, by), lt(t.at, before)))
        .run().changes;
    },
  };
}

export type DbSampleRepository = ReturnType<typeof dbSampleRepository>;
