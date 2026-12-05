import { SEARCH_COUNT_CAP, SEARCH_MARK_END, SEARCH_MARK_START, type SearchHit, type SearchType } from '@vibem/shared';
import { sql, type SQL } from 'drizzle-orm';
import type { RepoContext } from './context.js';

export interface SearchFilter {
  types: readonly SearchType[];
  /** Only this project (null = only global items; undefined = everywhere). */
  project_id?: string | null;
  /** Tasks updated / inbox items and memory created at or after this time. */
  since?: string;
  limit: number;
}

/**
 * Hits between private-use delimiters (task VM-359): `**` occurs in Markdown bodies, which made source bold look like
 * a hit. (Content that itself holds U+E000/U+E001 is not expected: private-use code points carry no text.)
 */
const SNIPPET = (table: string) =>
  sql.raw(
    `snippet(${table}, -1, char(${SEARCH_MARK_START.charCodeAt(0)}), char(${SEARCH_MARK_END.charCodeAt(0)}), '…', 12)`,
  );

/**
 * Global search (task 28) over the FTS5 indexes of tasks, inbox items and memory (migrations 0011, 0012). `match` is
 * a sanitised FTS5 query (`ftsQuery`). Ranks are bm25 with the title weighted most, merged across types.
 */
export function searchRepository({ db }: RepoContext) {
  const projectCond = (column: SQL, projectId: string | null | undefined): SQL =>
    projectId === undefined ? sql`1` : projectId === null ? sql`${column} IS NULL` : sql`${column} = ${projectId}`;

  const sinceCond = (column: SQL, since: string | undefined): SQL => (since ? sql`${column} >= ${since}` : sql`1`);

  type Scope = Pick<SearchFilter, 'project_id' | 'since'>;
  const from: Record<SearchType, SQL> = {
    task: sql`tasks_fts JOIN tasks t ON t.id = tasks_fts.id`,
    inbox: sql`inbox_fts JOIN inbox_items i ON i.id = inbox_fts.id`,
    run: sql`transcripts_fts f JOIN runs r ON r.id = f.run_id`,
    memory: sql`memories_fts JOIN memories m ON m.id = memories_fts.id`,
  };
  const where: Record<SearchType, (match: string, f: Scope) => SQL> = {
    task: (match, f) => sql`tasks_fts MATCH ${match} AND ${projectCond(sql`t.project_id`, f.project_id)}
      AND ${sinceCond(sql`t.updated_at`, f.since)}`,
    inbox: (match, f) => sql`inbox_fts MATCH ${match} AND ${projectCond(sql`i.project_id`, f.project_id)}
      AND ${sinceCond(sql`i.created_at`, f.since)}`,
    run: (match, f) => sql`transcripts_fts MATCH ${match} AND ${projectCond(sql`r.project_id`, f.project_id)}
      AND ${sinceCond(sql`r.created_at`, f.since)}`,
    memory: (match, f) => sql`memories_fts MATCH ${match} AND m.superseded_by IS NULL
      AND ${projectCond(sql`m.project_id`, f.project_id)} AND ${sinceCond(sql`m.created_at`, f.since)}`,
  };

  return {
    search(match: string, filter: SearchFilter): SearchHit[] {
      const limit = filter.limit;
      const hits: SearchHit[] = [];
      type Row = Omit<SearchHit, 'type'>;
      if (filter.types.includes('task')) {
        const rows = db.all<Row>(sql`
          SELECT t.id, t.project_id, t.key, t.title, t.status, ${SNIPPET('tasks_fts')} AS snippet,
                 bm25(tasks_fts, 0.0, 10.0, 10.0, 1.0, 2.0, 5.0) AS rank
          FROM ${from.task} WHERE ${where.task(match, filter)}
          ORDER BY rank LIMIT ${limit}`);
        hits.push(...rows.map((r) => ({ ...r, type: 'task' as const })));
      }
      if (filter.types.includes('inbox')) {
        const rows = db.all<Row>(sql`
          SELECT i.id, i.project_id, NULL AS key, i.title, i.status, ${SNIPPET('inbox_fts')} AS snippet,
                 bm25(inbox_fts, 0.0, 10.0, 1.0, 2.0) AS rank
          FROM ${from.inbox} WHERE ${where.inbox(match, filter)}
          ORDER BY rank LIMIT ${limit}`);
        hits.push(...rows.map((r) => ({ ...r, type: 'inbox' as const })));
      }
      if (filter.types.includes('run')) {
        // One hit per run (its best entry); the run's mode, status and first task title come along.
        const rows = db.all<Row & { seq: number }>(sql`
          SELECT r.id, r.project_id, NULL AS key, r.mode AS title, r.status, f.seq AS seq,
                 ${SNIPPET('transcripts_fts')} AS snippet, bm25(transcripts_fts) AS rank
          FROM ${from.run} WHERE ${where.run(match, filter)}
          ORDER BY rank LIMIT ${limit * 5}`);
        const seen = new Set<string>();
        for (const r of rows) {
          if (seen.has(r.id)) continue;
          seen.add(r.id);
          hits.push({ ...r, seq: Number(r.seq), type: 'run' as const });
          if (seen.size >= limit) break;
        }
      }
      if (filter.types.includes('memory')) {
        const rows = db.all<Row>(sql`
          SELECT m.id, m.project_id, NULL AS key, m.title, m.kind AS status, ${SNIPPET('memories_fts')} AS snippet,
                 bm25(memories_fts, 0.0, 10.0, 1.0, 5.0) AS rank
          FROM ${from.memory} WHERE ${where.memory(match, filter)}
          ORDER BY rank LIMIT ${limit}`);
        hits.push(...rows.map((r) => ({ ...r, type: 'memory' as const })));
      }
      return hits.sort((a, b) => a.rank - b.rank || a.id.localeCompare(b.id)).slice(0, limit);
    },

    /**
     * Hits per type over the whole match (VM-699), independent of `limit`: what the type chips show. Runs count once
     * per run. Each count stops at {@link SEARCH_COUNT_CAP}. `pinnedTask` (a task found by its key) counts once more
     * unless the words match it anyway.
     */
    count(
      match: string,
      filter: Omit<SearchFilter, 'limit'>,
      pinnedTask?: string,
    ): Partial<Record<SearchType, number>> {
      const out: Partial<Record<SearchType, number>> = {};
      for (const t of filter.types) {
        const id = t === 'run' ? sql`DISTINCT r.id` : sql`1`;
        const row = db.get<{ n: number }>(sql`
          SELECT count(*) AS n FROM (SELECT ${id} FROM ${from[t]} WHERE ${where[t](match, filter)}
                                     LIMIT ${SEARCH_COUNT_CAP})`);
        out[t] = Number(row?.n ?? 0);
      }
      if (pinnedTask !== undefined && out.task !== undefined && out.task < SEARCH_COUNT_CAP) {
        const hit = db.get(sql`SELECT 1 FROM ${from.task} WHERE ${where.task(match, filter)} AND t.id = ${pinnedTask}`);
        if (!hit) out.task += 1;
      }
      return out;
    },
  };
}

