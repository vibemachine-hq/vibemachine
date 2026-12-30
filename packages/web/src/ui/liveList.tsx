/**
 * Live lists that never reorder under the pointer (VM-691, DESIGN §3: "new items fade in, never reorder under the
 * cursor"). While the pointer is over the list, items that arrive above rows already shown are held behind an "n new"
 * button; they come in when the pointer leaves or the button is pressed, and fade in (`.vm-fade-in`, off with
 * prefers-reduced-motion). Rows already shown keep updating in place, removed rows go (an answered item must vanish),
 * and items below every shown row (Load more) come in at once: they move nothing.
 */
import { ArrowUp } from 'lucide-react';
import { useReducer, useRef, useState, type PointerEvent } from 'react';

export interface Admitted<T> {
  shown: T[];
  /** Keys shown now that were not shown before. */
  admitted: string[];
  held: number;
}

/**
 * Which items to show: the known ones, plus new ones unless `hold` and they would land above a known row. Pure: the
 * caller adds `admitted` to `known`, with their cards. `cardOf` names a card that shows several items and lists new ones
 * by itself (VM-3146): an item held for a card on screen is not counted, and it comes in once it is all the card has
 * left, so the card stays.
 */
export function admitLive<T>(
  items: readonly T[],
  keyOf: (t: T) => string,
  known: ReadonlySet<string>,
  hold: boolean,
  cardOf: (t: T) => string | null = () => null,
): Admitted<T> {
  const onScreen = new Set(items.filter((t) => known.has(keyOf(t))).map(cardOf));
  let lastKnown = -1;
  items.forEach((t, i) => {
    if (known.has(keyOf(t))) lastKnown = i;
  });
  const shown: T[] = [];
  const admitted: string[] = [];
  let held = 0;
  items.forEach((t, i) => {
    const k = keyOf(t);
    const card = cardOf(t);
    const cardKnown = card !== null && known.has(card);
    if (known.has(k)) shown.push(t);
    else if (!hold || i > lastKnown || (cardKnown && !onScreen.has(card))) {
      shown.push(t);
      admitted.push(k);
    } else if (!cardKnown) held++;
  });
  return { shown, admitted, held };
}

export interface LiveList<T> {
  items: T[];
  /** Items waiting while the pointer is over the list. */
  held: number;
  /** Show the held items now. */
  release: () => void;
  /** Whether a row arrived live (gets `.vm-fade-in`); the first load and a `resetKey` change do not fade. */
  fresh: (key: string) => boolean;
  /** Spread on the list's container. */
  hoverProps: {
    onPointerEnter: (e: PointerEvent) => void;
    onPointerLeave: (e: PointerEvent) => void;
  };
}

/**
 * `items` in their fresh order (undefined while loading); `resetKey` names the query (view, filters): a new one shows
 * its items as they are.
 */
export function useLiveList<T>(
  items: readonly T[] | undefined,
  keyOf: (t: T) => string,
  resetKey: string,
  cardOf: (t: T) => string | null = () => null,
): LiveList<T> {
  const [hovered, setHovered] = useState(false);
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  const known = useRef<Set<string> | null>(null);
  const arrived = useRef(new Set<string>());
  const query = useRef(resetKey);
  const releasing = useRef(false);
  if (items && (known.current === null || query.current !== resetKey)) {
    known.current = new Set(items.map(keyOf));
    arrived.current = new Set();
    query.current = resetKey;
  }
  const hoverProps = {
    // Touch has no hover: a finger lifting would release at once anyway.
    onPointerEnter: (e: PointerEvent) => e.pointerType !== 'touch' && setHovered(true),
    onPointerLeave: () => setHovered(false),
  };
  const release = () => {
    releasing.current = true;
    rerender();
  };
  if (!items || !known.current) {
    return { items: items ? [...items] : [], held: 0, release, fresh: () => false, hoverProps };
  }
  // The refs only ever grow by what this render shows, so a repeated render (StrictMode) gives the same result.
  const res = admitLive(items, keyOf, known.current, hovered && !releasing.current, cardOf);
  releasing.current = false;
  for (const k of res.admitted) {
    known.current.add(k);
    arrived.current.add(k);
  }
  for (const t of res.shown) {
    const card = cardOf(t);
    if (card !== null) known.current.add(card);
  }
  const fresh = (k: string) => arrived.current.has(k);
  return { items: res.shown, held: res.held, release, fresh, hoverProps };
}

/**
 * The "n new" button of a list holding items: it floats over the list's top edge (the container is `relative`), so
 * showing it moves no row either.
 */
export function HeldItems({ count, onShow, noun = 'new' }: { count: number; onShow: () => void; noun?: string }) {
  if (count === 0) return null;
  return (
    <div className="pointer-events-none absolute inset-x-0 top-0 z-10 flex -translate-y-1/2 justify-center">
      <button
        type="button"
        onClick={onShow}
        className="pointer-events-auto inline-flex h-7 items-center gap-1 rounded-full border border-bd bg-s1 px-3 text-[12px] font-semibold text-ac shadow-sm hover:bg-s2 max-md:h-9"
      >
        <ArrowUp size={12} aria-hidden="true" />
        {`${count} ${noun}`}
      </button>
    </div>
  );
}
