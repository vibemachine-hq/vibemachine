/**
 * The controller's usage-limit status line (task VM-645): messages sent while its account is limited wait on the
 * master and go in after the reset. Shown above the composer as a status, never as the controller's answer.
 * Messages held only while the controller session is queued or starting (VM-2018) carry no limit: the line says it
 * waits for the session instead (VM-2046).
 */
import type { ControllerPendingList } from '@vibem/shared';
import { Hourglass } from 'lucide-react';
import { clock, fullTime } from '../../ui/format.js';

/** The reason of a session that is queued or starting: it runs in a moment. */
const STARTING = /^the controller session is /;

/** Whether the held messages wait only for the controller session, not for a usage limit (VM-2046). */
export function waitsForSession(list: ControllerPendingList | null | undefined): boolean {
  return !!list && !list.limited_until && list.items.length > 0 && list.items.every((m) => !m.limited_until);
}

/** "Limited until 17:00 · 2 messages queued", "Waiting for the controller session · 1 message queued", or null. */
export function limitStatusText(list: ControllerPendingList | null | undefined): string | null {
  const n = list?.items.length ?? 0;
  if (!list || (n === 0 && !list.limited_until)) return null;
  const until = waitsForSession(list)
    ? 'Waiting for the controller session'
    : list.limited_until
      ? `Limited until ${clock(list.limited_until)}`
      : 'At its usage limit';
  return `${until} · ${n === 0 ? 'no messages' : n === 1 ? '1 message' : `${n} messages`} queued`;
}

export function LimitStatus({ list }: { list: ControllerPendingList | null | undefined }) {
  const text = limitStatusText(list);
  if (!text || (list?.items.length ?? 0) === 0) return null;
  const session = waitsForSession(list);
  // Why no session runs (VM-3181: no room on the node), said in the line: a phone has no hover. A session that only
  // starts needs no reason.
  const why = session ? list?.items.find((m) => m.reason && !STARTING.test(m.reason))?.reason : undefined;
  return (
    <p
      role="status"
      className="mx-4 mt-3 flex items-start gap-2 rounded-md border border-bd bg-s2 px-3 py-2 text-[12px] text-tx2"
      title={
        list?.limited_until
          ? `Resets ${fullTime(list.limited_until)}`
          : session
            ? (list?.items.find((m) => m.reason)?.reason ?? undefined)
            : undefined
      }
    >
      <Hourglass size={14} aria-hidden="true" className="mt-px shrink-0 text-yellow" />
      <span className="min-w-0 break-words">
        <span className="font-semibold text-tx">{text}</span>
        {session
          ? ` — they go to the controller as soon as its session runs.${why ? ` Reason: ${why}` : ''}`
          : ' — they go to the controller together after the reset.'}
      </span>
    </p>
  );
}