export type SearchRepository = ReturnType<typeof searchRepository>;

/**
 * Transcript search index (task VM-9, migration 0067): the text parts of transcript entries in `transcripts_fts`,
 * `transcript_index` = the last seq indexed per run.
 */
export function transcriptIndexRepository({ db }: RepoContext) {
  return {
    /** Indexes entries of a run (seq ascending, after {@link indexedSeq}); `upTo` = the run's last seq covered. */
    add(runId: string, rows: readonly { seq: number; text: string }[], upTo: number): void {
      db.transaction((tx) => {
        for (const r of rows) {
          tx.run(sql`INSERT INTO transcripts_fts(run_id, seq, text) VALUES (${runId}, ${r.seq}, ${r.text})`);
        }
        tx.run(sql`INSERT INTO transcript_index(run_id, seq) VALUES (${runId}, ${upTo})
                   ON CONFLICT(run_id) DO UPDATE SET seq = excluded.seq`);
      });
    },
    /** Highest seq of a run already indexed (0 = none). */
    indexedSeq(runId: string): number {
      return db.get<{ seq: number }>(sql`SELECT seq FROM transcript_index WHERE run_id = ${runId}`)?.seq ?? 0;
    },
    /** Runs with a transcript that the index has never seen, newest first. */
    unindexed(limit: number): string[] {
      return db
        .all<{ id: string }>(
          sql`SELECT r.id FROM runs r LEFT JOIN transcript_index i ON i.run_id = r.id
              WHERE r.transcript_ref IS NOT NULL AND i.run_id IS NULL
              ORDER BY r.created_at DESC LIMIT ${limit}`,
        )
        .map((r) => r.id);
    },
    /** Drops a run's rows (its transcript was deleted). */
    remove(runId: string): void {
      db.run(sql`DELETE FROM transcripts_fts WHERE run_id = ${runId}`);
      db.run(sql`DELETE FROM transcript_index WHERE run_id = ${runId}`);
    },
  };
}

export type TranscriptIndexRepository = ReturnType<typeof transcriptIndexRepository>;
