/**
 * The clock of an open page (VM-2704). Times like "7 min ago" and "2 h left" are worked out when a component renders,
 * and a page whose data stays the same does not render again: something has to say that time passed.
 */
import { useEffect, useState } from 'react';

/** What `watchClock` needs of the document (a fake in tests). */
export type ClockDocument = Pick<Document, 'visibilityState' | 'addEventListener' | 'removeEventListener'>;

/**
 * Calls `tick` every `ms`, and at once when the page is shown again: browsers slow down or stop the timers of a hidden
 * tab and of a sleeping device. Returns the stop function.
 */
export function watchClock(tick: () => void, ms: number, doc: ClockDocument = document): () => void {
  const timer = setInterval(tick, ms);
  const shown = () => {
    if (doc.visibilityState === 'visible') tick();
  };
  doc.addEventListener('visibilitychange', shown);
  return () => {
    clearInterval(timer);
    doc.removeEventListener('visibilitychange', shown);
  };
}

/** The time, re-rendering the component (and what it renders) every `ms` and when the page is shown again. */
export function useNow(ms = 15_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => watchClock(() => setNow(Date.now()), ms), [ms]);
  return now;
}
