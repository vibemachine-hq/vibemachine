/**
 * Command palette (task 72, DESIGN §4 CommandPalette): a modal over the scrim with a query field and one listbox of
 * two groups — "Jump to" (nav sections and projects by name) and "Search results" (top 5 of `GET /search`, debounced
 * 200 ms, plus "All results" → `/search?q=`). ↑↓ move, ↵ opens, Esc closes. The shell opens it (Ctrl K) with
 * `open`/`onClose`; on phones it is full-width near the top.
 */
import { useQuery } from '@tanstack/react-query';
import type { SearchHit } from '@vibem/shared';
import { CornerDownLeft, FolderKanban, Search, type LucideIcon } from 'lucide-react';
import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { useNavigate } from 'react-router';
import { errorMessage } from '../lib/api.js';
import { Highlighted, fetchSearch, hitHref, searchHref, searchTypeTone, useDebounced } from '../pages/SearchPage.js';
import { Pill } from '../ui/kit.js';
import { useProjects } from '../ui/projects.js';
import { NAV } from './nav.js';

// ── Pure helpers (unit-tested) ────────────────────────────────────────────────────────────────────────────────────

/** Search hits shown in the palette. */
export const PALETTE_HITS = 5;
/** Jump targets shown at most. */
export const PALETTE_JUMPS = 8;
/** Debounce of the palette's search request. */
export const PALETTE_DEBOUNCE_MS = 200;

/** Query key of the palette's search (under `['search', …]`). */
export const paletteSearchKey = (q: string) => ['search', 'palette', q, PALETTE_HITS] as const;

export interface JumpTarget {
  /** Stable id (`nav:/inbox`, `project:<id>`). */
  id: string;
  label: string;
  /** Section or project slug shown on the right. */
  hint: string;
  href: string;
  kind: 'nav' | 'project';
}

export function jumpTargets(projects: readonly { id: string; slug: string; name: string }[]): JumpTarget[] {
  return [
    ...NAV.map((n) => ({ id: `nav:${n.to}`, label: n.label, hint: 'Go to', href: n.to, kind: 'nav' as const })),
    ...projects.map((p) => ({
      id: `project:${p.id}`,
      label: p.name,
      hint: p.slug,
      href: `/projects/${encodeURIComponent(p.slug)}`,
      kind: 'project' as const,
    })),
  ];
}

/**
 * Jump targets matching `q` (case-insensitive, on label or slug): label prefix, then a word of the label starting
 * with it, then any substring; the original order (nav before projects) breaks ties. Empty `q` = the nav sections.
 */
export function rankJumps(targets: readonly JumpTarget[], q: string, max = PALETTE_JUMPS): JumpTarget[] {
  const needle = q.trim().toLowerCase();
  if (!needle) return targets.filter((t) => t.kind === 'nav').slice(0, max);
  const score = (t: JumpTarget): number => {
    const label = t.label.toLowerCase();
    if (label.startsWith(needle)) return 0;
    if (label.split(/[\s\-_/·]+/).some((w) => w.startsWith(needle))) return 1;
    if (label.includes(needle)) return 2;
    if (t.kind === 'project' && t.hint.toLowerCase().includes(needle)) return 3;
    return -1;
  };
  return targets
    .map((t, i) => ({ t, i, s: score(t) }))
    .filter((x) => x.s >= 0)
    .sort((a, b) => a.s - b.s || a.i - b.i)
    .slice(0, max)
    .map((x) => x.t);
}

export type PaletteOption =
  | { kind: 'jump'; id: string; href: string; target: JumpTarget }
  | { kind: 'hit'; id: string; href: string; hit: SearchHit }
  | { kind: 'all'; id: string; href: string; q: string };

/** The flat option list in display order: jumps, search hits, then "All results" when there is a query. */
export function paletteOptions(
  jumps: readonly JumpTarget[],
  hits: readonly SearchHit[],
  q: string,
  slugOf: (id: string) => string | undefined,
): PaletteOption[] {
  const query = q.trim();
  return [
    ...jumps.map((t) => ({ kind: 'jump' as const, id: t.id, href: t.href, target: t })),
    ...hits
      .slice(0, PALETTE_HITS)
      .map((h) => ({ kind: 'hit' as const, id: `hit:${h.type}:${h.id}`, href: hitHref(h, slugOf), hit: h })),
    ...(query ? [{ kind: 'all' as const, id: 'all', href: searchHref(query), q: query }] : []),
  ];
}

