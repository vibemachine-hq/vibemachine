import { useCallback, useSyncExternalStore } from 'react';

/** Phone layout breakpoint (DESIGN §3: below 768 px). */
export const PHONE_QUERY = '(max-width: 767px)';

/** Whether a media query matches, kept in sync on resize; false where there is no `matchMedia` (server render). */
export function useMediaQuery(query: string): boolean {
  const subscribe = useCallback(
    (notify: () => void) => {
      const mq = globalThis.matchMedia?.(query);
      mq?.addEventListener('change', notify);
      return () => mq?.removeEventListener('change', notify);
    },
    [query],
  );
  return useSyncExternalStore(
    subscribe,
    () => globalThis.matchMedia?.(query).matches ?? false,
    () => false,
  );
}
