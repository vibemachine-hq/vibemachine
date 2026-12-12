import { DUPLICATES_WINDOW_MINUTES, type Task, type TaskStatus } from '@vibem/shared';

/**
 * Duplicate detection on task create (task VM-1021): a lexical check of a new task's title and description against
 * the open tasks of its project — normalised exact title, else character-trigram similarity of the titles, nudged up by
 * word overlap of the descriptions. No LLM, no network: plain string arithmetic, cheap enough for every create.
 */

/** Statuses that no longer count as open work: a new task like one of them is not a duplicate. */
const CLOSED: ReadonlySet<TaskStatus> = new Set<TaskStatus>(['done', 'cancelled']);

/** Effective `duplicates.*` config of a project. */
export interface DuplicateSettings {
  /** Off = no check at all (no refusal, no warning, no same-run idempotency). */
  enabled: boolean;
  /** Similarity (0–1) from which an open task counts as a duplicate; null = only normalised exact titles. */
  threshold: number | null;
  /** A run repeating a create of the same title within this many seconds gets its first task back (0 = off). */
  window_seconds: number;
}

export const DEFAULT_DUPLICATE_SETTINGS: DuplicateSettings = {
  enabled: true,
  threshold: 0.85,
  window_seconds: DUPLICATES_WINDOW_MINUTES * 60,
};

/** At most this many candidates in a refusal or warning. */
export const MAX_CANDIDATES = 5;

/** Descriptions are compared on their first this-many characters (long bodies add noise, not signal). */
const DESCRIPTION_CHARS = 4000;

/** A description needs this many distinct words before its overlap counts. */
const MIN_DESCRIPTION_WORDS = 5;

export interface DuplicateCandidate {
  id: string;
  key: string;
  title: string;
  status: TaskStatus;
  /** 1 = the same title after normalisation. */
  score: number;
  /** Whether the normalised titles are equal. */
  exact: boolean;
}

/** Lower case, accents and punctuation dropped, whitespace collapsed: "Fix: Login  bug!" → "fix login bug". */
export function normalizeTitle(title: string): string {
  return title
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function trigrams(normalized: string): Set<string> {
  const padded = ` ${normalized} `;
  const out = new Set<string>();
  const chars = [...padded];
  for (let i = 0; i + 3 <= chars.length; i++) out.add(chars.slice(i, i + 3).join(''));
  return out;
}

function words(text: string): Set<string> {
  return new Set(
    normalizeTitle(text.slice(0, DESCRIPTION_CHARS))
      .split(' ')
      .filter((w) => [...w].length >= 3),
  );
}

/** Sørensen–Dice coefficient of two sets (0 when both are empty). */
function dice(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  for (const x of small) if (large.has(x)) shared++;
  return (2 * shared) / (a.size + b.size);
}

/** A prepared draft (title + description), so one create compares against many tasks without recomputing. */
export interface Draft {
  normalized: string;
  grams: Set<string>;
  words: Set<string>;
}

export function draftOf(title: string, description = ''): Draft {
  const normalized = normalizeTitle(title);
  return { normalized, grams: trigrams(normalized), words: words(description) };
}

/**
 * Similarity of two drafts, 0–1: the trigram Dice of the titles; when both descriptions have enough words, a mix with
 * their word overlap may raise it (never lower it — the same title with another description is still the same task).
 */
export function similarity(a: Draft, b: Draft): number {
  if (a.normalized === b.normalized) return 1;
  const title = dice(a.grams, b.grams);
  if (a.words.size < MIN_DESCRIPTION_WORDS || b.words.size < MIN_DESCRIPTION_WORDS) return title;
  return Math.max(title, 0.6 * title + 0.4 * dice(a.words, b.words));
}

/** Drafts of stored tasks by `id:version` (a task's text changes only with its version), so creates stay cheap. */
const DRAFTS = new Map<string, Draft>();
const DRAFT_CACHE_MAX = 20_000;

function taskDraft(t: Task): Draft {
  const key = `${t.id}:${t.version}`;
  let d = DRAFTS.get(key);
  if (!d) {
    if (DRAFTS.size >= DRAFT_CACHE_MAX) DRAFTS.clear();
    d = draftOf(t.title, t.description);
    DRAFTS.set(key, d);
  }
  return d;
}

/**
 * The open tasks of `tasks` a new task with this title/description duplicates: exact normalised titles always, others
 * from `threshold` on; best first, at most {@link MAX_CANDIDATES}.
 */
export function findDuplicates(
  tasks: readonly Task[],
  title: string,
  description: string | undefined,
  threshold: number | null,
): DuplicateCandidate[] {
  const draft = draftOf(title, description);
  if (!draft.normalized) return [];
  const out: DuplicateCandidate[] = [];
  for (const t of tasks) {
    if (CLOSED.has(t.status)) continue;
    const other = taskDraft(t);
    const exact = other.normalized === draft.normalized;
    const score = exact ? 1 : similarity(draft, other);
    if (exact || (threshold !== null && score >= threshold)) {
      out.push({
        id: t.id,
        key: t.key,
        title: t.title,
        status: t.status,
        score: Math.round(score * 1000) / 1000,
        exact,
      });
    }
  }
  return out
    .sort((a, b) => b.score - a.score || Number(b.exact) - Number(a.exact) || a.key.localeCompare(b.key))
    .slice(0, MAX_CANDIDATES);
}

/**
 * The task a run already created with the same normalised title within `windowSeconds` (oldest first) — a repeated
 * create returns it instead of a second task.
 */
export function repeatedCreate(
  tasks: readonly Task[],
  createdBy: string,
  title: string,
  windowSeconds: number,
  now: number,
): Task | undefined {
  if (windowSeconds <= 0) return undefined;
  const normalized = normalizeTitle(title);
  if (!normalized) return undefined;
  const since = now - windowSeconds * 1000;
  return tasks
    .filter((t) => t.created_by === createdBy && Date.parse(t.created_at) >= since)
    .filter((t) => normalizeTitle(t.title) === normalized)
    .sort((a, b) => a.created_at.localeCompare(b.created_at))[0];
}
