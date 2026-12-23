/**
 * Command palette (task 72, DESIGN §4 CommandPalette): a modal over the scrim with a query field and one listbox of
 * two groups — "Jump to" (nav sections and projects by name) and "Search results" (top 5 of `GET /search`, debounced
 * 200 ms, plus "All results" → `/search?q=`). ↑↓ move, ↵ opens, Esc closes. The shell opens it (Ctrl K) with
 * `open`/`onClose`; on phones it is full-width near the top.
 *
 * Task 385: an "Actions" group between them — Run now / Pause / Resume / Create task… for the project you are in (or
 * the projects the query names) and New project / New workshop; Tab moves to the next group.
 */
import { useMutation, useQueryClient, useQuery } from '@tanstack/react-query';
import type { OwnerPreferences, Project, Run, SearchHit } from '@vibem/shared';
import {
  CornerDownLeft,
  FolderKanban,
  History,
  Pause,
  Pin,
  PinOff,
  Play,
  Plus,
  Search,
  SlidersHorizontal,
  type LucideIcon,
} from 'lucide-react';
import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { useModal } from '../ui/useModal.js';
import { useLocation, useNavigate } from 'react-router';
import { api, errorMessage } from '../lib/api.js';
import { Highlighted, fetchSearch, hitHref, searchHref, searchTypeTone, useDebounced } from '../pages/SearchPage.js';
import { ErrorLine, Pill } from '../ui/kit.js';
import { useProjects } from '../ui/projects.js';
import { PREFERENCES_KEY, usePins, useSetPinned } from '../ui/pins.js';
import { NAV_TARGETS } from './nav.js';
import { platformHref, projectHref, searchSettings } from '../ui/settingsSearchModel.js';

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
  kind: 'nav' | 'project' | 'setting';
}

/** Settings matching the query shown under Jump to (task 549). */
export const PALETTE_SETTINGS = 4;

/**
 * Settings and settings sections matching `q` as jump targets: in a project to that project's value (keys only the
 * platform has stay on the platform page), elsewhere to the platform value.
 */
export function settingJumps(q: string, projectSlug: string | null, max = PALETTE_SETTINGS): JumpTarget[] {
  return searchSettings(q, undefined, max).map((h) => {
    const inProject = projectSlug ? projectHref(h, projectSlug) : null;
    return {
      id: `setting:${h.kind}:${h.id}`,
      label: h.kind === 'section' ? `Settings › ${h.label}` : h.label,
      hint: inProject ? `${projectSlug} setting` : 'setting',
      href: inProject ?? platformHref(h),
      kind: 'setting' as const,
    };
  });
}

