import { z } from 'zod';
import { QueryFlag, Ulid } from './common.js';
import { named } from './registry.js';

/** Searchable entity types (SPEC §4.11 / UI "Search"); `run` = the text of run transcripts (task VM-9). */
export const SEARCH_TYPES = ['task', 'inbox', 'memory', 'run'] as const;
export const SearchType = named('SearchType', z.enum(SEARCH_TYPES));
export type SearchType = z.infer<typeof SearchType>;

/** `GET /search` */
export const SearchQuery = z.object({
  /**
   * Words to find (prefix-matched; all must occur, or about half with `match=any`); a task key (`SM-12`) also finds
   * that task first.
   */
  q: z.string().trim().min(1).max(500),
  /** Comma-separated subset of `task,inbox,memory,run` (default all). */
  types: z
    .string()
    .transform((s, ctx) => {
      const list = [
        ...new Set(
          s
            .split(',')
            .map((t) => t.trim())
            .filter(Boolean),
        ),
      ];
      for (const t of list) {
        if (!(SEARCH_TYPES as readonly string[]).includes(t)) {
          ctx.addIssue({ code: 'custom', message: `unknown type ${t.slice(0, 20)} (task, inbox, memory, run)` });
          return z.NEVER;
        }
      }
      return list as SearchType[];
    })
    .optional(),
  /** Restrict to a project (slug or ULID); project controllers are always restricted to theirs. */
  project: z.string().optional(),
  /** Only items changed (tasks) or created (inbox, memory) at or after this time (task 385). */
  since: z.iso.datetime().optional(),
  /**
   * Only tasks and inbox items with one of these statuses (comma list, task VM-891); memory and run hits are not
   * filtered by it.
   */
  status: z
    .string()
    .transform((s) => [
      ...new Set(
        s
          .split(',')
          .map((t) => t.trim())
          .filter(Boolean),
      ),
    ])
    .optional(),
  /**
   * `true`: only open work (task VM-891): tasks in every status except done and cancelled, open inbox items; memory
   * and run hits are not filtered by it. Not together with `status`.
   */
  open: QueryFlag.optional(),
  /**
   * `all` (default): every word must occur. `any` (task VM-891): any word may occur; a hit needs at least `min_match`
   * of the distinct words (default about half, common English stop words left out) and hits sharing more words rank
   * first. For duplicate search with a draft title.
   */
  match: z.enum(['all', 'any']).optional(),
  /** With `match=any`: the fewest distinct query words a hit must contain (default about half of them). */
  min_match: z.coerce.number().int().min(1).max(32).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  /** Merged hits to skip (VM-699: the search screen's Load more); `offset + limit` at most `SEARCH_COUNT_CAP`. */
  offset: z.coerce.number().int().min(0).max(900).optional(),
});
export type SearchQuery = z.input<typeof SearchQuery>;

export const SearchHit = named(
  'SearchHit',
  z.object({
    type: SearchType,
    id: Ulid,
    project_id: Ulid.nullable(),
    /** Task key (`SM-12`) for tasks, null otherwise. */
    key: z.string().nullable(),
    title: z.string(),
    /** Task/inbox status, memory kind or run status. */
    status: z.string(),
    /** Run hits (task VM-9): the transcript entry that matched best (the run's title is its mode). */
    seq: z.int().optional(),
    /**
     * Matching excerpt with each hit between `SEARCH_MARK_START` (U+E000) and `SEARCH_MARK_END` (U+E001); empty when
     * only labels, tags or the key match.
     */
    snippet: z.string(),
    /** The task labels or memory tags that match (VM-2765), as plain text; left out when none does. */
    labels: z.array(z.string()).optional(),
    /** bm25 rank (lower = better), comparable across types. */
    rank: z.number(),
    /** With `match=any` (task VM-891): how many of the distinct query words the hit contains, and of how many. */
    matched: z.int().min(0).optional(),
    words: z.int().min(0).optional(),
  }),
  'One typed search result',
);
export type SearchHit = z.infer<typeof SearchHit>;

/** Per-type hit counts stop here (VM-699): a count equal to it reads "1000+". */
export const SEARCH_COUNT_CAP = 1000;

export const SearchResult = named(
  'SearchResult',
  z.object({
    items: z.array(SearchHit),
    /**
     * Hits per requested type over the whole match, regardless of `limit`/`offset` (VM-699), each capped at
     * `SEARCH_COUNT_CAP`. Runs count once per run. A pinned task key (`SM-12`) is not counted twice.
     */
    counts: z.partialRecord(SearchType, z.int().min(0)),
  }),
);
export type SearchResult = z.infer<typeof SearchResult>;