/** Next active index for ↑/↓ (wraps; -1 when there are no options). */
export function moveActive(active: number, delta: 1 | -1, count: number): number {
  if (count <= 0) return -1;
  if (active < 0) return delta === 1 ? 0 : count - 1;
  return (active + delta + count) % count;
}

// ── Component ─────────────────────────────────────────────────────────────────────────────────────────────────────

export function CommandPalette({
  open,
  onClose,
  initialQuery = '',
}: {
  open: boolean;
  onClose: () => void;
  /** Text to start with (e.g. what was typed in the top bar). */
  initialQuery?: string;
}) {
  if (!open) return null;
  return <PaletteDialog onClose={onClose} initialQuery={initialQuery} />;
}

function PaletteDialog({ onClose, initialQuery }: { onClose: () => void; initialQuery: string }) {
  const navigate = useNavigate();
  const base = useId();
  const listId = `${base}-list`;
  const optId = (i: number) => `${base}-opt-${i}`;
  const input = useRef<HTMLInputElement>(null);
  const [text, setText] = useState(initialQuery);
  const [active, setActive] = useState(0);
  const debounced = useDebounced(text.trim(), PALETTE_DEBOUNCE_MS);

  useEffect(() => input.current?.focus(), []);

  const projects = useProjects();
  const slugOf = (id: string) => projects.data?.find((p) => p.id === id)?.slug;
  const search = useQuery({
    queryKey: paletteSearchKey(debounced),
    queryFn: async () => (await fetchSearch(debounced, [], null, PALETTE_HITS)).items,
    enabled: debounced.length > 0,
    staleTime: 15_000,
  });
  const hits = search.data ?? [];

  const jumps = rankJumps(jumpTargets(projects.data ?? []), text);
  const options = paletteOptions(jumps, debounced && text.trim() ? hits : [], text, slugOf);
  const current = active >= 0 && active < options.length ? active : options.length ? 0 : -1;

  useEffect(() => {
    if (current >= 0) document.getElementById(optId(current))?.scrollIntoView?.({ block: 'nearest' });
    // `optId` only depends on the stable `useId` value.
  }, [current]);

  const go = (o: PaletteOption | undefined) => {
    if (!o) return;
    onClose();
    navigate(o.href);
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      setActive(moveActive(current, e.key === 'ArrowDown' ? 1 : -1, options.length));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      go(options[current]);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      onClose();
    }
  };

  const jumpCount = jumps.length;
  const hitOptions = options.filter((o) => o.kind !== 'jump');
  const searching = debounced.length > 0 && (search.isFetching || debounced !== text.trim());

  const renderOption = (o: PaletteOption, i: number) => {
    const selected = i === current;
    return (
      <li
        key={o.id}
        id={optId(i)}
        role="option"
        aria-selected={selected}
        onMouseMove={() => (active !== i ? setActive(i) : undefined)}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => go(o)}
        className={`flex min-h-10 cursor-pointer items-center gap-2.5 rounded-md px-3 py-1.5 text-[13px] max-md:min-h-12 ${
          selected ? 'bg-s3 text-tx' : 'text-tx2'
        }`}
      >
        {o.kind === 'jump' ? <JumpRow target={o.target} /> : null}
        {o.kind === 'hit' ? <HitRow hit={o.hit} /> : null}
        {o.kind === 'all' ? (
          <>
            <Search size={14} aria-hidden className="shrink-0 text-tx3" />
            <span className="min-w-0 flex-1 truncate">
              All results for <span className="font-semibold text-tx">{`“${o.q}”`}</span>
            </span>
          </>
        ) : null}
        {selected ? <CornerDownLeft size={14} aria-hidden className="shrink-0 text-tx3" /> : null}
      </li>
    );
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center px-3 pt-[12vh] max-md:px-2 max-md:pt-2"
      style={{ background: 'var(--scrim)' }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Command palette"
        onKeyDown={onKeyDown}
        className="flex max-h-[70vh] w-[640px] max-w-full min-w-0 flex-col overflow-hidden rounded-lg border border-bd bg-s1 shadow-2xl max-md:max-h-[85vh] max-md:w-full"
      >
        <div className="relative shrink-0 border-b border-bd">
          <Search size={16} className="pointer-events-none absolute top-1/2 left-4 -translate-y-1/2 text-tx3" />
          <input
            ref={input}
            type="text"
            role="combobox"
            aria-expanded="true"
            aria-controls={listId}
            aria-autocomplete="list"
            aria-activedescendant={current >= 0 ? optId(current) : undefined}
            aria-label="Jump to or search"
            autoFocus
            autoComplete="off"
            spellCheck={false}
            value={text}
            onChange={(e) => {
              setText(e.target.value);
              setActive(0);
            }}
            placeholder="Jump to a page or project, or search…"
            className="h-12 w-full min-w-0 bg-transparent pr-4 pl-11 text-[15px] text-tx outline-none placeholder:text-tx3"
          />
        </div>

        <ul id={listId} role="listbox" aria-label="Results" className="min-h-0 flex-1 overflow-y-auto p-2">
          {jumpCount ? (
            <li role="presentation">
              <GroupLabel>Jump to</GroupLabel>
              <ul role="group" aria-label="Jump to">
                {options.slice(0, jumpCount).map((o, i) => renderOption(o, i))}
              </ul>
            </li>
          ) : null}
          {text.trim() ? (
            <li role="presentation" className={jumpCount ? 'mt-2' : ''}>
              <GroupLabel>
                Search results
                {searching ? <span className="ml-2 font-normal tracking-normal normal-case">searching…</span> : null}
              </GroupLabel>
              <ul role="group" aria-label="Search results">
                {hitOptions.map((o, i) => renderOption(o, jumpCount + i))}
              </ul>
              {search.isError ? (
                <p className="px-3 py-1.5 text-[12px] text-red">{`Search failed: ${errorMessage(search.error)}`}</p>
              ) : !searching && search.data && hits.length === 0 ? (
                <p className="px-3 py-1.5 text-[12px] text-tx3">No matching tasks, inbox items or memory.</p>
              ) : null}
            </li>
          ) : null}
          {!options.length ? (
            <li role="presentation" className="px-3 py-3 text-[13px] text-tx3">
              Nothing matches.
            </li>
          ) : null}
        </ul>

        <footer className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-1 border-t border-bd px-4 py-2 text-[11px] text-tx3">
          <span>
            <Kbd>↑</Kbd> <Kbd>↓</Kbd> navigate
          </span>
          <span>
            <Kbd>↵</Kbd> open
          </span>
          <span>
            <Kbd>Esc</Kbd> close
          </span>
        </footer>
      </div>
    </div>
  );
}

