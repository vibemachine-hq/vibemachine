import { SEARCH_COUNT_CAP, SEARCH_MARK_END, SEARCH_MARK_START, type SearchHit, type SearchType } from '@vibem/shared';
import { sql, type SQL } from 'drizzle-orm';
import type { RepoContext } from './context.js';
import type { SearchQuery } from './memory.js';

export interface SearchFilter {
  types: readonly SearchType[];
  /** Only this project (null = only global items; undefined = everywhere). */
  project_id?: string | null;
  /** Tasks updated / inbox items and memory created at or after this time. */
  since?: string;
  /** Task statuses to keep (`in`) or leave out (`not_in`), task VM-891. */
  task_status?: { in?: readonly string[]; not_in?: readonly string[] };
  /** Inbox statuses to keep (task VM-891). */
  inbox_status?: readonly string[];
  /**
   * Any-words mode (task VM-891): `match` is the OR of these terms; a hit must contain at least `min` of them and
   * hits with more of them come first (`matched` on each hit).
   */
  any?: { terms: readonly string[]; min: number };
  limit: number;
}

/**
 * Hits between private-use delimiters (task VM-359): `**` occurs in Markdown bodies, which made source bold look like
 * a hit. (Content that itself holds U+E000/U+E001 is not expected: private-use code points carry no text.)
 */
const MARKS = `char(${SEARCH_MARK_START.charCodeAt(0)}), char(${SEARCH_MARK_END.charCodeAt(0)})`;

/** The text columns of a hit, joined by {@link COLUMN_SEP} in one value (title last), and its JSON column. */
interface HitText {
  texts: string;
  json: string | null;
}
/** U+001F (unit separator) between the columns of {@link HitText.texts}. */
const COLUMN_SEP = '\u001f';

/**
 * Global search (task 28) over the FTS5 indexes of tasks, inbox items and memory (migrations 0011, 0012). The query
 * (`searchQuery`) is a sanitised FTS5 query plus substrings (VM-2061: CJK words and emoji, which the tokenizer never
 * keeps as tokens) matched in the indexed columns. Ranks are bm25 with the title weighted most, merged across types;
 * a query of substrings alone ranks title hits first and builds its snippets itself.
 */
