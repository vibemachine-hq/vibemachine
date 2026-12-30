import { HISTORY_ENTITIES, resolveConfig, type ConfigOverrides } from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import type { TranscriptRetentionResult } from '../transcripts/retention.js';
import type { JobRunner } from './service.js';

const DAY_MS = 24 * 60 * 60 * 1000;
/** Activity log rows deleted per statement (VM-1505): each batch is its own short write transaction. */
export const EVENTS_GC_BATCH = 2000;

/**
 * `gc` job (SPEC §17.20): removes expired idempotency keys and entity history older than the configured retention
 * (`history.retention_days`, SPEC §17.18; null = keep all), expired artifacts (task 155) and transcripts past
 * `transcripts.keep_per_mode` (task VM-7), activity log entries older than `activity.retention_days` (VM-1505, in
 * batches of `EVENTS_GC_BATCH` with a yield between them, so API writes interleave) and node resource history past its retention (task VM-310), the master's own memory history (task VM-723), the database statistics history (task VM-1135) and memory retention (task VM-1926) too. More collectors join as their data appears.
 */
export function gcRunner(
  repos: Pick<Repositories, 'idempotency' | 'history' | 'config' | 'events'>,
  now: () => number = Date.now,
  /** Artifact retention (task 155). */
  artifacts?: {
    gc(): Promise<{ removed: number; bytes: number; kept_for_open_tasks: number; kept_for_builds?: number }>;
  },
  /** Transcript retention (task VM-7); a getter, as the transcript service is built after the job registry. */
  transcripts?: () => { gc(keep: number | null): Promise<TranscriptRetentionResult> } | undefined,
  /** Node resource history retention (task VM-310): 1m buckets 24 h, 15m buckets 30 days. */
  nodeHistory?: { gc(): Record<string, number> },
  /** The master's own memory history (task VM-723), same retention. */
  masterHistory?: { gc(): Record<string, number> },
  /** Database statistics history (task VM-1135), same retention. */
  dbStats?: { gc(): Record<string, number> },
  /** Activity log rows per delete statement (tests). */
  eventsBatch = EVENTS_GC_BATCH,
  /**
   * Memory retention (task VM-1926): controller summaries past the newest N go stale, retired entries past
   * `memory.retired_delete_days` are deleted (per project settings).
   */
  memory?: () => { retired: number; deleted: number },
): JobRunner {
  return async ({ progress, log, signal }) => {
    signal.throwIfAborted();
    progress(10, 'idempotency keys');
    const purged = repos.idempotency.purgeExpired();
    log(`expired idempotency keys removed: ${purged}`);
    progress(50, 'entity history');
    let retention: Record<string, number | null>;
    /** Transcripts kept per mode per project; undefined = config invalid, retention skipped. */
    let keepTranscripts: number | null | undefined;
    /** Activity log retention in days; null = keep all, undefined = config invalid. */
    let eventDays: number | null | undefined;
    try {
      const global = repos.config.get()?.data as ConfigOverrides | undefined;
      const config = resolveConfig(global ? { global } : {}).config;
      retention = config.history.retention_days;
      keepTranscripts = config.transcripts.keep_per_mode;
      eventDays = config.activity.retention_days;
    } catch {
      retention = {};
      log('global config invalid: history, activity log and transcript retention skipped');
    }
    const history: Record<string, number> = {};
    for (const entity of HISTORY_ENTITIES) {
      const days = retention[entity];
      if (!days) continue;
      const before = new Date(now() - days * DAY_MS).toISOString();
      history[entity] = repos.history.purge(entity, before);
      log(`${entity} history older than ${days} days removed: ${history[entity]}`);
    }
    let eventsPurged: number | undefined;
    if (eventDays) {
      progress(60, 'activity log');
      const before = new Date(now() - eventDays * DAY_MS).toISOString();
      eventsPurged = 0;
      for (;;) {
        signal.throwIfAborted();
        const removed = repos.events.deleteBefore(before, eventsBatch);
        eventsPurged += removed;
        if (removed < eventsBatch) break;
        // Let queued requests write between batches.
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      log(`activity log entries older than ${eventDays} days removed: ${eventsPurged}`);
    }
    let artifactsResult:
      { removed: number; bytes: number; kept_for_open_tasks: number; kept_for_builds?: number } | undefined;
    if (artifacts) {
      progress(75, 'artifacts');
      artifactsResult = await artifacts.gc();
      log(
        `expired artifacts removed: ${artifactsResult.removed} (${artifactsResult.bytes} bytes), kept for open tasks: ${artifactsResult.kept_for_open_tasks}, for builds in use: ${artifactsResult.kept_for_builds ?? 0}`,
      );
    }
    let transcriptsResult: TranscriptRetentionResult | undefined;
    const retainer = transcripts?.();
    if (retainer && keepTranscripts !== undefined) {
      signal.throwIfAborted();
      progress(90, 'transcripts');
      transcriptsResult = await retainer.gc(keepTranscripts);
      const r = transcriptsResult;
      log(
        `transcripts (keep ${keepTranscripts ?? 'all'} per mode per project): removed ${r.removed}, kept for open tasks ${r.kept_for_open_tasks}, compressed ${r.compressed}; provider sessions deleted ${r.sessions_pruned}, pending ${r.sessions_pending}`,
      );
      if (r.redacted !== undefined) log(`stored transcripts redacted again: ${r.redacted}`);
    }
    let nodeHistoryResult: Record<string, number> | undefined;
    if (nodeHistory) {
      signal.throwIfAborted();
      progress(95, 'node resource history');
      nodeHistoryResult = nodeHistory.gc();
      log(
        `node resource history buckets removed: ${Object.entries(nodeHistoryResult)
          .map(([by, n]) => `${by} ${n}`)
          .join(', ')}`,
      );
    }
    let masterHistoryResult: Record<string, number> | undefined;
    if (masterHistory) {
      signal.throwIfAborted();
      progress(97, 'master memory history');
      masterHistoryResult = masterHistory.gc();
      log(
        `master memory history buckets removed: ${Object.entries(masterHistoryResult)
          .map(([by, n]) => `${by} ${n}`)
          .join(', ')}`,
      );
    }
    let dbStatsResult: Record<string, number> | undefined;
    if (dbStats) {
      signal.throwIfAborted();
      progress(98, 'database statistics history');
      dbStatsResult = dbStats.gc();
      log(
        `database statistics buckets removed: ${Object.entries(dbStatsResult)
          .map(([by, n]) => `${by} ${n}`)
          .join(', ')}`,
      );
    }
    let memoryResult: { retired: number; deleted: number } | undefined;
    if (memory) {
      signal.throwIfAborted();
      progress(99, 'memory retention');
      memoryResult = memory();
      log(
        `memory: controller summaries retired ${memoryResult.retired}, retired entries deleted ${memoryResult.deleted}`,
      );
    }
    progress(100, 'done');
    return {
      idempotency_keys_purged: purged,
      history_purged: history,
      ...(eventsPurged !== undefined ? { events_purged: eventsPurged } : {}),
      ...(artifactsResult ? { artifacts: artifactsResult } : {}),
      ...(transcriptsResult ? { transcripts: transcriptsResult } : {}),
      ...(nodeHistoryResult ? { node_history_purged: nodeHistoryResult } : {}),
      ...(masterHistoryResult ? { master_history_purged: masterHistoryResult } : {}),
      ...(dbStatsResult ? { db_stats_purged: dbStatsResult } : {}),
      ...(memoryResult ? { memory: memoryResult } : {}),
    };
  };
}