export function jumpTargets(projects: readonly { id: string; slug: string; name: string }[]): JumpTarget[] {
  return [
    ...NAV_TARGETS.map((n) => ({ id: `nav:${n.to}`, label: n.label, hint: 'Go to', href: n.to, kind: 'nav' as const })),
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

/** Palette actions (task 385). `run`/`pause`/`resume` call the API; the others navigate to `href`. */
export interface PaletteAction {
  id: string;
  label: string;
  /** Right-hand hint: the project slug, "page" (opens a page) or "dialog" (opens a dialog; task VM-382). */
  hint: string;
  href: string;
  do?: { op: 'run' | 'pause' | 'resume' | 'pin' | 'unpin'; project: Pick<Project, 'id' | 'slug'> };
}

/** At most this many projects get actions for one query. */
const ACTION_PROJECTS = 2;

const GLOBAL_ACTIONS: PaletteAction[] = [
  // History is a jump target ('History', VM-1244); no second 'History & undo' action for the same page (VM-1245).
  { id: 'action:new-project', label: 'New project…', hint: 'dialog', href: '/projects?new=1' },
  { id: 'action:new-workshop', label: 'New workshop…', hint: 'dialog', href: '/projects?new=workshop' },
];

type ProjectVerb = 'run' | 'pause' | 'resume' | 'task' | 'pin' | 'unpin';

/** Phrases a query can start with to ask for a project action (task 400); the first one is the label's verb. */
const VERB_PHRASES: Record<ProjectVerb, readonly string[]> = {
  run: ['run now', 'start run'],
  pause: ['pause'],
  resume: ['resume', 'unpause'],
  task: ['create task', 'new task', 'add task'],
  // Task 539: pin to / unpin from the sidebar.
  pin: ['pin project', 'pin'],
  unpin: ['unpin project', 'unpin'],
};

/** Verbs whose phrase the whole needle is a prefix of (or a word of which it starts), e.g. `pau`, `task`. */
function verbsMatching(needle: string): ProjectVerb[] {
  if (needle.length < 2) return [];
  return (Object.keys(VERB_PHRASES) as ProjectVerb[]).filter((v) =>
    VERB_PHRASES[v].some(
      (ph) => ph.startsWith(needle) || (!needle.includes(' ') && ph.split(' ').some((w) => w.startsWith(needle))),
    ),
  );
}

/** `{verb, rest}` when the needle starts with a full verb phrase followed by a space (`pause shop`). */
function verbPrefix(needle: string): { verb: ProjectVerb; rest: string } | null {
  // Still typing a longer phrase (`pin proj` → "pin project"): not a verb + project query yet.
  if (Object.values(VERB_PHRASES).some((phs) => phs.some((ph) => ph.startsWith(needle)))) return null;
  for (const v of Object.keys(VERB_PHRASES) as ProjectVerb[]) {
    for (const ph of VERB_PHRASES[v]) {
      if (needle.startsWith(`${ph} `)) return { verb: v, rest: needle.slice(ph.length + 1).trim() };
    }
  }
  return null;
}

function actionsOf(
  p: Pick<Project, 'id' | 'slug' | 'name' | 'status'>,
  verbs: readonly ProjectVerb[],
  pinned: readonly string[] = [],
): PaletteAction[] {
  const base = `/projects/${encodeURIComponent(p.slug)}`;
  const out: PaletteAction[] = [];
  const want = (v: ProjectVerb) => verbs.includes(v);
  if (p.status === 'active') {
    if (want('run'))
      out.push({
        id: `action:run:${p.id}`,
        label: `Run now · ${p.name}`,
        hint: p.slug,
        href: `${base}/runs`,
        do: { op: 'run', project: p },
      });
    if (want('pause'))
      out.push({
        id: `action:pause:${p.id}`,
        label: `Pause · ${p.name}`,
        hint: p.slug,
        href: base,
        do: { op: 'pause', project: p },
      });
  } else if (p.status === 'paused' && want('resume')) {
    out.push({
      id: `action:resume:${p.id}`,
      label: `Resume · ${p.name}`,
      hint: p.slug,
      href: base,
      do: { op: 'resume', project: p },
    });
  }
  if ((p.status === 'active' || p.status === 'paused') && want('task')) {
    out.push({
      id: `action:task:${p.id}`,
      label: `Create task in ${p.name}…`,
      hint: p.slug,
      href: `${base}/board?new=1`,
    });
  }
  const isPinned = pinned.includes(p.id);
  if (isPinned && want('unpin')) {
    out.push({
      id: `action:unpin:${p.id}`,
      label: `Unpin project · ${p.name}`,
      hint: p.slug,
      href: base,
      do: { op: 'unpin', project: p },
    });
  } else if (!isPinned && want('pin') && (p.status === 'active' || p.status === 'paused' || p.status === 'done')) {
    out.push({
      id: `action:pin:${p.id}`,
      label: `Pin project · ${p.name}`,
      hint: p.slug,
      href: base,
      do: { op: 'pin', project: p },
    });
  }
  return out;
}

const ALL_VERBS: readonly ProjectVerb[] = ['run', 'pause', 'resume', 'task', 'pin', 'unpin'];

/**
 * Actions for the query: the open project's (no query); all actions of the first projects the query matches; actions
 * whose verb the query names (`pause`, `run now`, `create task` → for the open project, else the first projects that
 * have them; `pause shop` → for the projects matching `shop`); then global actions whose label matches. Run now and
 * Pause need an active project, Resume a paused one.
 */
export function paletteActions(
  projects: readonly Pick<Project, 'id' | 'slug' | 'name' | 'status'>[],
  q: string,
  currentSlug: string | null,
  pinned: readonly string[] = [],
): PaletteAction[] {
  const projectActions = (p: Pick<Project, 'id' | 'slug' | 'name' | 'status'>, verbs: readonly ProjectVerb[]) =>
    actionsOf(p, verbs, pinned);
  const needle = q.trim().toLowerCase().replace(/\s+/g, ' ');
  const matchProjects = (query: string) =>
    rankJumps(jumpTargets(projects), query, 50)
      .filter((t) => t.kind === 'project')
      .slice(0, ACTION_PROJECTS)
      .map((t) => projects.find((p) => `project:${p.id}` === t.id)!);
  const current = projects.filter((p) => p.slug === currentSlug);
  if (!needle) return current.flatMap((p) => projectActions(p, ALL_VERBS));

  const out: PaletteAction[] = [];
  const seen = new Set<string>();
  const add = (list: PaletteAction[]) => {
    for (const a of list) {
      if (seen.has(a.id)) continue;
      seen.add(a.id);
      out.push(a);
    }
  };
  const prefixed = verbPrefix(needle);
  if (prefixed && prefixed.rest) {
    for (const p of matchProjects(prefixed.rest)) add(projectActions(p, [prefixed.verb]));
  } else {
    const verbs = prefixed ? [prefixed.verb] : verbsMatching(needle);
    if (verbs.length) {
      const own = current.flatMap((p) => projectActions(p, verbs));
      if (own.length) add(own);
      else {
        // No open project (or it has none of them): the first projects that offer these actions.
        add(
          projects
            .map((p) => projectActions(p, verbs))
            .filter((l) => l.length)
            .slice(0, ACTION_PROJECTS)
            .flat(),
        );
      }
    }
    for (const p of matchProjects(needle)) add(projectActions(p, ALL_VERBS));
  }
  add(GLOBAL_ACTIONS.filter((a) => a.label.toLowerCase().includes(needle)));
  return out;
}

export type PaletteOption =
  | { kind: 'jump'; id: string; href: string; target: JumpTarget }
  | { kind: 'action'; id: string; href: string; action: PaletteAction }
  | { kind: 'hit'; id: string; href: string; hit: SearchHit }
  | { kind: 'all'; id: string; href: string; q: string };

/** The flat option list in display order: jumps, search hits, then "All results" when there is a query. */
export function paletteOptions(
  jumps: readonly JumpTarget[],
  hits: readonly SearchHit[],
  q: string,
  slugOf: (id: string) => string | undefined,
  actions: readonly PaletteAction[] = [],
): PaletteOption[] {
  const query = q.trim();
  return [
    ...jumps.map((t) => ({ kind: 'jump' as const, id: t.id, href: t.href, target: t })),
    ...actions.map((a) => ({ kind: 'action' as const, id: a.id, href: a.href, action: a })),
    ...hits
      .slice(0, PALETTE_HITS)
      .map((h) => ({ kind: 'hit' as const, id: `hit:${h.type}:${h.id}`, href: hitHref(h, slugOf), hit: h })),
    ...(query ? [{ kind: 'all' as const, id: 'all', href: searchHref(query), q: query }] : []),
  ];
}

/** First option of the next (or previous) group after `active`, wrapping (Tab / Shift+Tab). */
export function nextGroupStart(options: readonly Pick<PaletteOption, 'kind'>[], active: number, dir: 1 | -1): number {
  const group = (k: PaletteOption['kind']) => (k === 'jump' ? 0 : k === 'action' ? 1 : 2);
  const starts = options.flatMap((o, i) => (i === 0 || group(options[i - 1]!.kind) !== group(o.kind) ? [i] : []));
  if (starts.length === 0) return -1;
  const at = starts.reduce((acc, s, i) => (s <= Math.max(0, active) ? i : acc), 0);
  return starts[(at + dir + starts.length) % starts.length]!;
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
  const modalRoot = useRef<HTMLDivElement>(null);
  // Focus in, Tab kept inside, the page behind inert, focus back on close (VM-2052).
  useModal(modalRoot, { onBack: onClose });

  const projects = useProjects();
  const slugOf = (id: string) => projects.data?.find((p) => p.id === id)?.slug;
  const search = useQuery({
    queryKey: paletteSearchKey(debounced),
    queryFn: async () => (await fetchSearch(debounced, [], null, PALETTE_HITS)).items,
    enabled: debounced.length > 0,
    staleTime: 15_000,
  });
  const hits = search.data ?? [];

  const { pathname } = useLocation();
  const currentSlug = /^\/projects\/([^/]+)/.exec(pathname)?.[1];
  const jumps = [
    ...rankJumps(jumpTargets(projects.data ?? []), text),
    ...settingJumps(text, currentSlug ? decodeURIComponent(currentSlug) : null),
  ];
  const pins = usePins();
  const actions = paletteActions(
    projects.data ?? [],
    text,
    currentSlug ? decodeURIComponent(currentSlug) : null,
    pins.pinned,
  );
  const options = paletteOptions(jumps, debounced && text.trim() ? hits : [], text, slugOf, actions);
  const current = active >= 0 && active < options.length ? active : options.length ? 0 : -1;

  useEffect(() => {
    if (current >= 0) document.getElementById(optId(current))?.scrollIntoView?.({ block: 'nearest' });
    // `optId` only depends on the stable `useId` value.
  }, [current]);

  const qc = useQueryClient();
  const setPinned = useSetPinned();
  const act = useMutation({
    mutationFn: async (a: NonNullable<PaletteAction['do']>) => {
      const params = { id: a.project.id };
      if (a.op === 'pin' || a.op === 'unpin') {
        const now = qc.getQueryData<OwnerPreferences>(PREFERENCES_KEY)?.pinned_projects ?? pins.pinned;
        await setPinned.mutateAsync(
          a.op === 'pin'
            ? [...now.filter((id) => id !== a.project.id), a.project.id]
            : now.filter((id) => id !== a.project.id),
        );
        return null;
      }
      if (a.op === 'run') return (await api.ops.startRun({ params, body: {} })) as Run;
      if (a.op === 'pause') await api.ops.pauseProject({ params });
      else await api.ops.resumeProject({ params });
      return null;
    },
    onSuccess: (run, a) => {
      void qc.invalidateQueries({ queryKey: ['projects'] });
      void qc.invalidateQueries({ queryKey: ['runs'] });
      onClose();
      const base = `/projects/${encodeURIComponent(a.project.slug)}`;
      if (run) navigate(`${base}/runs/${run.id}`);
    },
  });

  const go = (o: PaletteOption | undefined) => {
    if (!o) return;
    if (o.kind === 'action' && o.action.do) {
      if (!act.isPending) act.mutate(o.action.do);
      return;
    }
    onClose();
    navigate(o.href);
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      setActive(moveActive(current, e.key === 'ArrowDown' ? 1 : -1, options.length));
    } else if (e.key === 'Tab' && options.length) {
      // Tab: first option of the next group (Jump to → Actions → Search results), wrapping.
      e.preventDefault();
      setActive(nextGroupStart(options, current, e.shiftKey ? -1 : 1));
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
  const actionCount = actions.length;
  const hitOptions = options.filter((o) => o.kind !== 'jump' && o.kind !== 'action');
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
        {o.kind === 'action' ? <ActionRow action={o.action} /> : null}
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
      ref={modalRoot}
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
          {actionCount ? (
            <li role="presentation" className={jumpCount ? 'mt-2' : ''}>
              <GroupLabel>Actions</GroupLabel>
              <ul role="group" aria-label="Actions">
                {options.slice(jumpCount, jumpCount + actionCount).map((o, i) => renderOption(o, jumpCount + i))}
              </ul>
            </li>
          ) : null}
          {text.trim() ? (
            <li role="presentation" className={jumpCount || actionCount ? 'mt-2' : ''}>
              <GroupLabel>
                Search results
                {searching ? <span className="ml-2 font-normal tracking-normal normal-case">searching…</span> : null}
              </GroupLabel>
              <ul role="group" aria-label="Search results">
                {hitOptions.map((o, i) => renderOption(o, jumpCount + actionCount + i))}
              </ul>
              {search.isError ? (
                <ErrorLine className="px-3 py-1.5 text-[12px]">{`Search failed: ${errorMessage(search.error)}`}</ErrorLine>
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
            <Kbd>Tab</Kbd> next group
          </span>
          <span>
            <Kbd>Esc</Kbd> close
          </span>
          {act.error ? (
            <span role="alert" className="text-red">
              {errorMessage(act.error)}
            </span>
          ) : null}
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

const ACTION_ICON: Record<string, LucideIcon> = { run: Play, pause: Pause, resume: Play, pin: Pin, unpin: PinOff };

function ActionRow({ action }: { action: PaletteAction }) {
  const Icon: LucideIcon = action.do
    ? (ACTION_ICON[action.do.op] ?? Play)
    : action.id === 'action:history'
      ? History
      : Plus;
  return (
    <>
      <Icon size={14} aria-hidden className="shrink-0 text-tx2" />
      <span className="min-w-0 flex-1 truncate text-tx">{action.label}</span>
      <span className="shrink-0 truncate font-mono text-[11px] text-tx3 max-md:hidden">{action.hint}</span>
    </>
  );
}

function JumpRow({ target }: { target: JumpTarget }) {
  const Icon: LucideIcon =
    target.kind === 'nav'
      ? (NAV_TARGETS.find((n) => n.to === target.href)?.icon ?? Search)
      : target.kind === 'setting'
        ? SlidersHorizontal
        : FolderKanban;
  return (
    <>
      <Icon size={14} aria-hidden className="shrink-0 text-tx3" />
      <span className="min-w-0 flex-1 truncate text-tx">{target.label}</span>
      <span className="shrink-0 truncate font-mono text-[11px] text-tx3 max-md:hidden">
        {target.kind === 'nav' ? 'page' : target.hint}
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
