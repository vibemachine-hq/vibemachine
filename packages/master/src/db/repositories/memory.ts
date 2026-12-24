import type { Memory, MemoryKind, MemorySource } from '@vibem/shared';
import { and, desc, eq, sql } from 'drizzle-orm';
import { memories } from '../schema.js';
import { defined, hasKeys, type RepoContext, bump } from './context.js';

export interface MemoryInput {
  project_id: string;
  kind: MemoryKind;
  title: string;
  body?: string;
  tags?: string[];
  task_ids?: string[];
  source: MemorySource;
  keep?: boolean;
  until?: string | null;
  until_task_id?: string | null;
  lane_id?: string | null;
}

export type MemoryUpdate = Partial<
  Pick<
    Memory,
    | 'title'
    | 'body'
    | 'tags'
    | 'task_ids'
    | 'superseded_by'
    | 'stale_at'
    | 'stale_reason'
    | 'keep'
    | 'until'
    | 'until_task_id'
    | 'lane_id'
    | 'reviewed_at'
  >
>;

export interface MemoryListFilter {
  kind?: MemoryKind;
  /** Entries carrying this tag. */
  tag?: string;
  /** Hide entries that have been superseded or went stale (VM-1595). */
  current_only?: boolean;
  /** Hide superseded entries only (stale ones stay listed). */
  hide_superseded?: boolean;
  /** Hide stale entries only (superseded ones stay listed). */
  hide_stale?: boolean;
  /** Only superseded or stale entries. */
  retired_only?: boolean;
}

export function memoryRepository({ db, newId, now }: RepoContext) {
  return {
    create(input: MemoryInput): Memory {
      return db
        .insert(memories)
        .values({
          id: newId(),
          project_id: input.project_id,
          kind: input.kind,
          title: input.title,
          body: input.body ?? '',
          tags: input.tags ?? [],
          task_ids: input.task_ids ?? [],
          source: input.source,
          created_at: now(),
          superseded_by: null,
          superseded_at: null,
          stale_at: null,
          stale_reason: null,
          keep: input.keep ?? false,
          until: input.until ?? null,
          until_task_id: input.until_task_id ?? null,
          lane_id: input.lane_id ?? null,
          reviewed_at: null,
        })
        .returning()
        .get();
    },

    get(id: string): Memory | undefined {
      return db.select().from(memories).where(eq(memories.id, id)).get();
    },

    /** Newest first. */
    list(projectId: string, filter: MemoryListFilter = {}): Memory[] {
      const rows = db
        .select()
        .from(memories)
        .where(and(eq(memories.project_id, projectId), filter.kind ? eq(memories.kind, filter.kind) : undefined))
        .orderBy(desc(memories.created_at), desc(memories.id))
        .all();
      const hideSuperseded = filter.current_only || filter.hide_superseded;
      const hideStale = filter.current_only || filter.hide_stale;
      return rows.filter(
        (m) =>
          (filter.tag === undefined || m.tags.includes(filter.tag)) &&
          (!hideSuperseded || m.superseded_by === null) &&
          (!hideStale || m.stale_at === null) &&
          (!filter.retired_only || m.superseded_by !== null || m.stale_at !== null),
      );
    },

    /**
     * Full-text search in a project (FTS5, migration 0011): ids with their bm25 rank, best first (title weighs most,
     * then tags, then body). `match` is an FTS5 query (build it with {@link ftsQuery}) or a {@link SearchQuery}, whose
     * substrings (VM-2061: CJK words, emoji) must occur in the title, body or tags; without an FTS query title hits
     * rank first.
     */
    search(
      projectId: string,
      match: string | SearchQuery,
      only?: { kind: MemoryKind; current: true; limit: number },
    ): { id: string; rank: number }[] {
      const q: SearchQuery = typeof match === 'string' ? { match, contains: [] } : match;
      // `only` (VM-1765): current entries of one kind, the best `limit`.
      const narrow = only ? sql` AND m.kind = ${only.kind} AND m.superseded_by IS NULL AND m.stale_at IS NULL` : sql``;
      const limit = only ? sql` LIMIT ${only.limit}` : sql``;
      const text = sql`lower(coalesce(memories_fts.title, '') || char(10) || coalesce(memories_fts.body, '') || char(10) || coalesce(memories_fts.tags, ''))`;
      const contains = q.contains.map((term) => sql` AND instr(${text}, ${term}) > 0`);
      const rank =
        q.match === null
          ? sql`-1.0 - 10.0 * (${sql.join(
              q.contains.map((term) => sql`(instr(lower(coalesce(memories_fts.title, '')), ${term}) > 0)`),
              sql` + `,
            )})`
          : sql`bm25(memories_fts, 0.0, 10.0, 1.0, 5.0)`;
      const matchCond = q.match === null ? sql`1` : sql`memories_fts MATCH ${q.match}`;
      return db.all<{ id: string; rank: number }>(sql`
        SELECT m.id AS id, ${rank} AS rank
        FROM memories_fts JOIN memories m ON m.id = memories_fts.id
        WHERE ${matchCond}${sql.join(contains, sql``)} AND m.project_id = ${projectId}${narrow}
        ORDER BY rank, m.id${limit}`);
    },

    update(id: string, patch: MemoryUpdate): Memory | undefined {
      const values = defined(patch);
      if (!hasKeys(values)) return this.get(id);
      // Every way to supersede an entry comes through here (VM-2387). Another replacement keeps the date; the date of a
      // replacement that was deleted (the foreign key clears only `superseded_by`) does not count for the next one.
      const superseded =
        patch.superseded_by === undefined
          ? {}
          : {
              superseded_at:
                patch.superseded_by === null
                  ? null
                  : sql<string>`CASE WHEN ${memories.superseded_by} IS NULL THEN ${now()} ELSE coalesce(${memories.superseded_at}, ${now()}) END`,
            };
      return db
        .update(memories)
        .set({ ...values, ...superseded, ...bump() })
        .where(eq(memories.id, id))
        .returning()
        .get();
    },

    delete(id: string): boolean {
      return db.delete(memories).where(eq(memories.id, id)).run().changes > 0;
    },
  };
}

