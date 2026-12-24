/**
 * Back and Forward open a page where it was left (VM-2612). The browser restores only the window's scroll, and the
 * page scrolls in `#main`: its offset is kept here per history entry (in memory, for as long as the tab lives) and put
 * back once the page is tall enough again (its data may still load), unless the owner scrolls first.
 */
import { useLayoutEffect, useRef } from 'react';
import { useLocation, useNavigationType } from 'react-router';

/** How long a page that loads its data may take to grow back to the kept offset. */
export const RESTORE_MS = 5_000;
/** History entries remembered; the oldest go first. */
export const MAX_ENTRIES = 200;

type Scroller = Pick<HTMLElement, 'scrollTop' | 'scrollHeight' | 'clientHeight'>;

export interface BackScrollEnv {
  /** The router's key of the history entry the browser is on now: ahead of the page while a navigation renders. */
  entryKey: () => string;
  now: () => number;
  /** Calls back on the next frame; returns the cancel. */
  frame: (cb: () => void) => () => void;
}

export class BackScroll {
  private readonly tops = new Map<string, number>();
  private key: string | null = null;
  private cancel: (() => void) | null = null;

  constructor(
    private readonly main: Scroller,
    private readonly env: BackScrollEnv,
  ) {}

  private keep(key: string, top: number): void {
    this.tops.delete(key);
    this.tops.set(key, top);
    if (this.tops.size > MAX_ENTRIES) this.tops.delete(this.tops.keys().next().value!);
  }

  /** `#main` scrolled. Not the owner's place: a scroll while a restore waits, or after a click already left the page. */
  scrolled(): void {
    if (this.key === null || this.cancel || this.env.entryKey() !== this.key) return;
    this.keep(this.key, this.main.scrollTop);
  }

  /** The owner takes over: a waiting restore ends. */
  stop(): void {
    this.cancel?.();
    this.cancel = null;
  }

  /** The page of history entry `key` is drawn; `pop`: reached by Back or Forward. */
  moved(key: string, pop: boolean): void {
    if (key === this.key) return;
    this.stop();
    this.key = key;
    const top = pop ? this.tops.get(key) : undefined;
    if (top === undefined) {
      this.keep(key, this.main.scrollTop);
      return;
    }
    const until = this.env.now() + RESTORE_MS;
    const step = () => {
      this.cancel = null;
      const max = this.main.scrollHeight - this.main.clientHeight;
      if (max >= top || this.env.now() >= until) this.main.scrollTop = Math.min(top, Math.max(0, max));
      else this.cancel = this.env.frame(step);
    };
    step();
  }
}

const browser: BackScrollEnv = {
  // The first entry has no state: the router calls it 'default'.
  entryKey: () => (window.history.state as { key?: string } | null)?.key ?? 'default',
  now: () => performance.now(),
  frame: (cb) => {
    const id = requestAnimationFrame(cb);
    return () => cancelAnimationFrame(id);
  },
};

/** Keeps and restores `#main`'s scroll per history entry; once, in the shell. */
export function useBackScroll(): void {
  const { key } = useLocation();
  const pop = useNavigationType() === 'POP';
  const scroll = useRef<BackScroll | null>(null);
  useLayoutEffect(() => {
    const main = document.getElementById('main');
    if (!main) return;
    const s = (scroll.current = new BackScroll(main, browser));
    const onScroll = () => s.scrolled();
    const stop = () => s.stop();
    const opts = { passive: true, capture: true } as const;
    main.addEventListener('scroll', onScroll, { passive: true });
    for (const type of ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const) {
      window.addEventListener(type, stop, opts);
    }
    return () => {
      s.stop();
      main.removeEventListener('scroll', onScroll);
      for (const type of ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const) {
        window.removeEventListener(type, stop, opts);
      }
    };
  }, []);
  useLayoutEffect(() => scroll.current?.moved(key, pop), [key, pop]);
}
