import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Link } from 'react-router';
import glossary from './glossary.json';

export type GlossaryKey = keyof typeof glossary;

/** A term's explanation as plain text, for the tooltip of a control: `GlossaryTerm` is a button and fits in no other. */
export function glossaryDescription(term: GlossaryKey): string {
  return glossary[term].description;
}

export interface HintPosition {
  top: number;
  left: number;
  below: boolean;
}

interface Box {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

/**
 * Where a term hint goes (VM-1878), in viewport coordinates for a fixed hint: above the term unless there is no room
 * above and more below; left-aligned with the term, kept inside the viewport. The hint lives in a portal, so no
 * clipping ancestor (a truncated heading, the page's scroll area) can hide it or let what is under it take the click.
 */
export function hintPosition(
  term: Box,
  hint: { width: number; height: number },
  viewport: { width: number; height: number },
  gap = 8,
  margin = 8,
): HintPosition {
  const roomAbove = term.top - margin;
  const roomBelow = viewport.height - margin - term.bottom;
  const below = roomAbove < hint.height + gap && roomBelow > roomAbove;
  const top = below ? term.bottom + gap : term.top - gap - hint.height;
  const maxLeft = viewport.width - margin - hint.width;
  const left = Math.max(margin, Math.min(term.left, maxLeft));
  return { top, left, below };
}

/**
 * One hint open at a time (VM-1982): opening a hint closes the one open before it, so two pinned hints never stack
 * over the controls.
 */
export function hintRegistry() {
  let current: (() => void) | null = null;
  return {
    /** `close` is the hint that opens now: the one open before it closes. */
    claim(close: () => void): void {
      if (current && current !== close) current();
      current = close;
    },
    /** The hint closed (or went away). */
    release(close: () => void): void {
      if (current === close) current = null;
    },
  };
}

const openHints = hintRegistry();

/**
 * A short, keyboard and touch friendly definition with a route to the full glossary entry. It is a button: never put it
 * inside another button or link, it would take their clicks (VM-2678; `glossaryDescription` as a `title` there). A pinned (tapped) hint
 * closes on a tap or click outside it and its term, on Escape, and when another hint opens (VM-1982).
 */
export function GlossaryTerm({ term, children }: { term: GlossaryKey; children?: ReactNode }) {
  const [open, setOpen] = useState(false);
  const [hovered, setHovered] = useState(false);
  const visible = open || hovered;
  const entry = glossary[term];
  const id = `glossary-hint-${useId().replaceAll(':', '')}-${term.replaceAll(' ', '-')}`;
  const termRef = useRef<HTMLButtonElement>(null);
  const hintRef = useRef<HTMLSpanElement>(null);
  const [pos, setPos] = useState<HintPosition | null>(null);
  const leaveTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // Placed before paint and again only when the page scrolls or resizes: an open hint stays still (VM-1878).
  useLayoutEffect(() => {
    if (!visible) {
      setPos(null);
      return;
    }
    const place = () => {
      if (!termRef.current || !hintRef.current) return;
      const t = termRef.current.getBoundingClientRect();
      const h = hintRef.current.getBoundingClientRect();
      const next = hintPosition(t, h, { width: window.innerWidth, height: window.innerHeight });
      setPos((p) => (p && p.top === next.top && p.left === next.left ? p : next));
    };
    place();
    window.addEventListener('scroll', place, true);
    window.addEventListener('resize', place);
    return () => {
      window.removeEventListener('scroll', place, true);
      window.removeEventListener('resize', place);
    };
  }, [visible]);
  useEffect(() => () => clearTimeout(leaveTimer.current), []);
  // A dismissed hint stays closed while the pointer still rests on its term: hover opens it again only after leaving.
  const dismissed = useRef(false);
  const close = useCallback(() => {
    clearTimeout(leaveTimer.current);
    dismissed.current = true;
    setOpen(false);
    setHovered(false);
  }, []);
  useEffect(() => {
    if (!visible) return;
    openHints.claim(close);
    return () => openHints.release(close);
  }, [visible, close]);
  // A pinned hint: a press outside the term and the hint, or Escape anywhere, dismisses it.
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && (termRef.current?.contains(target) || hintRef.current?.contains(target))) return;
      close();
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close();
    };
    document.addEventListener('pointerdown', outside, true);
    // Capture: a page handler that stops Escape (a dialog, a search field) must not keep the hint open.
    document.addEventListener('keydown', escape, true);
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('keydown', escape, true);
    };
  }, [open, close]);
  // Hover leaves through the gap between term and hint: a short grace keeps it open on the way to the link.
  const enter = () => {
    clearTimeout(leaveTimer.current);
    if (!dismissed.current) setHovered(true);
  };
  const leave = () => {
    dismissed.current = false;
    clearTimeout(leaveTimer.current);
    leaveTimer.current = setTimeout(() => setHovered(false), 150);
  };
  return (
    <span className="group relative inline" onMouseEnter={enter} onMouseLeave={leave}>
      <button
        ref={termRef}
        type="button"
        aria-describedby={visible ? id : undefined}
        aria-expanded={visible}
        onClick={(event) => {
          event.stopPropagation();
          dismissed.current = false;
          setOpen((value) => !value);
        }}
        onKeyDown={(event) => {
          if (event.key === 'Escape') close();
        }}
        // Phones get a 44 px tall touch area around the one-line term (VM-1879, the sweep's touch-target rule).
        className="rounded-sm underline decoration-dotted underline-offset-2 hover:decoration-solid focus-visible:outline-2 focus-visible:outline-blue max-md:relative max-md:after:absolute max-md:after:inset-x-0 max-md:after:-inset-y-[13px] max-md:after:content-['']"
      >
        {children ?? entry.label}
      </button>
      {visible && typeof document !== 'undefined'
        ? createPortal(
            <span
              ref={hintRef}
              id={id}
              role="tooltip"
              data-placement={pos ? (pos.below ? 'below' : 'above') : undefined}
              onMouseEnter={enter}
              onMouseLeave={leave}
              onClick={(event) => event.stopPropagation()}
              style={pos ? { top: pos.top, left: pos.left } : { top: 0, left: 0, visibility: 'hidden' }}
              className="fixed z-50 block w-64 max-w-[min(18rem,80vw)] rounded-md border border-bd bg-s1 p-3 text-start text-xs leading-relaxed font-normal whitespace-normal text-tx shadow-xl"
            >
              <span className="block">{entry.description}</span>
              <Link
                to={`/glossary#${term.replaceAll(' ', '-')}`}
                onClick={() => setOpen(false)}
                className="mt-1 inline-block text-blue hover:underline"
              >
                Read in glossary
              </Link>
            </span>,
            document.body,
          )
        : null}
    </span>
  );
}

