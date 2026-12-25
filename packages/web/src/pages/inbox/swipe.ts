/**
 * Phone gestures on inbox cards (task VM-935, design VM-928 artboards 11 and 12, `SwipeRow`): what a swipe right or
 * left does to a card, when a swipe arms, and how a long press is told from a scroll. Pure, so the card, the gesture
 * hook and the tests share them.
 *
 * - Swipe right = the recommended option, or OK / Got it / Approve / Done / Mark read.
 * - Swipe left = the negative option (Decline…, Reject…, Failed…, Change…), which opens the reason sheet.
 * - Gated approvals and owner checks are never answered by a swipe: a right swipe only opens the card (open
 *   question 2, default "open only"). Cards without a one-tap answer (secrets, re-logins, words, no recommendation)
 *   open as well.
 */
import type { InboxItem } from '@vibem/shared';
import { answerLabel, cardControls, needsDoubleKey, recommendedOf, type ControlsItem } from './answers.js';

/** A swipe arms at this share of the card's width (design: 40 %). */
export const SWIPE_ARM = 0.4;
/** A press held this long without moving starts selection mode. */
export const LONG_PRESS_MS = 500;
/** Moves under this many px are still a press (finger jitter); past it the gesture picks an axis. */
export const SLOP_PX = 10;

export type SwipeAction =
  /** Answer with an option (held for the undo window like a tap). */
  | { kind: 'answer'; option: string; label: string }
  /** "Got it" on a health item. */
  | { kind: 'acknowledge'; label: string }
  /** Open the card in place (the expanded card), nothing is answered. */
  | { kind: 'open'; label: string }
  /** A negative option: the reason sheet opens, nothing is sent before it. */
  | { kind: 'reason'; option: string; label: string };

export interface SwipeActions {
  right: SwipeAction | null;
  left: SwipeAction | null;
}

export type SwipeItem = ControlsItem & Pick<InboxItem, 'id'>;

const OPEN: SwipeAction = { kind: 'open', label: 'Open' };

/** What a swipe right and a swipe left do to a card (null: that side does nothing). */
export function swipeActions(item: SwipeItem): SwipeActions {
  if (item.status !== 'open') return { right: null, left: null };
  if (item.type === 'health') return { right: { kind: 'acknowledge', label: 'Got it' }, left: null };
  if (item.type === 'digest' || item.type === 'report') {
    const read = item.options.find((o) => o.key === 'read');
    return { right: read ? { kind: 'answer', option: 'read', label: read.label } : OPEN, left: null };
  }
  const controls = cardControls(item);
  if (controls.layout === 'none' || controls.layout === 'words') return { right: OPEN, left: null };
  const negative = controls.controls.find((c) => c.tone === 'negative');
  const left: SwipeAction | null = negative ? { kind: 'reason', option: negative.key, label: negative.label } : null;
  if (needsDoubleKey(item)) return { right: OPEN, left };
  let key: string | null;
  if (controls.layout === 'pair') key = controls.controls.find((c) => c.tone === 'positive')?.key ?? null;
  else key = recommendedOf(item);
  // The recommended option is never a negative one by a swipe right (it would skip the reason).
  if (!key || controls.controls.find((c) => c.key === key)?.tone === 'negative') return { right: OPEN, left };
  return { right: { kind: 'answer', option: key, label: answerLabel(controls, key) }, left };
}

/** Which side a drag of `dx` px on a card `width` px wide has armed (null: not far enough, or nothing there). */
export function armedSide(dx: number, width: number, actions: SwipeActions): 'right' | 'left' | null {
  if (width <= 0) return null;
  if (dx >= width * SWIPE_ARM && actions.right) return 'right';
  if (-dx >= width * SWIPE_ARM && actions.left) return 'left';
  return null;
}

/**
 * How far the card follows the finger: freely towards a side with an action, with resistance (a quarter) towards a
 * side without one, never past the card's width.
 */
export function swipeOffset(dx: number, width: number, actions: SwipeActions): number {
  const has = dx > 0 ? !!actions.right : !!actions.left;
  const moved = has ? dx : dx / 4;
  return Math.max(-width, Math.min(width, moved));
}

/** The axis a move picks once it leaves the slop: horizontal = a swipe, vertical = a scroll (the page's). */
export function gestureAxis(dx: number, dy: number): 'x' | 'y' | null {
  if (Math.abs(dx) < SLOP_PX && Math.abs(dy) < SLOP_PX) return null;
  return Math.abs(dx) > Math.abs(dy) ? 'x' : 'y';
}

/** A gesture that ends without a click (most touch drags) must not eat a later one: the wait for it ends after this. */
export const CLICK_WAIT_MS = 600;

/** An object, not `true`: Node's EventTarget (unit tests) does not remove a listener by the bare boolean. */
const CAPTURE = { capture: true };

/**
 * Swallows the one click that ends a swipe or a long press. It listens on the window, not on the card: selection mode
 * moves the card aside, so the finger may lift over the new checkbox next to it (VM-3030). While it waits it also keeps
 * the phone's own long-press menu closed. A new press ends the wait: its click is its own. `skip`: targets whose clicks
 * are never swallowed.
 */
export function clickEater(win: () => EventTarget, skip: (target: EventTarget | null) => boolean) {
  let on: EventTarget | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const click = (e: Event) => {
    if (skip(e.target)) return;
    disarm();
    e.preventDefault();
    e.stopPropagation();
  };
  const menu = (e: Event) => e.preventDefault();
  const disarm = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    on?.removeEventListener('click', click, CAPTURE);
    on?.removeEventListener('contextmenu', menu, CAPTURE);
    on?.removeEventListener('pointerdown', disarm, CAPTURE);
    on = null;
  };
  /** The gesture is decided but the finger is still down: wait as long as it is held (VM-2911). */
  const hold = () => {
    disarm();
    on = win();
    on.addEventListener('click', click, CAPTURE);
    on.addEventListener('contextmenu', menu, CAPTURE);
    on.addEventListener('pointerdown', disarm, CAPTURE);
  };
  /** The finger lifted: its click comes now or never. */
  const release = () => {
    hold();
    timer = setTimeout(disarm, CLICK_WAIT_MS);
  };
  return { hold, release, disarm };
}
