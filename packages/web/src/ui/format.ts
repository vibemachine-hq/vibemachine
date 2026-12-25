/** Formatting helpers shared by the screens (times, tokens, money, actors). English only. */

/** "just now", "5 min ago", "3 h ago", "2 d ago" — relative to `now` (ms). */
export function ago(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return '—';
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (s < 45) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 36) return `${h} h ago`;
  return `${Math.round(h / 24)} d ago`;
}

/** "in 5 min", "in 3 h", "in 2 d" — future relative to `now` (ms). */
export function until(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return '—';
  const s = Math.max(0, Math.round((Date.parse(iso) - now) / 1000));
  if (s < 45) return 'soon';
  const m = Math.round(s / 60);
  if (m < 60) return `in ${m} min`;
  const h = Math.round(m / 60);
  if (h < 36) return `in ${h} h`;
  return `in ${Math.round(h / 24)} d`;
}

/** Clock time `14:05` in the browser's zone, always 24 h (a 12 h locale's `09:40 PM` overflows the time columns). */
export function clock(iso: string): string {
  return new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
}

/** Full local date and time for tooltips, e.g. `26 Nov 2026, 21:04` (never a raw ISO string, task 347). */
export function fullTime(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

/** `12 Dec`; a day of another year than `now` names it: `12 Dec 2025`. */
export function shortDay(iso: string, now = Date.now()): string {
  const d = new Date(iso);
  const thisYear = d.getFullYear() === new Date(now).getFullYear();
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', ...(thisYear ? {} : { year: 'numeric' }) });
}

/** `1 tool`, `3 tools` — count with a singular or plural noun (`plural` defaults to noun + "s"). */
export function plural(n: number, noun: string, pluralNoun = `${noun}s`): string {
  return `${n} ${n === 1 ? noun : pluralNoun}`;
}

/** Local calendar day of a date, comparable across DST changes (a day is not always 24 h). */
function dayKey(d: Date): string {
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

/** The local calendar day before `now` (midnight-safe, DST-safe). */
function yesterdayKey(now: number): string {
  const d = new Date(now);
  return dayKey(new Date(d.getFullYear(), d.getMonth(), d.getDate() - 1, 12));
}

/** Whether two instants fall on the same local calendar day. */
export function sameDay(a: string, b: string): boolean {
  return dayKey(new Date(a)) === dayKey(new Date(b));
}

/** Day heading for grouped lists: Today, Yesterday, else `Mon 24 Nov`. */
export function dayLabel(iso: string, now = Date.now()): string {
  const d = new Date(iso);
  if (dayKey(d) === dayKey(new Date(now))) return 'Today';
  if (dayKey(d) === yesterdayKey(now)) return 'Yesterday';
  return d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
}

/** Send time of a chat message (task VM-72): `22:43:16`, 24 h, the browser's zone. */
export function messageTime(iso: string): string {
  return new Date(iso).toLocaleTimeString('en-GB', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
}

/** Tooltip of a message time (task VM-72): `Sun, 29 November 2026, 22:43:16`. */
export function messageFullTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const day = d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'long', year: 'numeric' });
  return `${day}, ${messageTime(iso)}`;
}

/**
 * Day separator between chat messages (task VM-72): `Today`, `Yesterday`, `22 March` in the current year,
 * `25 December 2025` before it.
 */
export function chatDayLabel(iso: string, now = Date.now()): string {
  const d = new Date(iso);
  if (dayKey(d) === dayKey(new Date(now))) return 'Today';
  if (dayKey(d) === yesterdayKey(now)) return 'Yesterday';
  const thisYear = d.getFullYear() === new Date(now).getFullYear();
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', ...(thisYear ? {} : { year: 'numeric' }) });
}

/** 950, 9.8k, 12k, 1.2M. */
export function tokens(n: number | null | undefined): string {
  if (n === null || n === undefined) return '—';
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

/** `$1.23`; sub-cent amounts with two significant digits. */
export function usd(n: number | null | undefined): string {
  if (n === null || n === undefined) return 'n/a';
  if (n > 0 && n < 0.01) return `$${Number(n.toPrecision(2))}`;
  return `$${n.toFixed(2)}`;
}

/** Actor for display: `controller:<id>` → controller, `run:<id>` → run <short id>. */
export function actorLabel(actor: string): string {
  if (actor.startsWith('run:')) return `run ${actor.slice(4, 14)}`;
  if (actor.startsWith('controller:')) return 'controller';
  if (actor.startsWith('node:')) return 'node';
  // A pipeline's own events (VM-1239): its ULID says nothing; the summary names the pipeline.
  if (actor.startsWith('pipeline:')) return 'pipeline';
  return actor;
}

const ISO_TIME = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})\b/g;
const FIELD_LIST = /\(([a-z][a-z0-9]*(?:_[a-z0-9]+)*(?:, [a-z][a-z0-9]*(?:_[a-z0-9]+)*)*)\)$/;

/** A raw API failure inside a summary: `PATCH /projects/shop/config → 400 validation_failed: invalid project config`. */
const API_FAILURE = /\b(?:GET|POST|PUT|PATCH|DELETE) \/\S+ → (\d{3}) [a-z][a-z0-9_]*: /g;
/** `integration:01M99…` and the like: an actor-style reference to an object by its id. */
const KIND_ID = /\b([a-z][a-z_]*):(?=[0-9A-HJKMNP-TV-Z]{26}\b)/g;
/** A ULID (26 Crockford base32 characters). */
const ULID = /\b[0-9A-HJKMNP-TV-Z]{26}\b/g;

/**
 * Activity summaries as people read them (task 342): ISO timestamps become `Thu 26 Nov 20:03` in the browser's zone,
 * a trailing list of changed field names `(milestone_id, due_at)` becomes `(milestone, due at)`; a raw API failure
 * reads as its message (`HTTP 400: invalid project config`) and `integration:<id>` as `integration <id>` (VM-1243;
 * {@link splitIds} then shortens the id).
 */
export function readableSummary(summary: string): string {
  return summary
    .replace(API_FAILURE, (_, status: string) => `HTTP ${status}: `)
    .replace(KIND_ID, (_, kind: string) => `${kind.replace(/_/g, ' ')} `)
    .replace(ISO_TIME, (iso) => {
      const d = new Date(iso);
      if (Number.isNaN(d.getTime())) return iso;
      const day = d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
      return `${day} ${clock(iso)}`;
    })
    .replace(FIELD_LIST, (_, list: string) => {
      const names = list
        .split(', ')
        .map((f) => f.replace(/_ids?$/, (m) => (m === '_ids' ? 's' : '')).replace(/_/g, ' '));
      return `(${names.join(', ')})`;
    });
}

/** The short form of an id in text: its last 8 characters in lower case, as runs show theirs (`run 1a2b3c4d`). */
export const shortId = (id: string): string => id.slice(-8).toLowerCase();

/**
 * Text split around the ULIDs in it (VM-1243): a 26-character id in an activity summary is shown short and in mono,
 * the full id on hover.
 */
export function splitIds(text: string): (string | { id: string })[] {
  const out: (string | { id: string })[] = [];
  let at = 0;
  for (const m of text.matchAll(ULID)) {
    if (m.index > at) out.push(text.slice(at, m.index));
    out.push({ id: m[0] });
    at = m.index + m[0].length;
  }
  if (at < text.length || out.length === 0) out.push(text.slice(at));
  return out;
}