export function searchRepository({ db }: RepoContext) {
  const projectCond = (column: SQL, projectId: string | null | undefined): SQL =>
    projectId === undefined ? sql`1` : projectId === null ? sql`${column} IS NULL` : sql`${column} = ${projectId}`;

  const sinceCond = (column: SQL, since: string | undefined): SQL => (since ? sql`${column} >= ${since}` : sql`1`);

  const listCond = (column: SQL, values: readonly string[] | undefined, negate = false): SQL => {
    if (values === undefined) return sql`1`;
    if (values.length === 0) return negate ? sql`1` : sql`0`;
    const list = sql.join(
      values.map((v) => sql`${v}`),
      sql`, `,
    );
    return negate ? sql`${column} NOT IN (${list})` : sql`${column} IN (${list})`;
  };

  type Scope = Pick<SearchFilter, 'project_id' | 'since' | 'task_status' | 'inbox_status' | 'any'>;
  /** The FTS table and the alias its rows go by in {@link from} (any-words coverage per row). */
  const fts: Record<SearchType, { table: string; alias: string }> = {
    task: { table: 'tasks_fts', alias: 'tasks_fts' },
    inbox: { table: 'inbox_fts', alias: 'inbox_fts' },
    run: { table: 'transcripts_fts', alias: 'f' },
    memory: { table: 'memories_fts', alias: 'memories_fts' },
  };
  /** The indexed text columns of each FTS table (title first), searched for substrings (VM-2061; a key holds none). */
  const columns: Record<SearchType, readonly string[]> = {
    task: ['title', 'description', 'acceptance', 'labels'],
    inbox: ['title', 'context', 'options'],
    run: ['text'],
    memory: ['title', 'body', 'tags'],
  };
  /** The indexed columns stored as JSON: never shown as they are (VM-2765), see {@link jsonHits}. */
  const jsonColumn: Partial<Record<SearchType, string>> = { task: 'labels', inbox: 'options', memory: 'tags' };
  /** Position of each column in its FTS table (the id and, for tasks, the key come first; runs: run_id, seq). */
  const columnIndex = (t: SearchType, column: string): number =>
    columns[t].indexOf(column) + (t === 'task' || t === 'run' ? 2 : 1);
  /** All indexed text of a row, title first, one column per line; empty JSON lists (`[]`) left out of snippets. */
  const doc = (t: SearchType): SQL =>
    sql.raw(columns[t].map((c) => `coalesce(nullif(${fts[t].alias}.${c}, '[]'), '')`).join(` || char(10) || `));
  const containsCond = (t: SearchType, q: SearchQuery): SQL =>
    q.contains.length === 0
      ? sql`1`
      : sql.join(
          q.contains.map((term) => sql`instr(lower(${doc(t)}), ${term}) > 0`),
          sql` AND `,
        );
  const matchCond = (t: SearchType, q: SearchQuery): SQL =>
    q.match === null ? sql`1` : sql`${sql.raw(fts[t].table)} MATCH ${q.match}`;
  /** Rank without an FTS match (substrings only): title hits first, like bm25's title weight. */
  const containsRank = (t: SearchType, q: SearchQuery): SQL => {
    const title = sql.raw(`lower(coalesce(${fts[t].alias}.${columns[t][0]}, ''))`);
    return sql`-1.0 - 10.0 * (${sql.join(
      q.contains.map((term) => sql`(instr(${title}, ${term}) > 0)`),
      sql` + `,
    )})`;
  };
  const rank = (t: SearchType, q: SearchQuery, bm25: string): SQL =>
    q.match === null ? containsRank(t, q) : sql.raw(bm25);
  /**
   * What the snippet is made of ({@link finish}): per text column the FTS snippet, or (substrings only) the whole
   * column, body columns before the title; and the JSON column with its hits marked.
   */
  const hitText = (t: SearchType, q: SearchQuery): SQL => {
    const { table, alias } = fts[t];
    const json = jsonColumn[t];
    const [title, ...body] = columns[t].filter((c) => c !== json) as [string, ...string[]];
    const text = (c: string) =>
      `coalesce(${q.match === null ? `${alias}.${c}` : `snippet(${table}, ${columnIndex(t, c)}, ${MARKS}, '…', 12)`}, '')`;
    const marked = !json
      ? 'NULL'
      : q.match === null
        ? `${alias}.${json}`
        : `highlight(${table}, ${columnIndex(t, json)}, ${MARKS})`;
    return sql.raw(`${[...body, title].map(text).join(' || char(31) || ')} AS texts, ${marked} AS json`);
  };
  /** Snippet and matching labels of a hit: the body text with the most hits, else the title, else the options. */
  const finish = (t: SearchType, { texts, json }: HitText, q: SearchQuery): Pick<SearchHit, 'snippet' | 'labels'> => {
    const parts = texts
      .split(COLUMN_SEP)
      .map((text) => (q.match === null ? cutSnippet(text, q.contains) : markTerms(text, q.contains)));
    const title = parts.pop() ?? '';
    const best = parts.reduce((a, b) => (markCount(b) > markCount(a) ? b : a), '');
    const inJson = jsonHits(json, q.contains);
    const snippet = markCount(best) > 0 ? best : markCount(title) > 0 ? title : '';
    if (t === 'inbox') return { snippet: snippet || inJson.join(' · ') };
    return { snippet, ...(inJson.length > 0 ? { labels: inJson.map(unmark) } : {}) };
  };

  /** How many of the any-words terms a row contains (0 without any-words mode). */
  const matched = (t: SearchType, any: Scope['any']): SQL => {
    if (!any || any.terms.length === 0) return sql`0`;
    const { table, alias } = fts[t];
    return sql.join(
      any.terms.map(
        (term) =>
          sql`(${sql.raw(alias)}.rowid IN (SELECT rowid FROM ${sql.raw(table)} WHERE ${sql.raw(table)} MATCH ${term}))`,
      ),
      sql` + `,
    );
  };
  const coverCond = (t: SearchType, any: Scope['any']): SQL =>
    any && any.terms.length > 0 ? sql`(${matched(t, any)}) >= ${any.min}` : sql`1`;
  const from: Record<SearchType, SQL> = {
    task: sql`tasks_fts JOIN tasks t ON t.id = tasks_fts.id`,
    inbox: sql`inbox_fts JOIN inbox_items i ON i.id = inbox_fts.id`,
    run: sql`transcripts_fts f JOIN runs r ON r.id = f.run_id`,
    memory: sql`memories_fts JOIN memories m ON m.id = memories_fts.id`,
  };
  const where: Record<SearchType, (q: SearchQuery, f: Scope) => SQL> = {
    task: (
      q,
      f,
    ) => sql`${matchCond('task', q)} AND ${containsCond('task', q)} AND ${projectCond(sql`t.project_id`, f.project_id)}
      AND ${sinceCond(sql`t.updated_at`, f.since)} AND ${listCond(sql`t.status`, f.task_status?.in)}
      AND ${listCond(sql`t.status`, f.task_status?.not_in, true)} AND ${coverCond('task', f.any)}`,
    inbox: (
      q,
      f,
    ) => sql`${matchCond('inbox', q)} AND ${containsCond('inbox', q)} AND ${projectCond(sql`i.project_id`, f.project_id)}
      AND ${sinceCond(sql`i.created_at`, f.since)} AND ${listCond(sql`i.status`, f.inbox_status)}
      AND ${coverCond('inbox', f.any)}`,
    run: (
      q,
      f,
    ) => sql`${matchCond('run', q)} AND ${containsCond('run', q)} AND ${projectCond(sql`r.project_id`, f.project_id)}
      AND ${sinceCond(sql`r.created_at`, f.since)} AND ${coverCond('run', f.any)}`,
    memory: (q, f) => sql`${matchCond('memory', q)} AND ${containsCond('memory', q)} AND m.superseded_by IS NULL
      AND ${projectCond(sql`m.project_id`, f.project_id)} AND ${sinceCond(sql`m.created_at`, f.since)}
      AND ${coverCond('memory', f.any)}`,
  };

  return {
    search(q: SearchQuery, filter: SearchFilter): SearchHit[] {
      const limit = filter.limit;
      const any = filter.any;
      type Row = Omit<SearchHit, 'type' | 'matched' | 'words' | 'snippet' | 'labels'> & HitText & { matched: number };
      const found: (Row & { type: SearchType })[] = [];
      if (filter.types.includes('task')) {
        const rows = db.all<Row>(sql`
          SELECT t.id, t.project_id, t.key, t.title, t.status, ${hitText('task', q)},
                 ${rank('task', q, 'bm25(tasks_fts, 0.0, 10.0, 10.0, 1.0, 2.0, 5.0)')} AS rank,
                 ${matched('task', any)} AS matched
          FROM ${from.task} WHERE ${where.task(q, filter)}
          ORDER BY matched DESC, rank, t.id LIMIT ${limit}`);
        found.push(...rows.map((r) => ({ ...r, type: 'task' as const })));
      }
      if (filter.types.includes('inbox')) {
        const rows = db.all<Row>(sql`
          SELECT i.id, i.project_id, NULL AS key, i.title, i.status, ${hitText('inbox', q)},
                 ${rank('inbox', q, 'bm25(inbox_fts, 0.0, 10.0, 1.0, 2.0)')} AS rank, ${matched('inbox', any)} AS matched
          FROM ${from.inbox} WHERE ${where.inbox(q, filter)}
          ORDER BY matched DESC, rank, i.id LIMIT ${limit}`);
        found.push(...rows.map((r) => ({ ...r, type: 'inbox' as const })));
      }
      if (filter.types.includes('run')) {
        // One hit per run (its best entry): picked in SQL over the whole match, so a run with many matching entries
        // hides no other (VM-2473). FTS5 functions do not work next to window functions, hence the materialised ranks.
        const best = db.all<{ entry: number }>(sql`
          WITH hits AS MATERIALIZED (
            SELECT f.rowid AS entry, r.id AS run, f.seq AS seq, ${rank('run', q, 'bm25(transcripts_fts)')} AS rank,
                   ${matched('run', any)} AS matched
            FROM ${from.run} WHERE ${where.run(q, filter)}),
          ranked AS (
            SELECT *, row_number() OVER (PARTITION BY run ORDER BY matched DESC, rank, CAST(seq AS INTEGER)) AS place
            FROM hits)
          SELECT entry FROM ranked WHERE place = 1 ORDER BY matched DESC, rank, run LIMIT ${limit}`);
        // The run's mode, status and first task title come along.
        const rows = db.all<Row & { seq: number }>(sql`
          SELECT r.id, r.project_id, NULL AS key, r.mode AS title, r.status, f.seq AS seq,
                 ${hitText('run', q)}, ${rank('run', q, 'bm25(transcripts_fts)')} AS rank,
                 ${matched('run', any)} AS matched
          FROM ${from.run}
          WHERE ${matchCond('run', q)} AND f.rowid IN (SELECT value FROM json_each(${JSON.stringify(best.map((b) => b.entry))}))`);
        found.push(...rows.map((r) => ({ ...r, seq: Number(r.seq), type: 'run' as const })));
      }
      if (filter.types.includes('memory')) {
        const rows = db.all<Row>(sql`
          SELECT m.id, m.project_id, NULL AS key, m.title, m.kind AS status, ${hitText('memory', q)},
                 ${rank('memory', q, 'bm25(memories_fts, 0.0, 10.0, 1.0, 5.0)')} AS rank,
                 ${matched('memory', any)} AS matched
          FROM ${from.memory} WHERE ${where.memory(q, filter)}
          ORDER BY matched DESC, rank, m.id LIMIT ${limit}`);
        found.push(...rows.map((r) => ({ ...r, type: 'memory' as const })));
      }
      // The order of the queries above, so every page is cut from one list (VM-2473).
      // Any-words mode: more shared words first, then bm25; `matched`/`words` only then.
      const out = found.map(({ matched: n, texts, json, ...rest }): SearchHit => {
        const hit = { ...rest, ...finish(rest.type, { texts, json }, q) };
        return any ? { ...hit, matched: Number(n), words: any.terms.length } : hit;
      });
      return out
        .sort((a, b) => (b.matched ?? 0) - (a.matched ?? 0) || a.rank - b.rank || a.id.localeCompare(b.id))
        .slice(0, limit);
    },

    /**
     * Hits per type over the whole match (VM-699), independent of `limit`: what the type chips show. Runs count once
     * per run. Each count stops at {@link SEARCH_COUNT_CAP}. `pinnedTask` (a task found by its key) counts once more
     * unless the words match it anyway.
     */
    count(
      q: SearchQuery,
      filter: Omit<SearchFilter, 'limit'>,
      pinnedTask?: string,
    ): Partial<Record<SearchType, number>> {
      const out: Partial<Record<SearchType, number>> = {};
      for (const t of filter.types) {
        const id = t === 'run' ? sql`DISTINCT r.id` : sql`1`;
        const row = db.get<{ n: number }>(sql`
          SELECT count(*) AS n FROM (SELECT ${id} FROM ${from[t]} WHERE ${where[t](q, filter)}
                                     LIMIT ${SEARCH_COUNT_CAP})`);
        out[t] = Number(row?.n ?? 0);
      }
      if (pinnedTask !== undefined && out.task !== undefined && out.task < SEARCH_COUNT_CAP) {
        const hit = db.get(sql`SELECT 1 FROM ${from.task} WHERE ${where.task(q, filter)} AND t.id = ${pinnedTask}`);
        if (!hit) out.task += 1;
      }
      return out;
    },
  };
}

