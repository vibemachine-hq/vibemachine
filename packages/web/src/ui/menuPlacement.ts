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

/** Narrowest list under a field: model ids and their hints need it in a table's narrow column. */
const LIST_MIN_WIDTH = 260;

/**
 * The same for the list of a field (VM-2811, the model picker): as wide as the field and aligned to its left edge, and
 * never higher than `maxHeight`.
 */
export function listPlacement(
  field: Pick<DOMRect, 'top' | 'bottom' | 'left' | 'right' | 'width'>,
  listHeight: number,
  viewport: { width: number; height: number },
  bottomInset: number,
  maxHeight: number,
): CSSProperties {
  const { right: _right, ...place } = menuPlacement(field, Math.min(listHeight, maxHeight), viewport, bottomInset);
  const width = Math.min(Math.max(field.width, LIST_MIN_WIDTH), viewport.width - 2 * EDGE);
  const left = Math.max(EDGE, Math.min(field.left, viewport.width - EDGE - width));
  return { ...place, left, width, maxHeight: Math.min(maxHeight, Number(place.maxHeight)) };
}
