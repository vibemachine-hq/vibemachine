/** A limit recognised in an error message: plan window (`usage`) or exhausted spend/credits (`credits`). */
export interface TextLimit {
  reason: 'usage' | 'credits';
  resetAt?: string;
}

/**
 * Text fallback for limits (SPEC §6.4, the predecessor harness's patterns + Codex/OpenAI wording). Call it **only** on error
 * messages (error results, API error events), never on the agent's own prose.
 */
export function limitFromText(text: string, now: Date): TextLimit | null {
  if (/credit balance|spend limit|out of credits|insufficient_quota|exceeded your current quota/i.test(text)) {
    return { reason: 'credits' };
  }
  if (isPlanLimit(text)) {
    const resetAt = resetFromText(text, now);
    return { reason: 'usage', ...(resetAt ? { resetAt } : {}) };
  }
  return THROTTLE.test(text) ? { reason: 'usage', resetAt: throttleReset(text, now) } : null;
}

/**
 * A used-up plan window. Any one-word window: session, weekly, opus, sonnet, usage, and Claude's current `5-hour`
 * (VM-1795). "not your usage limit" and "Rate limit reached" are throttles, not windows (VM-2334).
 */
function isPlanLimit(text: string): boolean {
  const plan = text.replace(/not your usage limit|rate[ _-]limits?/gi, ' ');
  return /(?:hit|reached) your (?:[\w.-]+ ){0,3}limit|usage limit|limit reached/i.test(plan);
}

/**
 * The provider throttles requests for a short time (HTTP 429): busy servers, or an API key's requests or tokens per
 * minute (VM-2334). Only wordings of the CLIs and providers, so a tool's own 429 in an error is no limit.
 */
const THROTTLE =
  /not your usage limit|temporarily limiting requests|request rejected \(429\)|rate[ _-]limit[ _](?:reached|exceeded|error)|exceed (?:your|the) [^.\n]{0,40}rate limit|last status: 429/i;

/** How long a throttle takes an account out when the text names no time, and at least (the CLI's retries ran out). */
export const THROTTLE_BACKOFF_MS = 5 * 60_000;
export const THROTTLE_MIN_MS = 60_000;
/** A throttle with a longer named wait (requests per day) is a wait the owner hears about, like a plan limit. */
const THROTTLE_SHORT_MS = 15 * 60_000;

/** When an account is usable again after a throttle: the time the text names, else a few minutes from now. */
export function throttleReset(text: string, now: Date): string {
  const named = resetFromText(text, now);
  const at = named ? Date.parse(named) : now.getTime() + THROTTLE_BACKOFF_MS;
  return new Date(Math.max(at, now.getTime() + THROTTLE_MIN_MS)).toISOString();
}

/** Whether a limit's message is a short throttle, over in minutes, and no used-up plan limit (VM-2334). */
export function isShortThrottle(text: string, now: Date): boolean {
  if (isPlanLimit(text) || !THROTTLE.test(text)) return false;
  return Date.parse(throttleReset(text, now)) - now.getTime() <= THROTTLE_SHORT_MS;
}

/**
 * Reset times in provider limit messages (SPEC §6.4, a text fallback for `seconds_until_reset`):
 * `Claude AI usage limit reached|1795609800` (epoch seconds), `resets 3:30pm`, `resets at 3pm (Europe/Lisbon)`,
 * `resets Mon 12:00am`, `resets Dec 6, 9am`, Codex's `try again at 3:05 PM`, `try again at Dec 6th, 2026 9:00 AM` and `try again in 2 days 3 hours 5 minutes`,
 * OpenAI's `try again in 11.054s` / `6m0s` / `500ms` (VM-2334). Wall-clock times are taken in the zone in parentheses (IANA name), else UTC, and resolve
 * to the next such moment after `now` — except one that passed at most {@link RESET_JUST_PASSED_MS} ago: the texts give
 * the reset to the minute, so a limit hit again right after it means "about now", which becomes `now` plus
 * {@link RESET_BACKOFF_MS}, never the same time tomorrow (VM-2033).
 */
