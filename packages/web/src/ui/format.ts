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

/** Clock time `14:05` in the browser's zone, always 24 h (a 12 h locale's `09:40 PM` overflows the time columns). */
export function clock(iso: string): string {
  return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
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

/** `1 tool`, `3 tools` — count with a singular or plural noun (`plural` defaults to noun + "s"). */
export function plural(n: number, noun: string, pluralNoun = `${noun}s`): string {
  return `${n} ${n === 1 ? noun : pluralNoun}`;
}

/** Day heading for grouped lists: Today, Yesterday, else `Mon 24 Nov`. */
export function dayLabel(iso: string, now = Date.now()): string {
  const d = new Date(iso);
  const key = (x: Date) => `${x.getFullYear()}-${x.getMonth()}-${x.getDate()}`;
  if (key(d) === key(new Date(now))) return 'Today';
  if (key(d) === key(new Date(now - 86_400_000))) return 'Yesterday';
  return d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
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
  return actor;
}

const ISO_TIME = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})\b/g;
const FIELD_LIST = /\(([a-z][a-z0-9]*(?:_[a-z0-9]+)*(?:, [a-z][a-z0-9]*(?:_[a-z0-9]+)*)*)\)$/;

/**
 * Activity summaries as people read them (task 342): ISO timestamps become `Thu 26 Nov 20:03` in the browser's zone,
 * a trailing list of changed field names `(milestone_id, due_at)` becomes `(milestone, due at)`.
 */
export function readableSummary(summary: string): string {
  return summary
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
