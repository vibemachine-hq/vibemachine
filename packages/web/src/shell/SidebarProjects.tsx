/**
 * Sidebar projects (DESIGN §3 Shell; tasks 378, 391, 397, 539). Pinned projects first, in the owner's order (synced
 * through `GET|PATCH /preferences`): reorder by dragging (pointer, long-press on touch; the board's drag hook, task
 * 535) or Alt+↑/↓. Below them the other active and paused projects — recently opened in this browser first, then the
 * ones with a live run, then by priority — capped to what fits, with "All projects (N)". Every row: status dot, name,
 * open-inbox badge, the live run's mode, and a pin/unpin button (on hover/focus; always shown on touch screens). Right-click,
 * a long press on touch (unpinned rows; pinned rows drag) or Shift+F10 / the context-menu key opens Pin/Unpin, Move
 * up/down, Board and Settings. The collapsed rail shows the pinned projects as initials with tooltips and reorders them
 * by dragging too (task VM-40). Closing the menu gives the focus back to its project (VM-2734). The recent order
 * is read once per page load (task VM-47): opening projects from the sidebar never moves its rows.
 * "All projects (N)" expands in place (VM-2155): the 10 most recently active projects (last run activity, newest
 * first), then "More (N)" to the Projects page when there are more. The expanded list replaces the Recent group; with
 * the pinned group it is the only part of the sidebar that scrolls when it does not fit (under a sticky toggle), the
 * entries above, More and the footer stay where they are.
 */
import { useQuery } from '@tanstack/react-query';
import type { Project, Run } from '@vibem/shared';
import { ChevronDown, ChevronRight, Pin, PinOff } from 'lucide-react';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import { Link, useNavigate } from 'react-router';
import { api } from '../lib/api.js';
import { openInboxByProject } from '../lib/inbox.js';
import { usePointerDrag } from '../ui/dnd.js';
import { useLongPress } from '../ui/longPress.js';
import { recentProjects, usePins, usePreferences } from '../ui/pins.js';
import { LATEST_RUNS_KEY, latestRunPerProject, useProjects } from '../ui/projects.js';
import { SHORT_QUERY, useMediaQuery } from '../ui/media.js';
import { useKitMode } from '../ui/simple.js';
import { badgeText } from './nav.js';
import { projectSlugOf } from './projectSlug.js';
import { useBackCloses } from '../ui/backClose.js';

/** Sidebar projects (DESIGN §3 Shell, task 378): at most this many unpinned ones, by recency and priority. */
export const SIDEBAR_PROJECTS = 6;
/** Height of one sidebar row (34 px + 2 px gap) and of a group heading (with its gap). */
const ROW_PX = 36;
const HEADING_PX = 40;
/** The same on a low window (`short:` classes, VM-2740): 28 px + 2 px, and the closer heading. */
const SHORT_PX = { row: 30, heading: 31 };

export function navClass(active: boolean, rail: boolean): string {
  return [
    'relative flex items-center gap-2.5 rounded-md text-start',
    rail ? 'h-10 w-10 justify-center' : 'h-[34px] w-full px-2.5 max-md:h-11 short:h-7',
    active ? 'bg-s3 font-semibold text-tx' : 'text-tx2 hover:bg-s2 hover:text-tx',
  ].join(' ');
}

export function Badge({ n, small = false }: { n: number | null | undefined; small?: boolean }) {
  const text = badgeText(n);
  if (!text) return null;
  if (n === null) {
    // The count did not load (VM-2086): a muted '?', so "nothing open" is not claimed.
    return (
      <span
        className={`rounded-full border border-bd font-mono font-bold text-tx3 ${small ? 'px-1 text-[10px] leading-[12px]' : 'px-1.5 text-[11px] leading-[16px]'}`}
        aria-label="count unknown (could not load)"
        title="Could not load the count"
      >
        ?
      </span>
    );
  }
  return (
    <span
      className={`rounded-full bg-ac font-mono font-bold text-ac-tx ${small ? 'px-1 text-[10px] leading-[14px]' : 'px-1.5 text-[11px] leading-[18px]'}`}
      aria-label={`${text} open`}
    >
      {text}
    </span>
  );
}

/**
 * How many unpinned projects fit the sidebar list (tasks 397, 539): `space` is the list's height (0 = not measured yet →
 * the default), `fixed` the rows above them (nav entries and pinned projects), `headings` the group headings; when not
 * every project fits, one row is kept for the "All projects (N)" link so it stays visible without scrolling. Never
 * fewer than one, never more than the default.
 */