export const RESET_JUST_PASSED_MS = 10 * 60_000;
export const RESET_BACKOFF_MS = 2 * 60_000;
const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

export function resetFromText(text: string, now: Date): string | undefined {
  const epoch = /limit reached\|(\d{9,11})\b/i.exec(text);
  if (epoch) return new Date(Number(epoch[1]) * 1000).toISOString();
  const rel =
    /try again in\s+((?:\d+(?:\.\d+)?\s*(?:days?|hours?|hrs?|minutes?|mins?|seconds?|secs?|milliseconds?|ms|[dhms])(?![a-z])[,\s]*(?:and\s+)?)+)/i.exec(
      text,
    );
  if (rel) {
    const unit: Record<string, number> = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1000, ms: 1, milli: 1 };
    let ms = 0;
    for (const [, n, u] of rel[1]!.matchAll(/(\d+(?:\.\d+)?)\s*(milli|ms|[dhms])/gi))
      ms += Number(n) * unit[u!.toLowerCase()]!;
    if (ms > 0) return new Date(now.getTime() + Math.ceil(ms)).toISOString();
  }
  const m =
    /(?:resets?|try again)\s+(?:at\s+|on\s+)?(?:(sun|mon|tue|wed|thu|fri|sat)[a-z]*,?\s+)?(?:(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(?:(\d{4}),?\s+)?(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?(?:\s*\(([^)]+)\))?/i.exec(
      text,
    );
  if (!m) return undefined;
  let hour = Number(m[5]);
  const minute = m[6] ? Number(m[6]) : 0;
  const ampm = m[7]?.toLowerCase();
  if (ampm) {
    if (hour < 1 || hour > 12) return undefined;
    hour = (hour % 12) + (ampm === 'pm' ? 12 : 0);
  } else if (!m[6]) {
    return undefined; // a bare number ("resets 3") is too ambiguous
  }
  if (hour > 23 || minute > 59) return undefined;
  const zone = m[8] && isZone(m[8].trim()) ? m[8].trim() : 'UTC';
  const today = wallDate(now, zone);

  if (m[2]) {
    // A calendar date (`resets Dec 6, 9am`, Codex `try again at Dec 6th, 2026 9:00 AM`; VM-738): that day, in the year
    // given, else the first such date that is still ahead (a December message about January rolls over).
    const month = MONTHS.indexOf(m[2].toLowerCase());
    const day = Number(m[3]);
    if (day < 1 || day > 31) return undefined;
    const years = m[4] ? [Number(m[4])] : [today.y, today.y + 1];
    for (const y of years) {
      const at = zonedToUtc(y, month, day, hour, minute, zone);
      if (justPassed(at, now)) return backoff(now);
      if (m[4] || at.getTime() > now.getTime()) return at.toISOString();
    }
    return undefined;
  }

  const weekday = m[1] ? DAYS.indexOf(m[1].toLowerCase()) : -1;
  for (let add = 0; add <= 7; add++) {
    const day = new Date(Date.UTC(today.y, today.m, today.d + add));
    if (weekday >= 0 && day.getUTCDay() !== weekday) continue;
    const at = zonedToUtc(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), hour, minute, zone);
    if (add === 0 && justPassed(at, now)) return backoff(now);
    if (at.getTime() > now.getTime()) return at.toISOString();
  }
  return undefined;
}

/** A shown reset at or a few minutes before `now` (VM-2033): the window resets about now. */
function justPassed(at: Date, now: Date): boolean {
  const ago = now.getTime() - at.getTime();
  return ago >= 0 && ago <= RESET_JUST_PASSED_MS;
}

function backoff(now: Date): string {
  return new Date(now.getTime() + RESET_BACKOFF_MS).toISOString();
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