function GroupLabel({ children }: { children: ReactNode }) {
  return (
    <div className="px-3 pt-1 pb-1 text-[11px] font-semibold tracking-wide text-tx3 uppercase" aria-hidden>
      {children}
    </div>
  );
}

function Kbd({ children }: { children: ReactNode }) {
  return <kbd className="rounded border border-bd px-1 font-mono text-[10px] text-tx2">{children}</kbd>;
}

function JumpRow({ target }: { target: JumpTarget }) {
  const Icon: LucideIcon =
    target.kind === 'nav' ? (NAV.find((n) => n.to === target.href)?.icon ?? Search) : FolderKanban;
  return (
    <>
      <Icon size={14} aria-hidden className="shrink-0 text-tx3" />
      <span className="min-w-0 flex-1 truncate text-tx">{target.label}</span>
      <span className="shrink-0 truncate font-mono text-[11px] text-tx3 max-md:hidden">
        {target.kind === 'project' ? target.hint : 'page'}
      </span>
    </>
  );
}

function HitRow({ hit }: { hit: SearchHit }) {
  return (
    <span className="flex min-w-0 flex-1 flex-col">
      <span className="flex min-w-0 items-center gap-2">
        <Pill tone={searchTypeTone(hit.type)}>{hit.type}</Pill>
        {hit.key ? <span className="shrink-0 font-mono text-[11px] text-tx3">{hit.key}</span> : null}
        <span className="min-w-0 truncate text-tx">{hit.title}</span>
      </span>
      {hit.snippet ? <Highlighted snippet={hit.snippet} className="truncate text-[12px] text-tx3" /> : null}
    </span>
  );
}
