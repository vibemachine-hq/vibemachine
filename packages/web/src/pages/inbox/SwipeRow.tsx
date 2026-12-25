/**
 * `SwipeRow` (task VM-935, design VM-928 artboard 11): the phone gestures of an inbox card. Touch (and pen) only — a
 * mouse never swipes. A horizontal drag moves the card over its under-layer (right: green, left: red, Open: neutral)
 * and arms at 40 % of the width; letting go armed runs the action. A vertical move is the page's scroll. A press held
 * still for `LONG_PRESS_MS` selects the card for bulk actions; text fields keep both for themselves. The click that ends a swipe or a long press is
 * swallowed, so the card does not open as well.
 */
import { Check, ExternalLink, X } from 'lucide-react';
import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { armedSide, gestureAxis, LONG_PRESS_MS, swipeOffset, type SwipeAction, type SwipeActions } from './swipe.js';

interface Gesture {
  id: number;
  x0: number;
  y0: number;
  axis: 'x' | 'y' | null;
  width: number;
  /** The long press fired: this gesture is done. */
  pressed: boolean;
}

function Layer({ action, side, armed }: { action: SwipeAction; side: 'right' | 'left'; armed: boolean }) {
  const tone = action.kind === 'open' ? null : side === 'right' ? 'var(--green)' : 'var(--red)';
  const style = tone
    ? armed
      ? { background: tone, color: 'var(--bg)' }
      : { background: `color-mix(in srgb, ${tone} 18%, var(--s1))`, color: tone }
    : { background: armed ? 'var(--s3)' : 'var(--s2)', color: 'var(--tx)' };
  const icon =
    action.kind === 'open' ? (
      <ExternalLink size={16} aria-hidden />
    ) : side === 'right' ? (
      <Check size={16} aria-hidden />
    ) : (
      <X size={16} aria-hidden />
    );
  return (
    <div
      aria-hidden
      data-testid={`swipe-layer-${side}`}
      {...(armed ? { 'data-armed': '' } : {})}
      className={`absolute inset-0 flex items-center gap-2 px-4 text-[13px] font-semibold ${
        side === 'right' ? 'justify-start' : 'justify-end'
      }`}
      style={style}
    >
      {side === 'right' ? icon : null}
      <span className="max-w-[60%] truncate">{action.label}</span>
      {side === 'left' ? icon : null}
    </div>
  );
}

/**
 * A dialog the card opens (the ReasonDialog of a swipe left, VM-1075) lives inside the row: its taps and drags are its
 * own, never a swipe, and its clicks are never swallowed.
 */
export function inOverlay(target: EventTarget | null): boolean {
  const el = target as { closest?: (s: string) => unknown } | null;
  return !!el?.closest?.('[data-no-swipe], [aria-modal="true"]');
}

/**
 * A text field in the card (a note, an answer) keeps the phone's own gestures (VM-2658): a held press opens its text
 * menu, a drag moves the cursor or the selection.
 */
export function inTextField(target: EventTarget | null): boolean {
  const el = target as { closest?: (s: string) => unknown } | null;
  return !!el?.closest?.('textarea, input:not([type="checkbox"]):not([type="radio"]), [contenteditable="true"]');
}

