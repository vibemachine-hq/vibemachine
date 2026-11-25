/** A limit recognised in an error message: plan window (`usage`) or exhausted spend/credits (`credits`). */
export interface TextLimit {
  reason: 'usage' | 'credits';
  resetAt?: string;
}

/**
 * Text fallback for limits (SPEC §6.4, LegacyAgent's patterns + Codex/OpenAI wording). Call it **only** on error
 * messages (error results, API error events), never on the agent's own prose.
 */
export function limitFromText(text: string, now: Date): TextLimit | null {
  if (/credit balance|spend limit|out of credits|insufficient_quota|exceeded your current quota/i.test(text)) {
    return { reason: 'credits' };
  }
  if (/hit your (?:session |weekly |opus |sonnet |usage )?limit|usage limit|limit reached/i.test(text)) {
    const resetAt = resetFromText(text, now);
    return { reason: 'usage', ...(resetAt ? { resetAt } : {}) };
  }
  return null;
}

/**
 * Reset times in provider limit messages (SPEC §6.4, the text fallback of LegacyAgent's `seconds_until_reset`):
 * `Claude AI usage limit reached|1795609800` (epoch seconds), `resets 3:30pm`, `resets at 3pm (Europe/Lisbon)`,
 * `resets Mon 12:00am`, Codex's `try again at 3:05 PM` and `try again in 2 days 3 hours 5 minutes`. Wall-clock times are taken in the zone in parentheses (IANA name), else UTC, and resolve
 * to the next such moment after `now`.
 */
const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

export function resetFromText(text: string, now: Date): string | undefined {
  const epoch = /limit reached\|(\d{9,11})\b/i.exec(text);
  if (epoch) return new Date(Number(epoch[1]) * 1000).toISOString();
  const rel = /try again in\s+((?:\d+\s*(?:days?|hours?|hrs?|minutes?|mins?|seconds?|secs?)[,\s]*(?:and\s+)?)+)/i.exec(
    text,
  );
  if (rel) {
    const unit: Record<string, number> = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1000 };
    let ms = 0;
    for (const [, n, u] of rel[1]!.matchAll(/(\d+)\s*([dhms])/gi)) ms += Number(n) * unit[u!.toLowerCase()]!;
    if (ms > 0) return new Date(now.getTime() + ms).toISOString();
  }
  const m =
    /(?:resets?|try again)\s+(?:at\s+)?(?:(sun|mon|tue|wed|thu|fri|sat)[a-z]*,?\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?(?:\s*\(([^)]+)\))?/i.exec(
      text,
    );
  if (!m) return undefined;
  let hour = Number(m[2]);
  const minute = m[3] ? Number(m[3]) : 0;
  const ampm = m[4]?.toLowerCase();
  if (ampm) {
    if (hour < 1 || hour > 12) return undefined;
    hour = (hour % 12) + (ampm === 'pm' ? 12 : 0);
  } else if (!m[3]) {
    return undefined; // a bare number ("resets 3") is too ambiguous
  }
  if (hour > 23 || minute > 59) return undefined;
  const zone = m[5] && isZone(m[5].trim()) ? m[5].trim() : 'UTC';
  const weekday = m[1] ? DAYS.indexOf(m[1].toLowerCase()) : -1;

  const today = wallDate(now, zone);
  for (let add = 0; add <= 7; add++) {
    const day = new Date(Date.UTC(today.y, today.m, today.d + add));
    if (weekday >= 0 && day.getUTCDay() !== weekday) continue;
    const at = zonedToUtc(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), hour, minute, zone);
    if (at.getTime() > now.getTime()) return at.toISOString();
  }
  return undefined;
}

function isZone(z: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: z });
    return true;
  } catch {
    return false;
  }
}

function parts(date: Date, zone: string): Record<string, number> {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
  });
  const out: Record<string, number> = {};
  for (const p of fmt.formatToParts(date)) if (p.type !== 'literal') out[p.type] = Number(p.value);
  return out;
}

function wallDate(date: Date, zone: string): { y: number; m: number; d: number } {
  const p = parts(date, zone);
  return { y: p.year!, m: p.month! - 1, d: p.day! };
}

/** UTC instant of a wall-clock time in `zone` (two passes settle DST offsets). */
function zonedToUtc(y: number, mo: number, d: number, h: number, mi: number, zone: string): Date {
  const want = Date.UTC(y, mo, d, h, mi);
  let guess = want;
  for (let i = 0; i < 2; i++) {
    const p = parts(new Date(guess), zone);
    const seen = Date.UTC(p.year!, p.month! - 1, p.day!, p.hour!, p.minute!, p.second!);
    guess += want - seen;
  }
  return new Date(guess);
}

/**
 * Login failures in provider error messages (task 41): the account needs a re-login (`invalid`), retrying cannot help.
 * Like `limitFromText`, call it only on error messages. Transient "Reconnecting… (401)" lines do not count.
 */
export function isAuthFailure(text: string): boolean {
  return /refresh token (?:was |has been )?already (?:been )?used|could not be refreshed|invalid_grant|authentication_error|authentication_failed|invalid (?:x-)?api[ -]?key|incorrect api key|oauth token (?:has )?expired|token_expired|not logged in|please (?:run \/login|log ?in|sign in again)|unexpected status 401\b|\b401 Unauthorized\b/i.test(
    text,
  );
}
