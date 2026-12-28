/**
 * The browser's Back button or gesture closes what lies on top (a dialog, sheet, menu) instead of leaving the page under
 * it (VM-2715). An open overlay is only React state, so Back moves the history anyway: this listener runs before the
 * router's, hides that move from it, goes forward again to the entry the overlay is on and then asks the overlay to
 * close (which may ask "Discard …?" first).
 *
 * An overlay with its own address (`?task=`) registers without `close`: Back reaches the router, which closes it.
 *
 * On the app's first history entry Back would leave the app without any event, so opening an overlay there adds an entry
 * for the same page. Once nothing is open that entry is skipped: Back leaves the app at once, as before.
 */
import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react';
import { useLocation } from 'react-router';

interface Overlay {
  /** null: Back is the router's. */
  close: (() => void) | null;
}

interface Entry {
  /** The router's index of the history entry; null for one the router did not make (a `#hash` link). */
  idx: number | null;
  path: string;
}

type BackWindow = Pick<Window, 'history' | 'location'> & Pick<EventTarget, 'addEventListener'>;

export class BackCloser {
  private readonly overlays: Overlay[] = [];
  /** The entry the page is on. During a popstate the history has already moved away from it. */
  private here: Entry;
  /** Going back to `here` after a Back that closes an overlay. */
  private returning = false;

  constructor(private readonly win: BackWindow) {
    this.here = this.entry();
    // Capture on the window: before the router's own popstate listener.
    win.addEventListener('popstate', (e) => this.onPop(e), true);
  }

  private state(): { idx?: number; guarded?: boolean } | null {
    return this.win.history.state as { idx?: number; guarded?: boolean } | null;
  }

  private entry(): Entry {
    return { idx: this.state()?.idx ?? null, path: this.win.location.pathname };
  }

  /** The router moved to another entry. */
  moved(): void {
    if (!this.returning) this.here = this.entry();
  }

  /** An overlay opened (`beneath`: under those already open); the returned function takes it off again. */
  open(close: Overlay['close'], beneath = false): () => void {
    const overlay = { close };
    if (beneath) this.overlays.unshift(overlay);
    else this.overlays.push(overlay);
    this.moved();
    if (close && this.here.idx === 0 && !this.returning) {
      const { history } = this.win;
      const state = this.state();
      history.replaceState({ ...state, guarded: true }, '');
      history.pushState({ ...state, idx: 1, guarded: undefined }, '');
      this.here = this.entry();
    }
    return () => {
      const at = this.overlays.indexOf(overlay);
      if (at >= 0) this.overlays.splice(at, 1);
    };
  }

  /** Steps from the entry the history is on to `here`; null when one of them has no index. */
  private steps(): number | null {
    const at = this.entry().idx;
    return at === null || this.here.idx === null ? null : this.here.idx - at;
  }

  private onPop(e: Event): void {
    if (this.returning) {
      e.stopImmediatePropagation();
      const steps = this.steps();
      // Back was pressed again on the way.
      if (steps) {
        this.win.history.go(steps);
        return;
      }
      this.returning = false;
      // Only now: closing may change the address of the entry the overlay is on.
      this.overlays.at(-1)?.close?.();
      return;
    }
    if (this.overlays.at(-1)?.close) {
      e.stopImmediatePropagation();
      this.returning = true;
      this.win.history.go(this.steps() || 1);
      return;
    }
    const from = this.here;
    this.here = this.entry();
    // From the added entry to the one it doubles: nothing changed on screen, so go on.
    if (from.idx === 1 && this.here.idx === 0 && this.state()?.guarded && from.path === this.here.path) {
      this.win.history.back();
    }
  }
}

/** Made when the module loads, before the router listens. */
const closer = typeof window === 'undefined' ? null : new BackCloser(window);

/**
 * Back closes the overlay while it is `open`; `close` null = it has an address of its own, the router closes it.
 * `beneath` is read when it opens: true = it was on screen before and goes under the overlays already open (VM-3099).
 */
export function useBackCloses(open: boolean, close: (() => void) | null, beneath?: RefObject<boolean>): void {
  const latest = useRef(close);
  useEffect(() => {
    latest.current = close;
  });
  const own = close === null;
  useEffect(() => {
    if (open) return closer?.open(own ? null : () => latest.current?.(), beneath?.current);
  }, [open, own, beneath]);
}

/** Follows the router's moves; once, inside the router. */
export function useBackTracking(): void {
  const location = useLocation();
  useLayoutEffect(() => closer?.moved(), [location]);
}
