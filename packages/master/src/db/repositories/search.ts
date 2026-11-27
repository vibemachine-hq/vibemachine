import type { SearchHit, SearchType } from '@vibem/shared';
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

const SNIPPET = (table: string) => sql.raw(`snippet(${table}, -1, '**', '**', '…', 12)`);

/**
 * Global search (task 28) over the FTS5 indexes of tasks, inbox items and memory (migrations 0011, 0012). `match` is
 * a sanitised FTS5 query (`ftsQuery`). Ranks are bm25 with the title weighted most, merged across types.
 */
export function searchRepository({ db }: RepoContext) {
  const projectCond = (column: SQL, projectId: string | null | undefined): SQL =>
    projectId === undefined ? sql`1` : projectId === null ? sql`${column} IS NULL` : sql`${column} = ${projectId}`;

  const sinceCond = (column: SQL, since: string | undefined): SQL => (since ? sql`${column} >= ${since}` : sql`1`);

  return {
    search(match: string, filter: SearchFilter): SearchHit[] {
      const hits: SearchHit[] = [];
      type Row = Omit<SearchHit, 'type'>;
      if (filter.types.includes('task')) {
        const rows = db.all<Row>(sql`
          SELECT t.id, t.project_id, t.key, t.title, t.status, ${SNIPPET('tasks_fts')} AS snippet,
                 bm25(tasks_fts, 0.0, 10.0, 10.0, 1.0, 2.0, 5.0) AS rank
          FROM tasks_fts JOIN tasks t ON t.id = tasks_fts.id
          WHERE tasks_fts MATCH ${match} AND ${projectCond(sql`t.project_id`, filter.project_id)}
            AND ${sinceCond(sql`t.updated_at`, filter.since)}
          ORDER BY rank LIMIT ${filter.limit}`);
        hits.push(...rows.map((r) => ({ ...r, type: 'task' as const })));
      }
      if (filter.types.includes('inbox')) {
        const rows = db.all<Row>(sql`
          SELECT i.id, i.project_id, NULL AS key, i.title, i.status, ${SNIPPET('inbox_fts')} AS snippet,
                 bm25(inbox_fts, 0.0, 10.0, 1.0, 2.0) AS rank
          FROM inbox_fts JOIN inbox_items i ON i.id = inbox_fts.id
          WHERE inbox_fts MATCH ${match} AND ${projectCond(sql`i.project_id`, filter.project_id)}
            AND ${sinceCond(sql`i.created_at`, filter.since)}
          ORDER BY rank LIMIT ${filter.limit}`);
        hits.push(...rows.map((r) => ({ ...r, type: 'inbox' as const })));
      }
      if (filter.types.includes('memory')) {
        const rows = db.all<Row>(sql`
          SELECT m.id, m.project_id, NULL AS key, m.title, m.kind AS status, ${SNIPPET('memories_fts')} AS snippet,
                 bm25(memories_fts, 0.0, 10.0, 1.0, 5.0) AS rank
          FROM memories_fts JOIN memories m ON m.id = memories_fts.id
          WHERE memories_fts MATCH ${match} AND m.superseded_by IS NULL
            AND ${projectCond(sql`m.project_id`, filter.project_id)}
            AND ${sinceCond(sql`m.created_at`, filter.since)}
          ORDER BY rank LIMIT ${filter.limit}`);
        hits.push(...rows.map((r) => ({ ...r, type: 'memory' as const })));
      }
      return hits.sort((a, b) => a.rank - b.rank || a.id.localeCompare(b.id)).slice(0, filter.limit);
    },
  };
}

export type SearchRepository = ReturnType<typeof searchRepository>;