export type SearchRepository = ReturnType<typeof searchRepository>;

const markCount = (text: string): number => text.split(SEARCH_MARK_START).length - 1;
const unmark = (text: string): string => text.replaceAll(SEARCH_MARK_START, '').replaceAll(SEARCH_MARK_END, '');

/**
 * The texts of a JSON column (labels and tags: strings; inbox options: their labels and descriptions) that hold a hit,
 * hits marked (VM-2765). `json` may carry hit delimiters already (FTS5 `highlight`); a phrase over two entries starts
 * in one and ends in the next, so both count. Hits only in a JSON key or an option's key give nothing.
 */
export function jsonHits(json: string | null, terms: readonly string[] = []): string[] {
  if (!json) return [];
  let values: unknown;
  try {
    values = JSON.parse(json);
  } catch {
    // A delimiter inside an escape sequence (`\\n`): read the text without the marks.
    try {
      values = JSON.parse(unmark(json));
    } catch {
      return [];
    }
  }
  if (!Array.isArray(values)) return [];
  const texts = values.flatMap((v: unknown): unknown[] => {
    if (typeof v !== 'object' || v === null) return [v];
    const option = v as { label?: unknown; description?: unknown };
    return [option.label, option.description];
  });
  return texts
    .filter((v): v is string => typeof v === 'string')
    .map((v) => markTerms(v, terms))
    .filter((v) => v.includes(SEARCH_MARK_START) || v.includes(SEARCH_MARK_END));
}

