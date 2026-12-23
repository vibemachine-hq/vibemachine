/**
 * Calls `leave` whenever the page may be about to end, and returns the function that stops it:
 * - hidden (`visibilitychange`): the last event a phone surely sends. It suspends a hidden page and may end it later
 *   without another one (VM-2706). The page may also come back, so `leave` must keep its state right for that.
 * - `beforeunload`, before the next document's request: a keepalive fetch started only in `pagehide` was sometimes
 *   dropped by Chromium on a navigation (VM-1055).
 * - `pagehide`: the fallback.
 *
 * One leave can send several of these: `leave` must do nothing the second time.
 */
export function onPageLeave(leave: () => void): () => void {
  const onVisibility = () => {
    if (document.visibilityState === 'hidden') leave();
  };
  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener('beforeunload', leave);
  window.addEventListener('pagehide', leave);
  return () => {
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('beforeunload', leave);
    window.removeEventListener('pagehide', leave);
  };
}
