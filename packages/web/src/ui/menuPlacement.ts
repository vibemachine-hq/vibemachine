/**
 * Where a small menu opened from a button goes (VM-2097): `position: fixed`, so a parent with `overflow: hidden`
 * (a lane card) cannot clip it; right-aligned to the button; below it when it fits above the bottom inset (the phone
 * tab bar), else above it when there is more room there. Either way it is capped to the room it has and scrolls inside.
 */
import type { CSSProperties } from 'react';

const GAP = 4;
const EDGE = 8;

export function menuPlacement(
  button: Pick<DOMRect, 'top' | 'bottom' | 'right'>,
  menuHeight: number,
  viewport: { width: number; height: number },
  bottomInset = 0,
): CSSProperties {
  const floor = viewport.height - bottomInset - EDGE;
  const below = floor - (button.bottom + GAP);
  const above = button.top - GAP - EDGE;
  const right = Math.max(EDGE, viewport.width - button.right);
  if (menuHeight <= below || below >= above) {
    return { position: 'fixed', right, top: button.bottom + GAP, maxHeight: Math.max(0, below), overflowY: 'auto' };
  }
  return {
    position: 'fixed',
    right,
    bottom: viewport.height - button.top + GAP,
    maxHeight: Math.max(0, above),
    overflowY: 'auto',
  };
}
