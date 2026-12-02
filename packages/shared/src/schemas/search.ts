import { z } from 'zod';
import { Ulid } from './common.js';
import { named } from './registry.js';

/** Searchable entity types (SPEC §4.11 / UI "Search"); `run` = the text of run transcripts (task VM-9). */
export const SEARCH_TYPES = ['task', 'inbox', 'memory', 'run'] as const;
export const SearchType = named('SearchType', z.enum(SEARCH_TYPES));
export type SearchType = z.infer<typeof SearchType>;

/**
 * Hit delimiters of `SearchHit.snippet` (task VM-359): Unicode private-use characters, so Markdown in the indexed
 * text (`**bold**`) can never be mistaken for a hit. A client wraps the text between them in `<mark>`.
 */
export const SEARCH_MARK_START = '\uE000';
export const SEARCH_MARK_END = '\uE001';

/** `GET /search` */
export const SearchQuery = z.object({
  /** Words to find (prefix-matched, all must occur); a task key (`SM-12`) also finds that task first. */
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
  limit: z.coerce.number().int().min(1).max(100).optional(),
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
    /** Matching excerpt with each hit between `SEARCH_MARK_START` (U+E000) and `SEARCH_MARK_END` (U+E001). */
    snippet: z.string(),
    /** bm25 rank (lower = better), comparable across types. */
    rank: z.number(),
  }),
  'One typed search result',
);
export type SearchHit = z.infer<typeof SearchHit>;

export const SearchResult = named('SearchResult', z.object({ items: z.array(SearchHit) }));
export type SearchResult = z.infer<typeof SearchResult>;