const TERMS = (Object.keys(glossary) as GlossaryKey[]).sort((a, b) => b.length - a.length);
const TERM_PATTERN = new RegExp(
  `\\b(${TERMS.map((term) => `${escapeRegex(term)}${term.endsWith('s') ? '' : 's?'}`).join('|')})\\b`,
  'gi',
);

/** Whether {@link GlossaryText} puts a term button into this text: such text must not be `aria-hidden` (VM-2693). */
export function hasGlossaryTerm(text: string): boolean {
  return text.search(TERM_PATTERN) !== -1;
}

/** Add hints to ordinary UI copy without changing the source text or its punctuation. */
export function GlossaryText({ children }: { children: string }) {
  const out: ReactNode[] = [];
  let end = 0;
  for (const match of children.matchAll(TERM_PATTERN)) {
    const index = match.index ?? 0;
    const text = match[0];
    const normalized = text.toLowerCase().replace(/s$/, '');
    const key = TERMS.find((term) => term.toLowerCase() === normalized);
    if (!key) continue;
    if (index > end) out.push(children.slice(end, index));
    out.push(
      <GlossaryTerm key={`${index}-${key}`} term={key}>
        {text}
      </GlossaryTerm>,
    );
    end = index + text.length;
  }
  if (end === 0) return children;
  if (end < children.length) out.push(children.slice(end));
  return <>{out}</>;
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** The glossary's entries as a reader looks them up: by the alphabet, the term with a capital (VM-2772). */
const ENTRIES = (Object.keys(glossary) as GlossaryKey[])
  .map((term) => {
    const { label, description } = glossary[term];
    return { term, label: label.charAt(0).toUpperCase() + label.slice(1), description };
  })
  .sort((a, b) => a.label.localeCompare(b.label, 'en'));

export function GlossaryPage() {
  return (
    // The top bar has the page's h1 and the shell its main region (VM-2693).
    <div className="mx-auto flex max-w-3xl flex-col gap-5">
      <p className="text-sm text-tx2">Plain-language explanations of terms used across the workspace.</p>
      <dl className="flex flex-col divide-y divide-bd rounded-lg border border-bd bg-s1 px-4">
        {ENTRIES.map(({ term, label, description }) => (
          <div id={term.replaceAll(' ', '-')} key={term} className="py-3">
            <dt className="font-medium">{label}</dt>
            <dd className="mt-1 text-sm text-tx2">{description}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}
