/**
 * Waiting for the master on the "Cannot reach the master" page (VM-2681): the app was opened offline or while the master
 * was down, so no socket and no query of a page would notice that it is back. TanStack Query does not either: it takes
 * a page loaded offline for online, so the browser's `online` event is no change for it.
 */
export const ASK_EVERY_MS = 5000;
/** A request into a dead network may hang for minutes: give it up, the next one asks again. */
const GIVE_UP_MS = 10_000;

/**
 * Calls `ask` when the browser comes online and every `ASK_EVERY_MS`, one at a time, until it answers; then `onAnswer`
 * once. Failures are silent: the page stays as it is. Returns the stop function.
 */
export function awaitMaster<T>(
  ask: (signal: AbortSignal) => Promise<T>,
  onAnswer: (answer: T) => void,
  events: Pick<EventTarget, 'addEventListener' | 'removeEventListener'> = globalThis,
): () => void {
  let current: AbortController | null = null;
  const tryNow = () => {
    current?.abort();
    const mine = new AbortController();
    current = mine;
    const giveUp = setTimeout(() => mine.abort(), GIVE_UP_MS);
    void ask(mine.signal)
      .then(
        (answer) => {
          if (current !== mine) return; // stopped, or a newer request took over
          stop();
          onAnswer(answer);
        },
        () => undefined,
      )
      .finally(() => {
        clearTimeout(giveUp);
        if (current === mine) current = null;
      });
  };
  const timer = setInterval(() => {
    if (!current) tryNow();
  }, ASK_EVERY_MS);
  // A request from before the connection returned may hang: the event starts a fresh one.
  events.addEventListener('online', tryNow);
  const stop = () => {
    clearInterval(timer);
    events.removeEventListener('online', tryNow);
    current?.abort();
    current = null;
  };
  return stop;
}