/** Characters of context on each side of a substring hit in a snippet built without FTS (VM-2061). */
const SNIPPET_CONTEXT = 32;

/**
 * Marks every occurrence of the substring terms (lower-cased) in `text` with the hit delimiters (VM-2061), outside
 * hits already marked (an FTS snippet marks its own terms).
 */
export function markTerms(text: string, terms: readonly string[]): string {
  if (terms.length === 0 || !text) return text;
  const lower = text.toLowerCase();
  // Lower-casing keeps UTF-16 offsets for the text this applies to (CJK, emoji, ASCII); otherwise mark nothing.
  if (lower.length !== text.length) return text;
  const marked = new Array<boolean>(text.length).fill(false);
  let inHit = false;
  const taken = new Array<boolean>(text.length).fill(false);
  for (let i = 0; i < text.length; i++) {
    if (text[i] === SEARCH_MARK_START) inHit = true;
    taken[i] = inHit;
    if (text[i] === SEARCH_MARK_END) inHit = false;
  }
  for (const term of terms) {
    for (let at = lower.indexOf(term); at >= 0; at = lower.indexOf(term, at + term.length)) {
      if (taken.slice(at, at + term.length).some(Boolean)) continue;
      for (let i = at; i < at + term.length; i++) marked[i] = true;
    }
  }
  let out = '';
  for (let i = 0; i < text.length; i++) {
    if (marked[i] && !marked[i - 1]) out += SEARCH_MARK_START;
    out += text[i];
    if (marked[i] && !marked[i + 1]) out += SEARCH_MARK_END;
  }
  return out;
}