export function sidebarLimit(
  space: number,
  fixed: number,
  total: number,
  max = SIDEBAR_PROJECTS,
  headings = 1,
  px: { row: number; heading: number } = { row: ROW_PX, heading: HEADING_PX },
): number {
  if (space <= 0) return max;
  const rows = Math.floor((space - fixed * px.row - headings * px.heading) / px.row);
  if (total <= Math.min(rows, max)) return max;
  return Math.max(1, Math.min(max, rows - 1));
}

export interface SidebarProject {
  id: string;
  slug: string;
  name: string;
  /** Status dot: the project is paused (yellow, even while a run finishes), a run is active (green), else idle (gray). */
  dot: 'green' | 'yellow' | 'gray';
  /** Mode of the active run, else `paused`, `done` or `idle`. */
  meta: string;
}

/** Short forms of the modes too long for the row's mode column (VM-2048: 44 px, about 6 mono characters). */
const SHORT_META: Readonly<Record<string, string>> = { controller: 'ctrl', research: 'rsrch', terminal: 'term' };

/** Row states that are not a run mode. */
const STATE_META = new Set(['paused', 'done', 'idle']);

/**
 * The row's mode column text: the mode in full when it fits (dev, test, paused…), else its short form. Simple mode
 * (VM-2198) shows no run mode: a project with a live run reads "working"; paused, done and idle stay.
 */
export function sidebarMetaLabel(meta: string, simple = false): string {
  if (simple) return STATE_META.has(meta) ? meta : 'working';
  return SHORT_META[meta] ?? meta;
}

type ProjectLike = Pick<Project, 'id' | 'slug' | 'name' | 'status' | 'priority'>;

type RunLike = Pick<Run, 'project_id' | 'status' | 'mode'>;

const liveRunOf = (runs: readonly RunLike[], id: string) =>
  runs.find((r) => r.project_id === id && (r.status === 'running' || r.status === 'starting'));

/** One sidebar row of a project: its status dot and mode column from its live run (`runs`), if any. */
export function sidebarView(
  p: Pick<Project, 'id' | 'slug' | 'name' | 'status'>,
  runs: readonly RunLike[],
): SidebarProject {
  const run = liveRunOf(runs, p.id);
  return {
    id: p.id,
    slug: p.slug,
    name: p.name,
    dot: p.status === 'paused' ? 'yellow' : run ? 'green' : 'gray',
    meta: run ? run.mode : p.status === 'paused' ? 'paused' : p.status === 'done' ? 'done' : 'idle',
  };
}

/**
 * Projects for the sidebar (tasks 378, 391, 539). `pinned`: the pinned ids in order (archived and trashed ones left
 * out). `items`: the other active and paused projects — recently opened first (`recent`, newest first; the open
 * project's own visit does not move it, so the list never jumps while its page loads), then those with a live run,
 * then by priority (lower first) and name; at most `limit`, but the open project (`current` slug) always stays in the
 * list. `total` counts every active and paused project, so the sidebar can link to the rest.
 */
export function sidebarProjects(
  projects: ProjectLike[],
  runs: RunLike[],
  limit = SIDEBAR_PROJECTS,
  current: string | null = null,
  opts: { pinned?: readonly string[]; recent?: readonly string[] } = {},
): { pinned: SidebarProject[]; items: SidebarProject[]; total: number } {
  const liveRun = (id: string) => liveRunOf(runs, id);
  const view = (p: ProjectLike) => sidebarView(p, runs);
  const byId = new Map(projects.map((p) => [p.id, p]));
  const pinnedIds = (opts.pinned ?? []).filter((id) => {
    const s = byId.get(id)?.status;
    return s === 'active' || s === 'paused' || s === 'done';
  });
  const pinnedSet = new Set(pinnedIds);
  const cur = current ? projects.find((p) => p.slug === current) : undefined;
  const recentRank = new Map((opts.recent ?? []).filter((id) => id !== cur?.id).map((id, i) => [id, i]));
  const rank = (id: string) => recentRank.get(id) ?? Number.MAX_SAFE_INTEGER;
  const open = projects.filter((p) => p.status === 'active' || p.status === 'paused');
  const rest = open
    .filter((p) => !pinnedSet.has(p.id))
    .sort(
      (a, b) =>
        rank(a.id) - rank(b.id) ||
        Number(!liveRun(a.id)) - Number(!liveRun(b.id)) ||
        a.priority - b.priority ||
        a.name.localeCompare(b.name),
    );
  let shown = rest.slice(0, limit);
  if (cur && rest.includes(cur) && !shown.includes(cur)) shown = [...shown.slice(0, Math.max(0, limit - 1)), cur];
  return { pinned: pinnedIds.map((id) => view(byId.get(id)!)), items: shown.map(view), total: open.length };
}

