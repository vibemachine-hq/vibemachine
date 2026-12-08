/**
 * The master's own memory history (task VM-723): one row per resolution and bucket; every sample of the master process
 * is folded in (sums and counts for averages, highest values, limits as last sampled).
 */
import type { MasterHistorySample, NodeHistoryResolution } from '@vibem/shared';
import { and, asc, eq, gte, lt, sql } from 'drizzle-orm';
import type { SQLiteColumn } from 'drizzle-orm/sqlite-core';
import { masterSamples } from '../schema.js';
import type { RepoContext } from './context.js';

/** One sample of the master process, MB; absent values are not counted. */
export interface MasterSampleInput {
  rss_mb?: number | undefined;
  heap_used_mb?: number | undefined;
  heap_limit_mb?: number | undefined;
  heap_live_mb?: number | undefined;
  used_mb?: number | undefined;
  file_mb?: number | undefined;
  limit_mb?: number | undefined;
  with_node?: boolean | undefined;
  /** Event-loop delay of the window, ms, and active handles (VM-892). */
  loop_p50_ms?: number | undefined;
  loop_p99_ms?: number | undefined;
  handles?: number | undefined;
}

export function masterSampleRepository({ db }: RepoContext) {
  const num = (v: number | undefined) => (v !== undefined && Number.isFinite(v) ? v : undefined);
  const avg = (sum: number, n: number) => (n > 0 ? sum / n : null);
  const t = masterSamples;
  // Highest of the stored and the new value; either may be null.
  const max = (col: SQLiteColumn, name: string) =>
    sql`max(coalesce(${col}, excluded.${sql.raw(name)}), coalesce(excluded.${sql.raw(name)}, ${col}))`;
  return {
    /** Folds one sample into the bucket starting at `at` (ISO) of resolution `by`. */
    add(by: NodeHistoryResolution, at: string, input: MasterSampleInput): void {
      const rss = num(input.rss_mb);
      const heap = num(input.heap_used_mb);
      const heapLive = num(input.heap_live_mb);
      const used = num(input.used_mb);
      const file = num(input.file_mb);
      const p50 = num(input.loop_p50_ms);
      const p99 = num(input.loop_p99_ms);
      const loop = p50 !== undefined && p99 !== undefined;
      const handles = num(input.handles);
      db.insert(t)
        .values({
          by,
          at,
          samples: 1,
          rss_sum: rss ?? 0,
          rss_n: rss === undefined ? 0 : 1,
          rss_max: rss ?? null,
          heap_sum: heap ?? 0,
          heap_n: heap === undefined ? 0 : 1,
          heap_max: heap ?? null,
          heap_limit_mb: num(input.heap_limit_mb) ?? null,
          heap_live_sum: heapLive ?? 0,
          heap_live_n: heapLive === undefined ? 0 : 1,
          used_sum: used ?? 0,
          used_n: used === undefined ? 0 : 1,
          used_max: used ?? null,
          file_sum: file ?? 0,
          file_n: file === undefined ? 0 : 1,
          limit_mb: num(input.limit_mb) ?? null,
          with_node: input.with_node === true,
          loop_p50_sum: loop ? p50 : 0,
          loop_p99_sum: loop ? p99 : 0,
          loop_n: loop ? 1 : 0,
          loop_p99_max: loop ? p99 : null,
          handles_sum: handles ?? 0,
          handles_n: handles === undefined ? 0 : 1,
          handles_max: handles === undefined ? null : Math.round(handles),
        })
        .onConflictDoUpdate({
          target: [t.by, t.at],
          set: {
            samples: sql`${t.samples} + 1`,
            rss_sum: sql`${t.rss_sum} + excluded.rss_sum`,
            rss_n: sql`${t.rss_n} + excluded.rss_n`,
            rss_max: max(t.rss_max, 'rss_max'),
            heap_sum: sql`${t.heap_sum} + excluded.heap_sum`,
            heap_n: sql`${t.heap_n} + excluded.heap_n`,
            heap_max: max(t.heap_max, 'heap_max'),
            heap_limit_mb: sql`coalesce(excluded.heap_limit_mb, ${t.heap_limit_mb})`,
            heap_live_sum: sql`${t.heap_live_sum} + excluded.heap_live_sum`,
            heap_live_n: sql`${t.heap_live_n} + excluded.heap_live_n`,
            used_sum: sql`${t.used_sum} + excluded.used_sum`,
            used_n: sql`${t.used_n} + excluded.used_n`,
            used_max: max(t.used_max, 'used_max'),
            file_sum: sql`${t.file_sum} + excluded.file_sum`,
            file_n: sql`${t.file_n} + excluded.file_n`,
            // As last sampled: no limit there = unlimited now.
            limit_mb: sql`excluded.limit_mb`,
            with_node: sql`excluded.with_node`,
            loop_p50_sum: sql`${t.loop_p50_sum} + excluded.loop_p50_sum`,
            loop_p99_sum: sql`${t.loop_p99_sum} + excluded.loop_p99_sum`,
            loop_n: sql`${t.loop_n} + excluded.loop_n`,
            loop_p99_max: max(t.loop_p99_max, 'loop_p99_max'),
            handles_sum: sql`${t.handles_sum} + excluded.handles_sum`,
            handles_n: sql`${t.handles_n} + excluded.handles_n`,
            handles_max: max(t.handles_max, 'handles_max'),
          },
        })
        .run();
    },

    /** The buckets of `by` starting at or after `since` (ISO), oldest first. */
    list(by: NodeHistoryResolution, since: string): MasterHistorySample[] {
      return db
        .select()
        .from(t)
        .where(and(eq(t.by, by), gte(t.at, since)))
        .orderBy(asc(t.at))
        .all()
        .map((r) => ({
          at: r.at,
          samples: r.samples,
          rss_mb: avg(r.rss_sum, r.rss_n),
          rss_max_mb: r.rss_max,
          heap_used_mb: avg(r.heap_sum, r.heap_n),
          heap_max_mb: r.heap_max,
          heap_limit_mb: r.heap_limit_mb,
          heap_live_mb: avg(r.heap_live_sum, r.heap_live_n),
          used_mb: avg(r.used_sum, r.used_n),
          used_max_mb: r.used_max,
          file_mb: avg(r.file_sum, r.file_n),
          limit_mb: r.limit_mb,
          with_node: r.with_node,
          loop_p50_ms: avg(r.loop_p50_sum, r.loop_n),
          loop_p99_ms: avg(r.loop_p99_sum, r.loop_n),
          loop_p99_max_ms: r.loop_p99_max,
          handles: avg(r.handles_sum, r.handles_n),
          handles_max: r.handles_max,
        }));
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

export type MasterSampleRepository = ReturnType<typeof masterSampleRepository>;