/**
 * A snippet of a row's whole text (VM-2061: substring-only queries, where FTS5 builds none): one line around the first
 * hit, {@link SNIPPET_CONTEXT} characters each side, cut ends shown as `…`, the hits marked.
 */
export function cutSnippet(text: string, terms: readonly string[]): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  const lower = flat.toLowerCase();
  const hits = terms.map((t) => lower.indexOf(t)).filter((i) => i >= 0);
  const first = hits.length > 0 ? Math.min(...hits) : 0;
  let start = Math.max(0, first - SNIPPET_CONTEXT);
  let end = Math.min(flat.length, first + (terms[0]?.length ?? 0) + SNIPPET_CONTEXT * 2);
  // Never cut an emoji (a surrogate pair) in half.
  if (start > 0 && /[\udc00-\udfff]/.test(flat[start] ?? '')) start--;
  if (end < flat.length && /[\udc00-\udfff]/.test(flat[end] ?? '')) end++;
  const cut = flat.slice(start, end);
  return `${start > 0 ? '…' : ''}${markTerms(cut, terms)}${end < flat.length ? '…' : ''}`;
}

/**
 * Transcript search index (task VM-9, migration 0067): the text parts of transcript entries in `transcripts_fts`,
 * `transcript_index` = the last seq indexed per run. Triggers on it keep
 * `transcripts_fts_ids`, the rowids of a run's rows (`run_id` is unindexed in FTS5; migration 0174, VM-3104), so write
 * it after the rows, in the same transaction.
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
    /** Drops a run's rows (its transcript was deleted); a trigger removes the search rows with it. */
    remove(runId: string): void {
      db.run(sql`DELETE FROM transcript_index WHERE run_id = ${runId}`);
    },
  };
}

export type TranscriptIndexRepository = ReturnType<typeof transcriptIndexRepository>;