export function SwipeRow({
  actions,
  onAction,
  onLongPress,
  disabled = false,
  children,
}: {
  actions: SwipeActions;
  onAction: (action: SwipeAction) => void;
  /** null: no long press (e.g. an answered card). */
  onLongPress: (() => void) | null;
  /** Selection mode: no swipes, a long press still toggles. */
  disabled?: boolean;
  children: ReactNode;
}) {
  const box = useRef<HTMLDivElement>(null);
  const g = useRef<Gesture | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // The click that follows a swipe or a long press must not open the card. Only that one: a gesture that ends without
  // a click (most touch drags) must not eat the next tap, so it expires.
  const swallow = useRef(false);
  const swallowTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const eatNextClick = () => {
    swallow.current = true;
    if (swallowTimer.current) clearTimeout(swallowTimer.current);
    swallowTimer.current = setTimeout(() => (swallow.current = false), 600);
  };
  const [dx, setDx] = useState(0);
  const [settling, setSettling] = useState(false);
  const swipes = !disabled && (!!actions.right || !!actions.left);

  const clear = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  };
  useEffect(
    () => () => {
      clear();
      if (swallowTimer.current) clearTimeout(swallowTimer.current);
    },
    [],
  );

  const reset = () => {
    clear();
    g.current = null;
    setSettling(true);
    setDx(0);
  };

  const down = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (inOverlay(e.target) || inTextField(e.target)) {
      swallow.current = false;
      return;
    }
    if (e.pointerType === 'mouse' || !e.isPrimary) return;
    // Buttons, checkboxes and links inside the card keep their own taps; a long press still works on them.
    const width = box.current?.getBoundingClientRect().width ?? 0;
    g.current = { id: e.pointerId, x0: e.clientX, y0: e.clientY, axis: null, width, pressed: false };
    swallow.current = false;
    setSettling(false);
    clear();
    if (onLongPress) {
      timer.current = setTimeout(() => {
        const cur = g.current;
        if (!cur || cur.axis) return;
        cur.pressed = true;
        eatNextClick();
        navigator.vibrate?.(20);
        onLongPress();
      }, LONG_PRESS_MS);
    }
  };

  const move = (e: ReactPointerEvent<HTMLDivElement>) => {
    const cur = g.current;
    if (!cur || cur.id !== e.pointerId || cur.pressed) return;
    const mx = e.clientX - cur.x0;
    const my = e.clientY - cur.y0;
    if (!cur.axis) {
      cur.axis = gestureAxis(mx, my);
      if (!cur.axis) return;
      clear();
      if (cur.axis === 'y' || !swipes) {
        g.current = null;
        return;
      }
      try {
        box.current?.setPointerCapture?.(e.pointerId);
      } catch {
        // Synthetic pointers (tests) cannot be captured; the moves still arrive on the card.
      }
    }
    setDx(swipeOffset(mx, cur.width, actions));
  };

  const up = (e: ReactPointerEvent<HTMLDivElement>) => {
    const cur = g.current;
    if (!cur || cur.id !== e.pointerId) return;
    if (cur.axis === 'x') {
      eatNextClick();
      const side = armedSide(e.clientX - cur.x0, cur.width, actions);
      const action = side ? actions[side] : null;
      reset();
      if (action) onAction(action);
      return;
    }
    // The click comes when the finger lifts, however long it was held (VM-2911).
    if (cur.pressed) eatNextClick();
    reset();
  };

  const width = g.current?.width || box.current?.getBoundingClientRect().width || 0;
  const armed = dx ? armedSide(dx, width, actions) : null;
  return (
    <div
      ref={box}
      data-testid="swipe-row"
      className="relative min-w-0 overflow-hidden rounded-lg max-md:rounded-xl"
      style={{ touchAction: swipes ? 'pan-y' : undefined }}
      onPointerDown={down}
      onPointerMove={move}
      onPointerUp={up}
      onPointerCancel={reset}
      onContextMenu={(e) => {
        // The phone's own long-press menu would cover the selection.
        if (g.current?.pressed || swallow.current) e.preventDefault();
      }}
      onClickCapture={(e) => {
        if (!swallow.current || inOverlay(e.target)) return;
        swallow.current = false;
        e.preventDefault();
        e.stopPropagation();
      }}
    >
      {dx > 0 && actions.right ? <Layer action={actions.right} side="right" armed={armed === 'right'} /> : null}
      {dx < 0 && actions.left ? <Layer action={actions.left} side="left" armed={armed === 'left'} /> : null}
      <div
        className="relative min-w-0"
        style={{
          transform: dx ? `translateX(${dx}px)` : undefined,
          transition: settling ? 'transform 160ms ease-out' : undefined,
        }}
        onTransitionEnd={() => setSettling(false)}
      >
        {children}
      </div>
    </div>
  );
}