/** Expanded "All projects" (VM-2155): at most this many, the rest behind "More (N)" (the Projects page). */
export const ALL_PROJECTS_LIMIT = 10;

type RunTimes = Pick<Run, 'project_id' | 'created_at' | 'started_at' | 'ended_at'>;

/**
 * The expanded "All projects" list (VM-2155): active and paused projects by last activity, newest first — the newest
 * time of any of its runs given (`runs`: the latest run per project and the live ones), else when the project was
 * created; ties by name. At most `limit`; `more` counts the rest.
 */
export function allSidebarProjects<P extends Pick<Project, 'id' | 'name' | 'status' | 'created_at'>>(
  projects: readonly P[],
  runs: readonly RunTimes[],
  limit = ALL_PROJECTS_LIMIT,
): { items: P[]; more: number } {
  const last = new Map<string, string>();
  for (const r of runs) {
    for (const t of [r.created_at, r.started_at, r.ended_at]) {
      if (t && t > (last.get(r.project_id) ?? '')) last.set(r.project_id, t);
    }
  }
  const at = (p: P) => Math.max(Date.parse(p.created_at) || 0, Date.parse(last.get(p.id) ?? '') || 0);
  const open = projects
    .filter((p) => p.status === 'active' || p.status === 'paused')
    .sort((a, b) => at(b) - at(a) || a.name.localeCompare(b.name));
  return { items: open.slice(0, limit), more: Math.max(0, open.length - limit) };
}

/** One or two letters for the rail: the first letters of the first two words, else the first two letters. */
export function initials(name: string): string {
  const words = name
    .trim()
    .split(/[\s\-_.·/]+/)
    .filter(Boolean);
  const letters = words.length >= 2 ? [[...words[0]!][0]!, [...words[1]!][0]!] : [...(words[0] ?? '?')].slice(0, 2);
  return letters.join('').toUpperCase();
}

/** Open inbox items per project id (the sidebar badges). */
export function useOpenInboxByProject() {
  return useQuery({
    queryKey: ['inbox', 'open-by-project'],
    queryFn: openInboxByProject,
    staleTime: 30_000,
  });
}

interface MenuState {
  project: SidebarProject;
  x: number;
  y: number;
  /** The project's link the menu was opened from: it gets the focus back. */
  from: HTMLElement;
}

/** A project just pinned or unpinned from its menu or with the keyboard: its row moves to the other group once `pinned` shows. */
interface MovedRow {
  id: string;
  pinned: boolean;
  /** The sidebar the row is in, and the place of its link among the project links there. */
  nav: Element | null;
  index: number;
  /** Pressed on the row's pin button: the button of the new row takes the focus, not the link. */
  toggle?: boolean;
}

const projectLinks = (nav: Element | null) => [...(nav?.querySelectorAll<HTMLElement>('[data-project-link]') ?? [])];

/** Where the focus goes after a row moved: the project's link, else (no longer listed) the one now in its place. */
export function linkAfterMove<T extends { id: string | undefined }>(
  links: readonly T[],
  moved: { id: string; index: number },
): T | undefined {
  return links.find((l) => l.id === moved.id) ?? links[Math.min(Math.max(moved.index, 0), links.length - 1)];
}

const projectHref = (slug: string) => `/projects/${encodeURIComponent(slug)}`;

