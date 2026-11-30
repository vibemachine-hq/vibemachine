/**
 * Stick-to-bottom by intent (task VM-114): chats and live transcripts follow new content while the owner is at the
 * end, but any upward gesture (touch drag, wheel, keys, scrolling up) unpins at once, whatever the distance to the end
 * — a slow swipe used to stay inside the "near the end" zone and got yanked back by every content growth. Re-pinning
 * needs the very end (≤ {@link END_PX}) or an explicit jump. While a finger is down nothing scrolls on its own.
 */

/** How close to the end counts as "at the end" for re-pinning. */
export const END_PX = 4;

export interface ScrollMetrics {
  top: number;
  height: number;
  scrollHeight: number;
}

export class StickToBottom {
  pinned: boolean;
  /** A finger is on the screen (touchstart → touchend/cancel). */
  touching = false;
  private lastTop: number | null = null;
  private touchY: number | null = null;
  /** Our own scrollTo is in flight: its scroll event must not unpin. */
  private programmatic = false;

  constructor(pinned = true) {
    this.pinned = pinned;
  }

  /** A scroll event: the very end pins; moving up (not caused by us) unpins. */
  scroll(m: ScrollMetrics): void {
    const atEnd = m.top + m.height >= m.scrollHeight - END_PX;
    const movedUp = this.lastTop !== null && m.top < this.lastTop - 0.5;
    if (atEnd) this.pinned = true;
    else if (movedUp && !this.programmatic) this.pinned = false;
    this.programmatic = false;
    this.lastTop = m.top;
  }

  touchStart(y: number): void {
    this.touching = true;
    this.touchY = y;
  }

  /** The finger moving down scrolls the content up: unpin on the first pixel. */
  touchMove(y: number): void {
    if (this.touchY !== null && y > this.touchY + 0.5) this.pinned = false;
    this.touchY = y;
  }

  touchEnd(): void {
    this.touching = false;
    this.touchY = null;
  }

  wheel(deltaY: number): void {
    if (deltaY < 0) this.pinned = false;
  }

  key(key: string): void {
    if (key === 'PageUp' || key === 'ArrowUp' || key === 'Home') this.pinned = false;
  }

  /** Whether content growth may scroll to the end now. */
  canFollow(): boolean {
    return this.pinned && !this.touching;
  }

  /** Before our own scrollTo (follow, jump, anchor compensation). */
  expectScroll(): void {
    this.programmatic = true;
  }

  /** An explicit jump to the end ("New messages", "Jump to latest", opening a chat). */
  pin(): void {
    this.pinned = true;
  }
}

function editable(t: EventTarget | null): boolean {
  const el = t as { tagName?: string; isContentEditable?: boolean } | null;
  return Boolean(el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable));
}

/** Wires the owner's gestures on `target` (the scroller, or window for a page scroller); returns the cleanup. */
export function attachIntent(target: EventTarget, s: StickToBottom): () => void {
  const y = (e: Event) => (e as TouchEvent).touches?.[0]?.clientY ?? 0;
  const handlers: [string, (e: Event) => void][] = [
    ['touchstart', (e) => s.touchStart(y(e))],
    ['touchmove', (e) => s.touchMove(y(e))],
    ['touchend', () => s.touchEnd()],
    ['touchcancel', () => s.touchEnd()],
    ['wheel', (e) => s.wheel((e as WheelEvent).deltaY)],
    // Keys typed into the composer (ArrowUp in a textarea) are not scrolling.
    ['keydown', (e) => !editable(e.target) && s.key((e as KeyboardEvent).key)],
  ];
  for (const [type, fn] of handlers) target.addEventListener(type, fn, { passive: true });
  return () => {
    for (const [type, fn] of handlers) target.removeEventListener(type, fn);
  };
}
