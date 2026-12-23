/**
 * Messages for a controller at its usage limit (task VM-645): pure helpers of RunService's controller queue.
 *
 * A message to a project or global controller whose account is limited (known before delivery, or the turn failed on
 * the limit) is persisted as pending (`controller_pending`) instead of being lost; once the limit resets the pending
 * messages go into the controller together, oldest first, in one turn.
 */
import type { Account, ControllerPendingMessage, JsonObject, Run } from '@vibem/shared';

/** A held message's inbox item goes to the owner when the controller's limit lasts longer than this. */
export const CONTROLLER_QUEUE_OWNER_AFTER_MS = 2 * 3_600_000;
/** Without a known reset the queue is retried this often (also the longest timer step). */
export const CONTROLLER_QUEUE_RETRY_MS = 15 * 60_000;
/** Delivery waits this long past the reset (provider clocks round to the minute). */
export const CONTROLLER_QUEUE_GRACE_MS = 30_000;

export interface ControllerLimit {
  /** When it resets, if known. */
  until: string | null;
  reason: string;
}

/** A message delivered to a controller in its current turn (kept until the turn ends well). */
export interface TurnMessage {
  text: string;
  actor: string;
  item_id: string | null;
  created_at: string;
  /** The channel it came through (`telegram`, VM-2339). */
  via?: string | null;
}

/** The channel a message came through, from the extra data of its `run.input` event (VM-2339). */
export const viaOf = (meta: JsonObject | undefined): string | null =>
  typeof meta?.['via'] === 'string' ? meta['via'] : null;

/** The same for messages that go in as one: a channel's when one of them came through it. */
export function viaMeta(messages: readonly { via?: string | null }[]): JsonObject | undefined {
  const via = messages.find((m) => m.via)?.via;
  return via ? { via } : undefined;
}

/** The limit of an account right now, or null. */
export function accountLimit(account: Account | undefined, now: number): ControllerLimit | null {
  if (!account) return null;
  if (account.state === 'limited') {
    if (account.limited_until && Date.parse(account.limited_until) <= now) return null;
    return { until: account.limited_until, reason: `account ${account.name} is at its usage limit` };
  }
  if (account.state === 'exhausted') return { until: null, reason: `account ${account.name} has no credits left` };
  return null;
}

/**
 * A refused start because every usable account of the project is limited: the earliest reset among them (null when
 * all are out of credits). Null when the refusal is not about accounts or no account is limited.
 */
export function startLimit(err: unknown, accounts: readonly Account[], projectId: string, now: number) {
  const message = err instanceof Error ? err.message : '';
  if (!/no usable .*account/i.test(message)) return null;
  const mine = accounts.filter((a) => a.allowed_projects.length === 0 || a.allowed_projects.includes(projectId));
  const resets = mine
    .filter((a) => a.state === 'limited' && (!a.limited_until || Date.parse(a.limited_until) > now))
    .map((a) => (a.limited_until ? Date.parse(a.limited_until) : null));
  const exhausted = mine.some((a) => a.state === 'exhausted');
  if (resets.length === 0 && !exhausted) return null;
  const known = resets.filter((r): r is number => r !== null);
  return {
    until: known.length ? new Date(Math.min(...known)).toISOString() : null,
    reason: 'every usable account is at its usage limit',
  } satisfies ControllerLimit;
}

/** `17:00 Z`, or `2026-12-05 17:00 Z` when not today. */
export function limitClock(until: string, now: number): string {
  const iso = new Date(until).toISOString();
  const today = new Date(now).toISOString().slice(0, 10);
  return `${iso.slice(0, 10) === today ? '' : `${iso.slice(0, 10)} `}${iso.slice(11, 16)} Z`;
}

/** "Controller is at its usage limit until 17:00 Z; queued." (the request's inbox note and the result reason). */
export function queuedNote(limit: ControllerLimit, now: number, redelivery = false): string {
  const until = limit.until ? ` until ${limitClock(limit.until, now)}` : ' (reset unknown)';
  return redelivery
    ? `Controller's turn failed on its usage limit${until}; queued again, it goes to the controller after the reset.`
    : `Controller is at its usage limit${until}; queued.`;
}

/** Whether the wait is long enough that the owner should hear of it (unknown reset, or past the threshold). */
export function longWait(limit: Pick<ControllerLimit, 'until'>, since: number, now: number): boolean {
  if (!limit.until) return true;
  return Date.parse(limit.until) - Math.min(since, now) > CONTROLLER_QUEUE_OWNER_AFTER_MS;
}

/** The one message the controller gets for its held messages (and a new one), oldest first. */
export function pendingMessage(
  held: readonly Pick<ControllerPendingMessage, 'text' | 'actor' | 'created_at' | 'redelivery'>[],
  next?: { text: string; actor: string } | null,
): string {
  if (held.length === 0) return next?.text ?? '';
  const again = held.some((m) => m.redelivery);
  const lines = [
    `_Messages held while you were at your usage limit or not running yet, oldest first${
      again ? '; those marked "again" reached you in a turn that failed on the limit, so parts may be done already' : ''
    }._`,
  ];
  held.forEach((m, i) => {
    lines.push(
      '',
      `--- ${i + 1}. from ${m.actor} at ${m.created_at.slice(0, 16).replace('T', ' ')} Z${m.redelivery ? ' (again)' : ''}:`,
      m.text,
    );
  });
  if (next?.text) lines.push('', `--- now from ${next.actor}:`, next.text);
  return lines.join('\n');
}

/** When the queue should be looked at next (ms from now). */
export function nextCheckIn(held: readonly Pick<ControllerPendingMessage, 'limited_until'>[], now: number): number {
  const at = held.map((m) => (m.limited_until ? Date.parse(m.limited_until) : now + CONTROLLER_QUEUE_RETRY_MS));
  const next = Math.min(...at);
  return Math.min(Math.max(next - now, 0) + CONTROLLER_QUEUE_GRACE_MS, CONTROLLER_QUEUE_RETRY_MS);
}

/** What a controller message did: reached a session (`run`), or waits for the limit (`queued`; `run` = the session). */
export interface ControllerDelivery {
  run: Run | null;
  queued: { until: string | null; reason: string; note: string; count: number } | null;
  /** Dropped for the limit instead of held (`skip_if_limited`, VM-1939). */
  skipped?: ControllerLimit;
}

/** The text kept for a held message: its files are not kept while it waits (only their names). */
export function withDroppedFiles(text: string, attachments: readonly { name?: string | undefined }[]): string {
  if (attachments.length === 0) return text;
  const names = attachments.map((a) => a.name ?? 'file').join(', ');
  return `${text}\n\n[${attachments.length} attachment${attachments.length === 1 ? '' : 's'} not kept while queued: ${names}]`;
}
