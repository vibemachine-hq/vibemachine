/**
 * Similar decisions (VM-1765): a new decision is compared with the project's current decisions by the meaningful words
 * they share, so the writer can mark older ones it replaces as superseded instead of leaving two contradicting
 * decisions current side by side.
 */
import type { Memory, MemorySimilar } from '@vibem/shared';
import { wordStems } from '../db/repositories/memory.js';

/** At most this many similar decisions are offered. */
export const SIMILAR_LIMIT = 5;
/** Fewer shared words than this is chance, not similarity. */
const MIN_SHARED = 2;
/** The least similarity score offered (see {@link similarity}). */
const MIN_SCORE = 0.2;
/** Only the start of a long body counts (the gist; keeps long run notes from matching everything). */
const BODY_CHARS = 2000;

/** The words an entry is compared by: its title's twice (a title says what it is about), then its body's start. */
function wordsOf(e: Pick<Memory, 'title' | 'body'>): { title: Set<string>; all: Set<string> } {
  const title = new Set(wordStems(e.title));
  return { title, all: new Set([...title, ...wordStems(e.body.slice(0, BODY_CHARS))]) };
}

/**
 * How alike two entries are, 0–1: the shared words over the geometric mean of both word counts (Ochiai), where a
 * word both titles share counts double. `shared` is the number of distinct shared words.
 */
export function similarity(
  a: Pick<Memory, 'title' | 'body'>,
  b: Pick<Memory, 'title' | 'body'>,
): { score: number; shared: number } {
  const wa = wordsOf(a);
  const wb = wordsOf(b);
  if (wa.all.size === 0 || wb.all.size === 0) return { score: 0, shared: 0 };
  let shared = 0;
  let weight = 0;
  for (const w of wa.all) {
    if (!wb.all.has(w)) continue;
    shared += 1;
    weight += wa.title.has(w) && wb.title.has(w) ? 2 : 1;
  }
  const score = Math.min(1, weight / Math.sqrt(wa.all.size * wb.all.size));
  return { score: Math.round(score * 100) / 100, shared };
}

/**
 * The current decisions most like `entry`, best first (at most {@link SIMILAR_LIMIT}): at least two shared words and a
 * score of at least 0.2; `entry` itself is left out.
 */
export function similarDecisions(
  entry: Pick<Memory, 'id' | 'title' | 'body'>,
  current: readonly Memory[],
  limit = SIMILAR_LIMIT,
): MemorySimilar[] {
  return current
    .filter((m) => m.id !== entry.id && m.kind === 'decision' && m.superseded_by === null && m.stale_at === null)
    .map((m) => ({ m, ...similarity(entry, m) }))
    .filter((x) => x.shared >= MIN_SHARED && x.score >= MIN_SCORE)
    .sort((x, y) => y.score - x.score || y.m.created_at.localeCompare(x.m.created_at) || x.m.id.localeCompare(y.m.id))
    .slice(0, limit)
    .map(({ m, score }) => ({ id: m.id, title: m.title, created_at: m.created_at, score }));
}
