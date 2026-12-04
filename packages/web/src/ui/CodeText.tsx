/**
 * Inline code in plain hint texts (VM-369): `like this` renders as mono code without the backticks (DESIGN §1:
 * JetBrains Mono for commands). Everything else stays plain text; an unpaired backtick stays as it is.
 */
import type { ReactNode } from 'react';
import { ago, fullTime } from './format.js';

/** Splits `text` into plain parts (strings) and code spans (`{ code }`). */
export function splitInlineCode(text: string): (string | { code: string })[] {
  const out: (string | { code: string })[] = [];
  const re = /`([^`\n]+)`/g;
  let last = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (m.index > last) out.push(text.slice(last, m.index));
    out.push({ code: m[1]! });
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

/** ISO timestamps (`2026-12-03T01:41:10.419Z`) in server texts, e.g. a self-test's last heartbeat (VM-547). */
const ISO_TIME = /\b\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)/g;

/** Splits plain text into strings and timestamps (`{ time }`); an unparsable match stays text. */
export function splitTimes(text: string): (string | { time: string })[] {
  const out: (string | { time: string })[] = [];
  let last = 0;
  for (const m of text.matchAll(ISO_TIME)) {
    if (Number.isNaN(Date.parse(m[0]))) continue;
    if (m.index > last) out.push(text.slice(last, m.index));
    out.push({ time: m[0] });
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

/**
 * Plain text, with `times` its past ISO timestamps as relative time ("11 min ago", the local time on hover) and its
 * future ones (a certificate's expiry, whose text already says "expires in 12 d") as the local date and time.
 */
function Plain({ text, times, now }: { text: string; times: boolean; now?: number }): ReactNode {
  if (!times) return text;
  return splitTimes(text).map((p, i) =>
    typeof p === 'string' ? (
      p
    ) : (
      <time key={i} dateTime={p.time} title={fullTime(p.time)}>
        {Date.parse(p.time) > (now ?? Date.now()) + 60_000 ? fullTime(p.time) : ago(p.time, now)}
      </time>
    ),
  );
}

/**
 * `times` (VM-547): server texts (self-test details) show ISO timestamps relative, never raw (task 347). Off by
 * default: run logs keep their text as it is. Timestamps inside code spans stay as they are.
 */
export function CodeText({ text, times = false, now }: { text: string; times?: boolean; now?: number }): ReactNode {
  return splitInlineCode(text).map((p, i) =>
    typeof p === 'string' ? (
      <Plain key={i} text={p} times={times} now={now} />
    ) : (
      <code key={i} className="rounded-sm bg-s2 px-1 font-mono text-[0.92em]">
        {codeTokens(p.code)}
      </code>
    ),
  );
}

/** Tokens longer than this may still break anywhere (a long path or URL must not widen the page). */
const LONG_TOKEN = 24;

/**
 * A command wraps only at its spaces (VM-734: 'vibem rollback dev -' / 'p shop' on phones): each short token is
 * unbreakable, long ones (paths, URLs) may break anywhere. The text is unchanged, so copying it gives the command.
 */
export function codeTokens(code: string): ReactNode[] {
  return code.split(/( +)/).map((t, i) =>
    t === '' || t.startsWith(' ') ? (
      t
    ) : (
      <span key={i} className={t.length > LONG_TOKEN ? '[overflow-wrap:anywhere]' : 'whitespace-nowrap'}>
        {t}
      </span>
    ),
  );
}