export type MemoryRepository = ReturnType<typeof memoryRepository>;

/**
 * Turns free text into a safe FTS5 query: every word (letters/digits in any script) becomes a quoted prefix term,
 * all terms must match. Returns null when the text has no words. FTS5 operators in the input have no effect.
 */
export function ftsQuery(text: string): string | null {
  const words = text.match(/[\p{L}\p{N}_]+/gu) ?? [];
  if (words.length === 0) return null;
  return words
    .slice(0, 32)
    .map((w) => `"${w}"*`)
    .join(' ');
}

/**
 * Characters of scripts written without spaces between words (Han, kana, Hangul, Thai, …) and emoji (VM-2061). The
 * FTS5 tokenizer (unicode61) keeps a run of such letters as one token and drops emoji, so a word inside a run or an
 * emoji is never a token: those query words match as substrings instead ({@link searchQuery}).
 */
const UNSPACED =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Bopomofo}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}\p{Script=Tibetan}\p{Extended_Pictographic}]/u;
/** Query words: letters, digits, marks (variation selectors too) and emoji with their joiners and modifiers. */
const QUERY_WORD = /(?:[\p{L}\p{N}\p{M}_\p{Extended_Pictographic}\p{Emoji_Modifier}]|\u200d)+/gu;

/** A search query (VM-2061): an FTS5 query over the words the tokenizer keeps, plus substrings every hit contains. */
export interface SearchQuery {
  /** {@link ftsQuery} of the spaced words; null when the query has only unspaced words or emoji. */
  match: string | null;
  /** Lower-cased runs of unspaced letters or emoji, each matched as a substring (all of them must occur). */
  contains: string[];
}

/**
 * Splits free text into a {@link SearchQuery} (VM-2061): a word holding a CJK (or other unspaced-script) letter or an
 * emoji becomes a substring term, the other words FTS5 prefix terms as in {@link ftsQuery}. Null without any word.
 */
export function searchQuery(text: string): SearchQuery | null {
  const spaced: string[] = [];
  const contains: string[] = [];
  for (const word of text.match(QUERY_WORD) ?? []) {
    if (UNSPACED.test(word)) {
      const term = word.replace(/\ufe0f/g, '').toLowerCase();
      if (term && !contains.includes(term)) contains.push(term);
    } else {
      spaced.push(word);
    }
  }
  const match = ftsQuery(spaced.join(' '));
  if (match === null && contains.length === 0) return null;
  return { match, contains: contains.slice(0, 8) };
}

/**
 * Common English words a draft title carries without meaning (task VM-891): left out of an any-words search so that
 * "the", "in" or "when" do not count as shared words.
 */
const STOP_WORDS = new Set(
  (
    'a an and are as at be but by can do does for from has have if in into is it its no not of on or so than that the ' +
    'then there these this to was were when where which while with without'
  ).split(' '),
);

/**
 * The distinct words of free text as quoted FTS5 prefix terms (task VM-891: any-words search), stop words left out
 * unless nothing else is left; at most 32. A trailing `s` of a word of four letters or more is dropped, so that a prefix term finds
 * the singular too ("playlists" → `"playlist"*`).
 */
export function ftsTerms(text: string): string[] {
  const words = [...new Set((text.match(/[\p{L}\p{N}_]+/gu) ?? []).map((w) => w.toLowerCase()))];
  const meaningful = words.filter((w) => !STOP_WORDS.has(w));
  const stems = (meaningful.length > 0 ? meaningful : words).map((w) =>
    w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w,
  );
  return [...new Set(stems)].slice(0, 32).map((w) => `"${w}"*`);
}