export function SidebarProjects({
  pathname,
  space,
  rail,
  fixed,
}: {
  pathname: string;
  space: number;
  rail: boolean;
  /** Nav rows above the projects. */
  fixed: number;
}) {
  const projects = useProjects();
  const runs = useQuery({
    queryKey: ['runs', 'sidebar'],
    queryFn: async () => (await api.ops.listRuns({ query: { status: 'running', limit: 50 } })).items as Run[],
    refetchInterval: 30_000,
  });
  const prefs = usePreferences();
  // Simple mode (VM-2198): the mode column says working / idle / paused, never a run mode.
  const simple = useKitMode() === 'simple';
  const inbox = useOpenInboxByProject();
  const pins = usePins();
  const short = useMediaQuery(SHORT_QUERY);
  // Read once per page load (task VM-47): clicking projects in the sidebar must not reorder it under the pointer.
  const [recent] = useState(() => recentProjects());
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [allOpen, setAllOpen] = useState(false);
  // The Projects page's query (same key, shared cache): each project's latest run, fetched once the list is opened.
  const latest = useQuery({
    queryKey: LATEST_RUNS_KEY,
    queryFn: () =>
      latestRunPerProject(
        (projects.data ?? []).map((p) => p.id),
        async (query) => (await api.ops.listRuns({ query: query as never })).items as Run[],
      ),
    enabled: allOpen && !rail && projects.data !== undefined,
  });
  const closeMenu = useCallback(() => setMenu(null), []);
  const longPress = useLongPress<SidebarProject>((project, x, y, from) => setMenu({ project, x, y, from }));
  const refocus = useRef<string | null>(null);
  const movedRow = useRef<MovedRow | null>(null);
  const zone = useRef<HTMLUListElement>(null);
  const dnd = usePointerDrag<SidebarProject>((p, hit) => {
    if (hit.zone === 'pinned') {
      refocus.current = p.id;
      pins.move(p.id, hit.index);
    }
  });
  // Keyboard moves re-order the DOM: give the moved link its focus back.
  useEffect(() => {
    const id = refocus.current;
    if (!id) return;
    refocus.current = null;
    zone.current?.querySelector<HTMLElement>(`[data-drag-item="${id}"]`)?.focus();
  });
  // Pin/Unpin mounts the row anew in the other group, a moment after the press: its link (or pin button) takes the focus that the
  // old one lost. A focus that is somewhere else by then stays there.
  useEffect(() => {
    const moved = movedRow.current;
    if (!moved || pins.isPinned(moved.id) !== moved.pinned) return;
    movedRow.current = null;
    if (document.activeElement && document.activeElement !== document.body) return;
    const links = projectLinks(moved.nav).map((el) => ({ id: el.dataset.projectLink, el }));
    const el =
      linkAfterMove(links, moved)?.el ?? [...(moved.nav?.querySelectorAll<HTMLElement>('a[href]') ?? [])].at(-1);
    const button =
      moved.toggle && el?.dataset.projectLink === moved.id
        ? el.parentElement?.querySelector<HTMLElement>('[data-pin-toggle]')
        : null;
    (button ?? el)?.focus();
  });
  /** Pins or unpins from the row of `link`, which gets the focus back where it lands. */
  const toggleFrom = (id: string, link: HTMLElement | null, toggle = false) => {
    const nav = link?.closest('nav') ?? null;
    const index = link ? projectLinks(nav).indexOf(link) : -1;
    movedRow.current = { id, pinned: !pins.isPinned(id), nav, index, toggle };
    pins.toggle(id);
  };

  // Every answer first: rows arriving one by one would move things (task 369's zero shift). A master without
  // preferences or an inbox error just shows no pins / badges, also while they are read again (VM-2730: a pin pressed
  // after a failed read reads them first; the list must not vanish under the pointer).
  const prefsReady = prefs.isFetched;
  const inboxReady = inbox.data !== undefined || inbox.isError;
  if (!projects.data || !runs.data || !prefsReady || !inboxReady) return null;
  const counts = inbox.data ?? {};
  const open = projectSlugOf(pathname);
  const opts = { pinned: pins.pinned, recent };
  const first = sidebarProjects(projects.data, runs.data, SIDEBAR_PROJECTS, open, opts);
  const pinned = first.pinned;
  const pinnedIds = new Set(pinned.map((p) => p.id));
  const unpinnedTotal = projects.data.filter(
    (p) => (p.status === 'active' || p.status === 'paused') && !pinnedIds.has(p.id),
  ).length;
  const limit = sidebarLimit(
    space,
    fixed + pinned.length,
    unpinnedTotal,
    SIDEBAR_PROJECTS,
    pinned.length ? 2 : 1,
    short ? SHORT_PX : undefined,
  );
  const { items: list, total } = sidebarProjects(projects.data, runs.data, limit, open, opts);
  const isActive = (slug: string) => {
    const to = projectHref(slug);
    return pathname === to || pathname.startsWith(`${to}/`);
  };

  const onContext = (project: SidebarProject) => (e: ReactMouseEvent<HTMLElement>) => {
    e.preventDefault();
    setMenu({ project, x: e.clientX, y: e.clientY, from: e.currentTarget });
  };
  const keyMenu = (project: SidebarProject, e: KeyboardEvent<HTMLElement>): boolean => {
    if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
      e.preventDefault();
      const r = e.currentTarget.getBoundingClientRect();
      setMenu({ project, x: r.left + 16, y: r.bottom, from: e.currentTarget });
      return true;
    }
    return false;
  };
  const menuEl = menu ? (
    <ProjectMenu
      state={menu}
      pinned={pins.isPinned(menu.project.id)}
      index={pinned.findIndex((p) => p.id === menu.project.id)}
      count={pinned.length}
      onClose={closeMenu}
      onToggle={() => toggleFrom(menu.project.id, menu.from)}
      onMove={(to) => {
        refocus.current = menu.project.id;
        pins.move(menu.project.id, to);
      }}
    />
  ) : null;

  // While a pinned project is dragged: where it would land (the board's drag hook; rail and full sidebar alike).
  const dragging = dnd.drag?.item ?? null;
  const from = dragging ? pinned.findIndex((p) => p.id === dragging.id) : -1;
  const slot = dragging ? (dnd.drag?.hit?.zone === 'pinned' ? dnd.drag.hit.index : from) : -1;
  const shownPinned = dragging ? pinned.filter((p) => p.id !== dragging.id) : pinned;
  /** Alt+↑/↓ moves a pinned project (rail and full sidebar). */
  const altMove = (p: SidebarProject, index: number, e: KeyboardEvent<HTMLElement>) => {
    if (!e.altKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
    e.preventDefault();
    const to = index + (e.key === 'ArrowUp' ? -1 : 1);
    if (to < 0 || to >= pinned.length) return;
    refocus.current = p.id;
    pins.move(p.id, to);
  };

  if (rail) {
    if (pinned.length === 0) return null;
    // The collapsed rail drags too (task VM-40) with a mouse or pen; on touch a long press keeps opening the menu (Unpin,
    // Move up/down), as do right-click, Shift+F10 and the context-menu key.
    const railSlot = (
      <li
        key="slot"
        data-testid="pin-slot"
        aria-hidden="true"
        className="size-10 rounded-md border border-dashed border-ac/60 bg-ac/10"
      />
    );
    return (
      <>
        <li className="mx-auto my-2 h-px w-6 bg-bd" aria-hidden="true" />
        <li>
          <ul ref={zone} data-drop-zone="pinned" aria-label="Pinned projects" className="flex flex-col gap-0.5">
            {shownPinned.flatMap((p, i) => {
              const active = isActive(p.slug);
              const n = counts[p.id];
              const index = pinned.indexOf(p);
              const el = (
                <li key={p.id}>
                  <Link
                    to={`${projectHref(p.slug)}/board`}
                    className={`${navClass(active, true)} touch-manipulation text-[12px] font-semibold [-webkit-touch-callout:none]`}
                    aria-current={active ? 'page' : undefined}
                    aria-label={`${p.name} (pinned, ${p.dot === 'green' ? `${p.meta} run active` : p.meta})`}
                    aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
                    title={p.name}
                    draggable={false}
                    data-pinned-rail={p.slug}
                    data-drag-item={p.id}
                    data-project-link={p.id}
                    onContextMenu={onContext(p)}
                    {...longPress.bind(p)}
                    onPointerDown={(e) => {
                      // Touch keeps the long-press menu (Unpin, Move up/down): the rail has no pin button.
                      if (e.pointerType === 'touch') longPress.bind(p).onPointerDown(e);
                      else dnd.bind(p, p.id).onPointerDown(e);
                    }}
                    onClick={(e) => {
                      if (dnd.consumeClick() || longPress.consumeClick()) e.preventDefault();
                    }}
                    onKeyDown={(e) => {
                      if (keyMenu(p, e)) return;
                      altMove(p, index, e);
                    }}
                  >
                    {active && (
                      <span className="absolute top-1.5 bottom-1.5 left-0 w-0.5 rounded bg-ac" aria-hidden="true" />
                    )}
                    <span aria-hidden="true">{initials(p.name)}</span>
                    <span
                      className="absolute right-1 bottom-1 size-1.5 rounded-full"
                      style={{ background: `var(--${p.dot})` }}
                      aria-hidden="true"
                    />
                    {n ? (
                      <span className="absolute -top-0.5 -right-0.5">
                        <Badge n={n} small />
                      </span>
                    ) : null}
                  </Link>
                </li>
              );
              return i === slot ? [railSlot, el] : [el];
            })}
            {slot >= shownPinned.length ? railSlot : null}
          </ul>
        </li>
        {dnd.drag ? (
          <li aria-hidden="true" className="list-none">
            <div
              ref={dnd.previewRef}
              className="pointer-events-none fixed top-0 left-0 z-50 flex size-10 items-center justify-center rounded-md bg-s1 text-[12px] font-semibold shadow-2xl ring-1 ring-ac/60 will-change-transform"
            >
              {initials(dnd.drag.item.name)}
            </div>
          </li>
        ) : null}
        {menuEl}
      </>
    );
  }

  if (pinned.length === 0 && list.length === 0) return null;

  const hasAll = list.length < unpinnedTotal;
  const expanded = allOpen && hasAll;
  const allList = expanded && latest.data ? allSidebarProjects(projects.data, [...latest.data, ...runs.data]) : null;
  const allItems = allList
    ? {
        items: allList.items.map((p) => sidebarView(p, runs.data)),
        more: allList.more,
      }
    : null;

  /** `pinned`: a row of the Pinned group (drag, Alt+↑/↓); `isPinned`: the pin button's state (default `pinned`). */
  const row = (p: SidebarProject, opts: { pinned: boolean; index?: number; isPinned?: boolean }) => {
    const active = isActive(p.slug);
    const isPinned = opts.isPinned ?? opts.pinned;
    return (
      <div className="group/row relative" data-sidebar-project={p.slug}>
        <Link
          to={`${projectHref(p.slug)}/board`}
          className={`${navClass(active, false)} touch-manipulation [-webkit-touch-callout:none] pointer-coarse:pr-11`}
          aria-current={active ? 'page' : undefined}
          title={p.name}
          draggable={false}
          data-project-link={p.id}
          onContextMenu={onContext(p)}
          {...(opts.pinned
            ? {
                'data-drag-item': p.id,
                'aria-keyshortcuts': 'Alt+ArrowUp Alt+ArrowDown',
                onPointerDown: dnd.bind(p, p.id).onPointerDown,
                onClick: (e: ReactMouseEvent) => {
                  if (dnd.consumeClick()) e.preventDefault();
                },
              }
            : {
                ...longPress.bind(p),
                onClick: (e: ReactMouseEvent) => {
                  if (longPress.consumeClick()) e.preventDefault();
                },
              })}
          onKeyDown={(e) => {
            if (keyMenu(p, e)) return;
            if (opts.pinned) altMove(p, opts.index ?? 0, e);
          }}
        >
          <span
            className="mx-[5px] size-2 shrink-0 rounded-full"
            style={{ background: `var(--${p.dot})` }}
            aria-label={p.dot === 'green' ? 'run active' : p.meta}
          />
          <span className="min-w-0 flex-1 truncate">{p.name}</span>
          {counts[p.id] ? <Badge n={counts[p.id]} small /> : null}
          <span
            data-testid="sidebar-project-meta"
            className={`w-11 shrink-0 truncate text-right text-[11px] text-tx3 ${simple ? '' : 'font-mono'}`}
            title={simple || sidebarMetaLabel(p.meta) === p.meta ? undefined : p.meta}
          >
            {sidebarMetaLabel(p.meta, simple)}
          </span>
        </Link>
        <button
          type="button"
          data-pin-toggle={p.slug}
          aria-label={isPinned ? `Unpin ${p.name}` : `Pin ${p.name}`}
          title={isPinned ? 'Unpin' : 'Pin to the top'}
          aria-pressed={isPinned}
          // Transparent, not `display: none`: a button without a box cannot take the focus from Tab (VM-3006).
          className="pointer-events-none absolute top-1/2 right-1 flex size-7 -translate-y-1/2 items-center justify-center rounded-md bg-s2 text-tx3 opacity-0 group-hover/row:pointer-events-auto group-hover/row:opacity-100 group-has-[a:focus-visible]/row:pointer-events-auto group-has-[a:focus-visible]/row:opacity-100 hover:bg-s3 hover:text-tx focus-visible:pointer-events-auto focus-visible:opacity-100 pointer-coarse:pointer-events-auto pointer-coarse:size-9 pointer-coarse:bg-transparent pointer-coarse:opacity-100"
          onClick={(e) => {
            // Pressed with the keyboard (no click count): the focus follows the row.
            if (e.detail === 0) toggleFrom(p.id, e.currentTarget.parentElement!.querySelector('a'), true);
            else pins.toggle(p.id);
          }}
        >
          {isPinned ? <PinOff size={14} aria-hidden="true" /> : <Pin size={14} aria-hidden="true" />}
        </button>
      </div>
    );
  };

  const heading = (text: string) => (
    <li
      className="px-2.5 pt-4 pb-1.5 text-[11px] font-semibold tracking-[.06em] text-tx3 uppercase short:pt-2 short:pb-1"
      aria-hidden="true"
    >
      {text}
    </li>
  );
  const placeholder = (
    <li
      key="slot"
      data-testid="pin-slot"
      aria-hidden="true"
      className="h-[34px] rounded-md border border-dashed short:h-7 border-ac/60 bg-ac/10"
    />
  );
  const pinnedGroup = pinned.length ? (
    <>
      {heading('Pinned')}
      <li>
        <ul ref={zone} data-drop-zone="pinned" aria-label="Pinned projects" className="flex flex-col gap-0.5">
          {shownPinned.flatMap((p, i) => {
            const el = (
              <li key={p.id} data-pinned={p.slug}>
                {row(p, { pinned: true, index: pinned.indexOf(p) })}
              </li>
            );
            return i === slot ? [placeholder, el] : [el];
          })}
          {slot >= shownPinned.length ? placeholder : null}
        </ul>
      </li>
    </>
  ) : null;
  const toggle = (
    <button
      type="button"
      className={navClass(false, false)}
      aria-expanded={expanded}
      aria-controls="sidebar-all-projects-list"
      onClick={() => setAllOpen((v) => !v)}
    >
      <span className="flex w-[18px] shrink-0 justify-center text-tx3" aria-hidden="true">
        {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
      </span>
      <span className="min-w-0 flex-1 truncate text-tx3">{`All projects (${total})`}</span>
    </button>
  );
  return (
    <>
      {expanded ? (
        // Expanded (VM-2155): the projects — pinned and the All projects list — are one item that shrinks to what is left
        // of the sidebar (at least the toggle, one row and More) and scrolls inside: the entries above and the footer
        // stay in place, and More stays below the scrolling part.
        <li className="flex min-h-[106px] shrink flex-col overflow-hidden" data-testid="sidebar-projects">
          <ul
            data-testid="sidebar-projects-scroll"
            aria-label="Projects"
            className="flex min-h-0 shrink flex-col gap-0.5 overflow-x-hidden overflow-y-auto overscroll-contain"
          >
            {pinnedGroup}
            <li className="sticky top-0 z-10 bg-s1 shadow-[0_2px_0_0_var(--s1)]">{toggle}</li>
            <li>
              <ul
                id="sidebar-all-projects-list"
                aria-label="All projects, most recently active first"
                aria-busy={allItems ? undefined : true}
                className="flex flex-col gap-0.5"
              >
                {allItems
                  ? allItems.items.map((p) => (
                      <li key={p.id} data-all-project={p.slug}>
                        {row(p, { pinned: false, isPinned: pins.isPinned(p.id) })}
                      </li>
                    ))
                  : null}
              </ul>
            </li>
          </ul>
          {allItems && allItems.more > 0 ? (
            <Link to="/projects" className={`${navClass(false, false)} shrink-0`} data-testid="sidebar-all-more">
              <span className="mx-[5px] size-2 shrink-0" aria-hidden="true" />
              <span className="min-w-0 flex-1 truncate text-tx3">{`More (${allItems.more})`}</span>
            </Link>
          ) : null}
        </li>
      ) : (
        <>
          {pinnedGroup}
          {list.length ? heading(pinned.length ? 'Recent' : 'Projects') : null}
          {list.map((p) => (
            <li key={p.id}>{row(p, { pinned: false })}</li>
          ))}
          {hasAll ? <li>{toggle}</li> : null}
        </>
      )}
      {dnd.drag ? (
        <li aria-hidden="true" className="list-none">
          <div
            ref={dnd.previewRef}
            className="pointer-events-none fixed top-0 left-0 z-50 rounded-md bg-s1 shadow-2xl ring-1 ring-ac/60 will-change-transform"
            style={{ width: dnd.drag.width }}
          >
            <div className={navClass(true, false)}>
              <span
                className="mx-[5px] size-2 shrink-0 rounded-full"
                style={{ background: `var(--${dnd.drag.item.dot})` }}
              />
              <span className="min-w-0 flex-1 truncate">{dnd.drag.item.name}</span>
              <span className={`w-11 shrink-0 truncate text-right text-[11px] text-tx3 ${simple ? '' : 'font-mono'}`}>
                {sidebarMetaLabel(dnd.drag.item.meta, simple)}
              </span>
            </div>
          </div>
        </li>
      ) : null}
      {menuEl}
    </>
  );
}

/** The sidebar item's context menu: Pin/Unpin, Move up/down (pinned), Board, Settings. */
function ProjectMenu({
  state,
  pinned,
  index,
  count,
  onClose,
  onToggle,
  onMove,
}: {
  state: MenuState;
  pinned: boolean;
  index: number;
  count: number;
  onClose: () => void;
  onToggle: () => void;
  onMove: (to: number) => void;
}) {
  const navigate = useNavigate();
  const box = useRef<HTMLUListElement>(null);
  // Closed from the keyboard, by Back or by a choice: the project has the focus again. A press elsewhere takes it there.
  const { from } = state;
  const dismiss = useCallback(() => {
    from.focus();
    onClose();
  }, [from, onClose]);
  useBackCloses(true, dismiss);
  useEffect(() => box.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus(), []);
  useEffect(() => {
    const close = (e: PointerEvent) => !box.current?.contains(e.target as Node) && onClose();
    const esc = (e: globalThis.KeyboardEvent) => e.key === 'Escape' && dismiss();
    window.addEventListener('pointerdown', close);
    window.addEventListener('keydown', esc);
    window.addEventListener('resize', dismiss);
    return () => {
      window.removeEventListener('pointerdown', close);
      window.removeEventListener('keydown', esc);
      window.removeEventListener('resize', dismiss);
    };
  }, [onClose, dismiss]);
  const href = projectHref(state.project.slug);
  const items: { label: string; run: () => void }[] = [
    { label: pinned ? 'Unpin project' : 'Pin project', run: onToggle },
    ...(pinned && index > 0 ? [{ label: 'Move up', run: () => onMove(index - 1) }] : []),
    ...(pinned && index >= 0 && index < count - 1 ? [{ label: 'Move down', run: () => onMove(index + 1) }] : []),
    { label: 'Open board', run: () => void navigate(`${href}/board`) },
    { label: 'Project settings', run: () => void navigate(`${href}/settings`) },
  ];
  const onKey = (e: KeyboardEvent<HTMLUListElement>) => {
    // Tab leaves the menu, not the project: the focus must not walk on behind the open menu (VM-2734).
    if (e.key === 'Tab') {
      e.preventDefault();
      dismiss();
      return;
    }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const els = [...(box.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])];
    const at = els.indexOf(document.activeElement as HTMLElement);
    els[(at + (e.key === 'ArrowDown' ? 1 : -1) + els.length) % els.length]?.focus();
  };
  const x = Math.min(state.x, (globalThis.innerWidth || 1280) - 200);
  const y = Math.min(state.y, (globalThis.innerHeight || 800) - items.length * 34 - 16);
  return (
    <li className="list-none">
      <ul
        ref={box}
        role="menu"
        aria-label={`${state.project.name} actions`}
        onKeyDown={onKey}
        className="fixed z-50 w-48 rounded-lg border border-bd bg-s1 py-1 shadow-xl"
        style={{ left: x, top: y }}
      >
        {items.map((it) => (
          <li key={it.label} role="none">
            <button
              type="button"
              role="menuitem"
              className="flex h-8 w-full items-center px-3 text-start text-[13px] text-tx hover:bg-s2 focus:bg-s2 focus:outline-none"
              onClick={() => {
                dismiss();
                it.run();
              }}
            >
              {it.label}
            </button>
          </li>
        ))}
      </ul>
    </li>
  );
}
