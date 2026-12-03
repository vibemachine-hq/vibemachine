/**
 * The controller's usage-limit status line (task VM-645): messages sent while its account is limited wait on the
 * master and go in after the reset. Shown above the composer as a status, never as the controller's answer.
 */
import type { ControllerPendingList } from '@vibem/shared';
import { Hourglass } from 'lucide-react';
import { clock, fullTime } from '../../ui/format.js';

/** "Limited until 17:00 · 2 messages queued", or null when nothing waits. */
export function limitStatusText(list: ControllerPendingList | null | undefined): string | null {
  const n = list?.items.length ?? 0;
  if (!list || (n === 0 && !list.limited_until)) return null;
  const until = list.limited_until ? `Limited until ${clock(list.limited_until)}` : 'At its usage limit';
  return `${until} · ${n === 0 ? 'no messages' : n === 1 ? '1 message' : `${n} messages`} queued`;
}

export function LimitStatus({ list }: { list: ControllerPendingList | null | undefined }) {
  const text = limitStatusText(list);
  if (!text || (list?.items.length ?? 0) === 0) return null;
  return (
    <p
      role="status"
      className="mx-4 mt-3 flex items-start gap-2 rounded-md border border-bd bg-s2 px-3 py-2 text-[12px] text-tx2"
      title={list?.limited_until ? `Resets ${fullTime(list.limited_until)}` : undefined}
    >
      <Hourglass size={14} aria-hidden="true" className="mt-px shrink-0 text-yellow" />
      <span className="min-w-0 break-words">
        <span className="font-semibold text-tx">{text}</span>
        {' — they go to the controller together after the reset.'}
      </span>
    </p>
  );
}
