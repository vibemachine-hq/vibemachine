import { DUPLICATES_WINDOW_MINUTES, type Task, type TaskStatus } from '@vibem/shared';
import { handoffFailingTests } from '../git/ci-logs.js';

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

/*
 * Red tests filed twice (task VM-1898): with several runs in parallel, each sees the same failing test on the merge
 * branch and files a bug, while the first one's fix is in review or done but not merged yet. A bug or test task a run
 * or controller files is compared by the tests it names — test files (`foo.test.ts`, `e2e/x.spec.ts`) and quoted test
 * titles — and by a lower title similarity, against open tasks, tasks in review or verified, and tasks done in the last
 * {@link RECENT_DONE_HOURS} hours. Candidates make the create ask for `not_duplicate` or a note on the existing task.
 */

/** Task types this check applies to. */
export const RED_TEST_TYPES: ReadonlySet<string> = new Set(['bug', 'test']);

/** Done tasks this recent still count: their fix may not have reached the merge branch yet. */
export const RECENT_DONE_HOURS = 72;

/** Title similarity (0–1) from which two bug/test tasks count as the same red test without a shared test name. */
export const RED_TEST_SIMILARITY = 0.6;

const TEST_FILE = /[\w@./-]*?[\w-]+\.(?:test|spec|it\.test|e2e\.test|contract\.test|qa)\.[cm]?[jt]sx?\b/gi;
/** A quoted test title: 'x', "x" or `x` (12+ characters, not a path or a command). */
const QUOTED = /(['"`‘“])([^'"`’”\n]{12,160})(?:['"`’”])/g;

/** The tests a text names: test file names (without directories) and quoted test titles, normalised. */
export function testRefs(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.matchAll(TEST_FILE)) out.add(`file:${m[0].split('/').pop()!.toLowerCase()}`);
  for (const m of text.matchAll(QUOTED)) {
    const inner = m[2]!.trim();
    if (/^[\w@./-]+$/.test(inner) || /^(vibem|pnpm|npm|git|node)\s/.test(inner)) continue;
    const n = normalizeTitle(inner);
    if (n.split(' ').length >= 3) out.add(`name:${n}`);
  }
  return out;
}

export interface RedTestCandidate extends DuplicateCandidate {
  /** The test files and titles both tasks name (`file:x.test.ts`, `name:…`). */
  shared: string[];
}

/**
 * Tasks a new bug/test task about a red test may repeat (VM-1898): open, in review or verified, or done in the last
 * {@link RECENT_DONE_HOURS} hours, naming one of the same tests (a CI task also by the failing tests of the job logs in
 * its handoff, VM-1968) or with a title similarity of at least
 * {@link RED_TEST_SIMILARITY} to another bug/test task. Shared tests first, then similarity; at most
 * {@link MAX_CANDIDATES}.
 */
export function findRedTestDuplicates(
  tasks: readonly Task[],
  title: string,
  description: string | undefined,
  now: number,
): RedTestCandidate[] {
  const refs = testRefs(`${title}\n${description ?? ''}`);
  const draft = draftOf(title, description);
  if (!draft.normalized) return [];
  const since = now - RECENT_DONE_HOURS * 3600_000;
  const out: RedTestCandidate[] = [];
  for (const t of tasks) {
    if (t.status === 'cancelled') continue;
    if (t.status === 'done' && !(t.done_at && Date.parse(t.done_at) >= since)) continue;
    // A CI task names its failing tests in the handoff its job logs were added to (VM-1968).
    const failing = t.labels.includes('ci') && t.handoff ? handoffFailingTests(t.handoff).join('\n') : '';
    const theirs = testRefs(`${t.title}\n${t.description ?? ''}\n${failing}`);
    const shared = [...refs].filter((r) => theirs.has(r));
    const other = taskDraft(t);
    const exact = other.normalized === draft.normalized;
    const score = exact ? 1 : similarity(draft, other);
    if (shared.length === 0 && !(RED_TEST_TYPES.has(t.type) && score >= RED_TEST_SIMILARITY)) continue;
    out.push({
      id: t.id,
      key: t.key,
      title: t.title,
      status: t.status,
      score: Math.round(score * 1000) / 1000,
      exact,
      shared,
    });
  }
  return out
    .sort((a, b) => b.shared.length - a.shared.length || b.score - a.score || a.key.localeCompare(b.key))
    .slice(0, MAX_CANDIDATES);
}

/** One line per candidate for a refusal: `VM-12 (review; same test file foo.test.ts): title`. */
export function redTestLines(candidates: readonly RedTestCandidate[]): string[] {
  return candidates.map((c) => {
    const why = c.shared.length
      ? `same ${c.shared.map((s) => (s.startsWith('file:') ? `test file ${s.slice(5)}` : `test "${s.slice(5)}"`)).join(', ')}`
      : `similar title ${c.score}`;
    return `${c.key} (${c.status}; ${why}): ${c.title}`;
  });
}
