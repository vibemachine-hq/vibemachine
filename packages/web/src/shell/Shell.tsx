/**
 * App shell (DESIGN §3): 232 px sidebar (logo, nav, projects, one menu row) that collapses to a 56 px icon rail when the user
 * toggles it (one remembered state for every page — no per-page switching, which made the layout jump, task 369;
 * default: rail below 1100 px); below 768 px a bottom tab bar (Dashboard, Inbox · N, Projects,
 * Nodes, More) with 52 px targets. Top bar 58 px: page title, global search, live state. A dropped event socket shows
 * the reconnecting banner (task 179).
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { DangerSwitch } from '@vibem/shared';
import {
  ArrowLeft,
  ChevronDown,
  ChevronsUpDown,
  Download,
  HeartPulse,
  Info,
  LogOut,
  SlidersHorizontal,
  Monitor,
  Moon,
  ShieldAlert,
  MoreHorizontal,
  MoreVertical,
  PanelLeftClose,
  PanelLeftOpen,
  RefreshCw,
  Search,
  Sun,
  AlertTriangle,
} from 'lucide-react';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import { Link, NavLink, useLocation, useNavigate } from 'react-router';
import { ME_KEY, noteSignOut } from '../auth/AuthGate.js';
import { api, errorMessage } from '../lib/api.js';
import { listInboxAll } from '../lib/inbox.js';
import { useNeedsMeCount } from '../pages/needs-me/query.js';
import { useLiveState, type LiveState } from '../lib/events.js';
import { listenForWorkerNavigation, promptInstall, useInstallState } from '../lib/pwa.js';
import { useBuildWatch, type UpdateState } from '../lib/update.js';
import { nextTheme, saveTheme, THEME_LABELS, useTheme } from '../lib/theme.js';
import { clearDrafts } from '../ui/drafts.js';
import { SchedulerBanner, useSchedulerStatus, useSetScheduler } from '../ui/scheduler.js';
import { StatusRegistry, StatusStrip, useStatusRegistry, type PageStatus } from '../ui/StatusStrip.js';
import { DEGRADED_DETAIL, OFFLINE_TEXT, browserOffline, globalStatusItems } from '../ui/status.js';
import { useProjectByRef } from '../ui/projects.js';
import { COLUMN, COLUMN_GUTTER } from '../ui/column.js';
import { CommandPalette } from './CommandPalette.js';
import { Logo } from './Logo.js';
import { useMoreBelow } from './moreBelow.js';
import {
  NAV,
  NAV_LOW,
  PHONE_TABS,
  SIDEBAR_NAV,
  isActive,
  navFor,
  titleOf,
  type NavCounts,
  type NavItem,
} from './nav.js';
import { UiModeProvider } from '../ui/simple.js';
import { useSetUiMode, useUiMode } from '../ui/uiMode.js';
import { PHONE_BAR_ROW, PhoneBarSlot, TitleSlot } from './phoneBar.js';
import { useBackCloses } from '../ui/backClose.js';
import { useKeyboardUp, usePhoneFrame } from '../ui/media.js';
import { useChromeSliding, useScrollChrome } from '../ui/scrollChrome.js';
import { Sheet } from '../ui/Sheet.js';
import { ErrorBoundary } from '../ui/ErrorBoundary.js';
import { PreferenceError } from '../ui/PreferenceError.js';
import { Badge, SidebarProjects, navClass } from './SidebarProjects.js';

export { sidebarLimit, sidebarMetaLabel, sidebarProjects, type SidebarProject } from './SidebarProjects.js';

const RAIL_KEY = 'vm-rail';
/** One icon size in the sidebar and the rail (task 369, DESIGN §3). */
const NAV_ICON = 18;

/** Open inbox items (the orange counter); live events invalidate `['inbox', …]`. */
/** The `:slug` of a project page path (`/projects/<slug>/…`), decoded; null for anything else (VM-707). */
export function projectSlugOf(pathname: string): string | null {
  const m = /^\/projects\/([^/]+)/.exec(pathname);
  if (!m) return null;
  try {
    return decodeURIComponent(m[1]!);
  } catch {
    return m[1]!;
  }
}

/** `undefined` while loading, `null` when the read failed without an earlier answer (VM-2086: not "nothing open"). */
export function useOpenInboxCount(enabled = true): number | null | undefined {
  const q = useQuery({
    queryKey: ['inbox', 'open-count'],
    // Every open item, not the newest page (task VM-690).
    queryFn: async () => (await listInboxAll({ status: 'open', fields: 'id' })).items.length,
    enabled,
    staleTime: 30_000,
  });
  return q.data ?? (q.isError ? null : undefined);
}

/**
 * Open system health items (task VM-145): the red health badge of the shell, counted on its own so it shows whatever
 * the inbox filters are.
 */
export function useOpenHealthCount(enabled = true): number | null | undefined {
  const q = useQuery({
    queryKey: ['inbox', 'open-health-count'],
    queryFn: async () => {
      const res = (await api.ops.listInbox({
        query: { status: 'open', type: 'health', limit: 200, fields: 'id' },
      })) as { items: unknown[] };
      return res.items.length;
    },
    enabled,
    staleTime: 30_000,
  });
  // A failed read without an earlier answer is `null`: the badge says "unknown" instead of vanishing (VM-2086).
  return q.data ?? (q.isError ? null : undefined);
}

/** Said by the health badge when its read failed (VM-2086). */
export const HEALTH_UNKNOWN = 'System health unknown: the inbox did not load';

/** Accessible name of the health badge (it shows `3 health` on desktops, the number alone on phones). */
export function healthBadgeLabel(n: number): string {
  return `${n >= 200 ? '200+' : n} open system health item${n === 1 ? '' : 's'}`;
}

/** Without a stored choice: the rail on narrow desktops, the full sidebar otherwise (task 369). */
export function defaultRail(width = globalThis.innerWidth): boolean {
  return typeof width === 'number' && width > 0 && width < 1100;
}

function readRail(): boolean | null {
  const v = globalThis.localStorage?.getItem(RAIL_KEY);
  return v === '1' ? true : v === '0' ? false : null;
}

/** Setter of a page-specific document title (task 327: project pages show the project, not "Projects"). */
const PageTitleContext = createContext<((title: string | null) => void) | null>(null);

/** Sets the document title (`<title> · VibeMachine`) while the calling page is mounted. */
export function useDocumentTitle(title: string | null): void {
  const set = useContext(PageTitleContext);
  useEffect(() => {
    set?.(title);
    return () => set?.(null);
  }, [set, title]);
}

export function Shell({ children }: { children: ReactNode }) {
  const { pathname, search } = useLocation();
  // Read synchronously in the initializer, so the stored state is there on the first paint (task 369).
  const [railPref, setRailPref] = useState<boolean | null>(readRail);
  const rail = railPref ?? defaultRail();
  const inbox = useOpenInboxCount();
  // The 'Needs me' queue's count (VM-1752): the first phone tab's and the sidebar entry's badge.
  const needs = useNeedsMeCount();
  const counts: NavCounts = { inbox, needs };
  const live = useLiveState();
  const title = titleOf(pathname);
  // A deploy since this page loaded (task VM-343): reload by itself, or the banner while the owner is mid-edit.
  const update = useBuildWatch(useQueryClient(), live);
  // Notification taps route inside the running app (task VM-935): the inbox opens the card in its group.
  const navigate = useNavigate();
  useEffect(() => listenForWorkerNavigation((url) => void navigate(url)), [navigate]);

  const [pageTitle, setPageTitle] = useState<string | null>(null);
  const uiMode = useUiMode();

  // The command palette (task 72) lives here, outside the top bar: the bar switches between its desktop and phone
  // forms when the phone frame starts or ends (a resize, a rotation, a full-page capture), and an open palette
  // inside it closed with its query (VM-1882). Ctrl+K opens it in the phone frame too.
  const [palette, setPalette] = useState(false);
  const [searchText, setSearchText] = useState('');
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPalette(true);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  useEffect(() => {
    const t = pageTitle ?? title;
    document.title = t === 'Dashboard' ? 'VibeMachine' : `${t} · VibeMachine`;
  }, [title, pageTitle]);

  // The phone frame (VM-1625): one 48 px bar; project pages fill it with their own (name, section, Needs you, ⋮).
  const frame = usePhoneFrame();
  const projectBar = frame && projectSlugOf(pathname) !== null;
  const [barSlot, setBarSlot] = useState<HTMLElement | null>(null);
  const [titleSlot, setTitleSlot] = useState<HTMLElement | null>(null);
  const keyboard = useKeyboardUp();
  const [statusRegistry, pageStatus] = useStatusRegistry();
  const [chromeRef, chromeHeight] = useHeight<HTMLDivElement>();
  const chromeHidden = useScrollChrome(frame && !keyboard, pathname, chromeHeight);
  const chromeSliding = useChromeSliding(chromeHidden);

  const toggleRail = () => {
    const next = !rail;
    setRailPref(next);
    localStorage.setItem(RAIL_KEY, next ? '1' : '0');
  };

  // A project's Needs you opens its inbox (VM-1631): the top bar keeps the project, back returns to its board.
  const inboxSlug = frame && pathname === '/inbox' ? new URLSearchParams(search).get('project') : null;
  const inboxOf = useProjectByRef(inboxSlug && inboxSlug !== 'global' ? inboxSlug : '').data;
  const topBar = projectBar ? (
    <header ref={setBarSlot} data-testid="phone-bar" className="h-12 shrink-0 border-b border-bd bg-bg" />
  ) : (
    // Project pages: the project's name instead of "Projects" (task 392).
    <TopBar
      title={pathname.startsWith('/projects/') && pageTitle ? (pageTitle.split(' · ')[0] ?? title) : title}
      // The page's one h1 names the section too for screen readers ('Shop · Board', VM-2056); the page headers below
      // it are h2.
      detail={pathname.startsWith('/projects/') && pageTitle ? pageTitle.split(' · ').slice(1).join(' · ') : ''}
      live={live}
      frame={frame}
      q={searchText}
      setQ={setSearchText}
      titleSlot={setTitleSlot}
      back={
        inboxOf
          ? {
              to: `/projects/${encodeURIComponent(inboxOf.slug)}/board`,
              label: `Back to ${inboxOf.name}`,
              name: inboxOf.name,
            }
          : null
      }
    />
  );

  return (
    // The simple mode kit (VM-2197) reads the mode from here: ExpertOnly, OnDemand, usePlain, ModePill.
    <UiModeProvider mode={uiMode}>
      <div className="flex h-full min-h-0 bg-bg text-tx">
        <SkipLink />
        <Sidebar rail={rail} onToggle={toggleRail} counts={counts} pathname={pathname} />
        <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
          {frame ? (
            // The phone frame: one top bar (VM-1625) and one status strip instead of the banners (VM-1626); both slide
            // away while #main scrolls down and come back on the way up (VM-1627). The danger strip always stays. Only a
            // change of the hidden state slides; a height change of the hidden chrome moves it at once (VM-1838).
            <>
              <div
                ref={chromeRef}
                data-testid="phone-chrome"
                data-hidden={chromeHidden ? '' : undefined}
                inert={chromeHidden || undefined}
                className={`relative z-10 flex shrink-0 flex-col ${chromeSliding ? 'transition-[margin-top] duration-200 ease-out motion-reduce:transition-none' : ''}`}
                style={{ marginTop: chromeHidden ? -chromeHeight : 0 }}
              >
                {topBar}
                <PhoneStatus pathname={pathname} live={live} update={update} pages={pageStatus} />
              </div>
              <DangerBanner />
            </>
          ) : (
            <>
              {topBar}
              {live === 'reconnecting' || live === 'degraded' ? (
                <ReconnectBanner degraded={live === 'degraded'} />
              ) : null}
              {update.state !== 'current' ? <UpdateBanner state={update.state} onReload={update.reload} /> : null}
              <DangerBanner />
              {/* Task 530: where runs would start — the Dashboard and project pages. */}
              {pathname === '/' ? (
                <SchedulerBanner />
              ) : pathname.startsWith('/projects/') && projectSlugOf(pathname) ? (
                <SchedulerBanner projectSlug={projectSlugOf(pathname)!} />
              ) : null}
            </>
          )}
          <main
            id="main"
            // The skip link's target (VM-2054): focusable from script only, so the next Tab is the page's first control.
            tabIndex={-1}
            data-chrome={chromeHidden ? 'hidden' : undefined}
            // Phone: the fixed bottom tabs (52 px + border) cover the end of #main. The bottom padding lets the content end
            // above them; the scroll padding keeps a control scrolled into view by Tab above them too (VM-2060, WCAG 2.4.11).
            className="min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable] outline-none px-6 py-5 land:px-3 land:py-2 max-md:px-3 max-md:pt-3 max-md:pb-[calc(76px+env(safe-area-inset-bottom))] max-md:scroll-pb-[calc(64px+env(safe-area-inset-bottom))]"
          >
            <PhoneBarSlot.Provider value={projectBar ? barSlot : null}>
              <TitleSlot.Provider value={titleSlot}>
                <StatusRegistry.Provider value={frame ? statusRegistry : null}>
                  <PageTitleContext.Provider value={setPageTitle}>
                    {/* A render error stays in the page body; the shell keeps working (VM-2095). */}
                    <ErrorBoundary scope="page" resetKey={pathname}>
                      {children}
                    </ErrorBoundary>
                  </PageTitleContext.Provider>
                </StatusRegistry.Provider>
              </TitleSlot.Provider>
            </PhoneBarSlot.Provider>
          </main>
        </div>
        <BottomTabs counts={counts} pathname={pathname} hidden={keyboard} />
        <CommandPalette open={palette} onClose={() => setPalette(false)} initialQuery={searchText} />
        <PreferenceError />
      </div>
    </UiModeProvider>
  );
}

/**
 * 'Skip to content' (VM-2054, WCAG 2.4.1): the first Tab stop of every page, shown only while focused; it moves the
 * focus to the page body (`#main`) past the sidebar and the top bar. No hash navigation: the router keeps the URL.
 */
export function SkipLink() {
  return (
    <a
      href="#main"
      onClick={(e) => {
        e.preventDefault();
        document.getElementById('main')?.focus({ preventScroll: true });
      }}
      className="sr-only rounded-md bg-ac text-[13px] font-semibold text-ac-tx shadow-xl focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-[100] focus:px-3 focus:py-2"
    >
      Skip to content
    </a>
  );
}

function Sidebar({
  rail,
  onToggle,
  counts,
  pathname,
}: {
  rail: boolean;
  onToggle: () => void;
  counts: NavCounts;
  pathname: string;
}) {
  const [heightRef, listHeight] = useHeight<HTMLUListElement>();
  const below = useMoreBelow<HTMLUListElement>();
  const listRef = useCallback(
    (el: HTMLUListElement | null) => {
      heightRef(el);
      below.ref(el);
    },
    [heightRef, below.ref],
  );
  const simple = useUiMode() === 'simple';
  const nav = navFor(SIDEBAR_NAV, simple);
  return (
    <nav
      aria-label="Main"
      className={`flex shrink-0 flex-col border-r border-bd bg-s1 max-md:hidden ${rail ? 'w-14 items-center' : 'w-[232px]'}`}
    >
      <Link to="/" className={`flex h-[58px] shrink-0 items-center ${rail ? 'justify-center' : 'px-4'}`}>
        <Logo compact={rail} />
      </Link>
      <div className="relative flex min-h-0 flex-1 flex-col self-stretch">
        <ul
          ref={listRef}
          className={`flex min-h-0 flex-1 flex-col gap-0.5 overflow-x-hidden overflow-y-auto [scrollbar-width:none] ${rail ? 'px-2' : 'px-2.5'}`}
        >
          {nav.map((item) => (
            <li key={item.to}>
              <NavEntry item={item} rail={rail} active={isActive(item.to, pathname)} counts={counts} />
            </li>
          ))}
          <SidebarProjects pathname={pathname} space={listHeight} rail={rail} fixed={nav.length} />
        </ul>
        {below.more ? (
          // The list hides its scrollbar: show that pinned projects (or entries) wait below the fold (VM-1944).
          <div className="pointer-events-none absolute inset-x-0 bottom-0 flex h-6 items-end justify-center bg-linear-to-b from-transparent to-s1">
            <button
              type="button"
              data-testid="nav-more-below"
              className="pointer-events-auto mb-0.5 flex h-4 w-9 items-center justify-center rounded-full bg-s2 text-tx2 shadow-sm ring-1 ring-bd hover:bg-s3 hover:text-tx"
              onClick={below.scrollToEnd}
              aria-label="Scroll the navigation down"
              title="More below"
              tabIndex={-1}
            >
              <ChevronDown size={14} strokeWidth={2} aria-hidden="true" />
            </button>
          </div>
        ) : null}
      </div>
      <SidebarFooter rail={rail} onToggle={onToggle} />
    </nav>
  );
}

/** Height of an element, tracked with a ResizeObserver (0 until measured). */
function useHeight<T extends HTMLElement>(): [(el: T | null) => void, number] {
  const [h, setH] = useState(0);
  const ro = useRef<ResizeObserver | null>(null);
  const ref = useCallback((el: T | null) => {
    ro.current?.disconnect();
    ro.current = null;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const update = () => setH(el.clientHeight);
    update();
    ro.current = new ResizeObserver(update);
    ro.current.observe(el);
  }, []);
  return [ref, h];
}

function NavEntry({
  item,
  rail,
  active,
  counts,
}: {
  item: NavItem;
  rail: boolean;
  active: boolean;
  counts: NavCounts;
}) {
  const Icon = item.icon;
  const count = item.badge ? counts[item.badge] : undefined;
  return (
    <NavLink
      to={item.to}
      end={item.to === '/'}
      className={navClass(active, rail)}
      aria-current={active ? 'page' : undefined}
      title={rail ? item.label : undefined}
      aria-label={rail ? item.label : undefined}
    >
      {active && <span className="absolute top-1.5 bottom-1.5 left-0 w-0.5 rounded bg-ac" aria-hidden="true" />}
      <Icon size={NAV_ICON} strokeWidth={1.8} className="shrink-0" aria-hidden="true" />
      {!rail && <span className={`flex-1 truncate ${count || count === null ? 'pr-8' : ''}`}>{item.label}</span>}
      {rail ? (
        count || count === null ? (
          <span className="absolute -top-0.5 -right-0.5">
            <Badge n={count} small />
          </span>
        ) : null
      ) : count || count === null ? (
        // Absolute, so a badge arriving with the data never moves the label (task 369).
        <span className="absolute top-1/2 right-2 -translate-y-1/2">
          <Badge n={count} />
        </span>
      ) : null}
    </NavLink>
  );
}

/** Row look of the sidebar menu's items. */
const MENU_ROW =
  'flex h-9 w-full items-center gap-2.5 px-3 text-start text-[13px] text-tx hover:bg-s2 focus:bg-s2 focus:outline-none pointer-coarse:h-11';

/**
 * The sidebar's one bottom row (VM-2740): a menu button with the running version and the collapse toggle, stacked in
 * the rail. The menu holds what is rarely used, so the room goes to the entries and the projects.
 */
export function SidebarFooter({ rail, onToggle }: { rail: boolean; onToggle: () => void }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const version = useQuery({
    queryKey: ['system', 'version'],
    queryFn: () => api.ops.getVersion({}) as Promise<{ version: string }>,
    staleTime: 60_000,
  }).data?.version;
  useBackCloses(open, () => setOpen(false));
  useEffect(() => {
    if (!open) return;
    box.current?.querySelector<HTMLElement>('[role^="menuitem"]')?.focus();
    const outside = (e: PointerEvent) => !box.current?.contains(e.target as globalThis.Node) && setOpen(false);
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [open]);
  const onKey = (e: ReactKeyboardEvent) => {
    if (!open) return;
    if (e.key === 'Escape') {
      e.stopPropagation();
      setOpen(false);
      button.current?.focus();
    } else if (e.key === 'Tab') setOpen(false);
    else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) {
      e.preventDefault();
      const els = [...(box.current?.querySelectorAll<HTMLElement>('[role^="menuitem"]') ?? [])];
      const at = els.indexOf(document.activeElement as HTMLElement);
      const to =
        e.key === 'Home' ? 0 : e.key === 'End' ? els.length - 1 : e.key === 'ArrowDown' ? at + 1 : Math.max(at, 0) - 1;
      els[(to + els.length) % els.length]?.focus();
    }
  };
  const name = `VibeMachine${version ? ` ${version}` : ''}`;
  const Toggle = rail ? PanelLeftOpen : PanelLeftClose;
  const toggleLabel = rail ? 'Expand sidebar' : 'Collapse sidebar';
  return (
    <div
      ref={box}
      onKeyDown={onKey}
      className={`relative flex shrink-0 gap-0.5 self-stretch border-t border-bd py-2 ${rail ? 'flex-col px-2' : 'items-center px-2.5'}`}
    >
      {open ? (
        <div
          role="menu"
          aria-label="VibeMachine"
          className="absolute bottom-full left-2 z-40 mb-1 w-56 rounded-lg border border-bd bg-s1 py-1 shadow-xl"
        >
          <Link to="/settings?section=about" role="menuitem" className={MENU_ROW} onClick={() => setOpen(false)}>
            <Info size={16} strokeWidth={1.8} className="shrink-0 text-tx2" aria-hidden="true" />
            <span>About</span>
          </Link>
          <InstallButton />
          <UiModeButton />
          <ThemeButton />
          <SignOutButton />
        </div>
      ) : null}
      <button
        ref={button}
        type="button"
        data-testid="sidebar-menu-button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`${name} menu`}
        title={rail ? `${name}: about, expert mode, theme, sign out` : 'About, expert mode, theme, sign out'}
        onClick={() => setOpen((o) => !o)}
        className={`${navClass(false, rail)} ${rail ? '' : 'min-w-0 flex-1'}`}
      >
        {rail ? (
          <MoreHorizontal size={NAV_ICON} strokeWidth={1.8} className="shrink-0" aria-hidden="true" />
        ) : (
          <>
            {/* The version arrives later and moves nothing: it has the rest of the row (task 369). */}
            <span className="flex min-w-0 flex-1 items-baseline gap-2">
              <span>VibeMachine</span>
              <span className="truncate font-mono text-[11px] text-tx3">{version ?? ''}</span>
            </span>
            <ChevronsUpDown size={14} strokeWidth={1.8} className="shrink-0 text-tx3" aria-hidden="true" />
          </>
        )}
      </button>
      <button
        type="button"
        onClick={onToggle}
        className={
          rail
            ? navClass(false, true)
            : 'flex size-[34px] shrink-0 items-center justify-center rounded-md text-tx2 hover:bg-s2 hover:text-tx short:size-7'
        }
        aria-label={toggleLabel}
        title={toggleLabel}
      >
        <Toggle size={NAV_ICON} strokeWidth={1.8} className="shrink-0" aria-hidden="true" />
      </button>
    </div>
  );
}

/** "Install app" (task 85): only while the browser offers installing; the About page explains the other cases. */
export function InstallButton({ row = false }: { row?: boolean }) {
  const state = useInstallState();
  if (state !== 'available') return null;
  return (
    <button
      type="button"
      role={row ? undefined : 'menuitem'}
      className={row ? MORE_ROW : MENU_ROW}
      onClick={() => void promptInstall()}
      aria-label="Install VibeMachine as an app"
      title="Install VibeMachine as an app"
    >
      <Download size={row ? 18 : 16} strokeWidth={1.8} className="shrink-0 text-tx2" />
      <span>Install app</span>
    </button>
  );
}

/** Row look of the phone More page (task 392): same height, padding, icon size and colour as its links. */
export const MORE_ROW = 'flex h-12 w-full items-center gap-3 px-4 text-start text-tx';

/**
 * The theme control (VM-2082): System (follows the OS, live), Light and Dark in turn; the label names the setting in
 * use, the tooltip what a click picks.
 */
export function ThemeButton({ row = false }: { row?: boolean }) {
  const { setting, shown } = useTheme();
  const next = nextTheme(setting);
  const Icon = setting === 'system' ? Monitor : setting === 'light' ? Sun : Moon;
  const now = setting === 'system' ? `${THEME_LABELS.system} (${shown} now)` : THEME_LABELS[setting];
  const hint = `${now}: switch to ${THEME_LABELS[next].toLowerCase()}`;
  return (
    <button
      type="button"
      role={row ? undefined : 'menuitem'}
      className={row ? MORE_ROW : MENU_ROW}
      onClick={() => saveTheme(next)}
      aria-label={hint}
      title={hint}
    >
      <Icon size={row ? 18 : 16} strokeWidth={1.8} className="shrink-0 text-tx2" />
      <span>{THEME_LABELS[setting]}</span>
    </button>
  );
}

/**
 * The owner's simple/expert switch (VM-1779), next to the theme in the sidebar's menu, the phone menu and More: simple
 * mode hides the expert concepts, expert mode shows everything. Stored on the master for every device.
 */
export function UiModeButton({ row = false }: { row?: boolean }) {
  const mode = useUiMode();
  const set = useSetUiMode();
  const expert = mode === 'expert';
  const hint = expert
    ? 'Switch to simple mode: hide lanes, pipelines, nodes, history and advanced settings'
    : 'Switch to expert mode: show lanes, pipelines, nodes, history and advanced settings';
  return (
    <button
      type="button"
      role={row ? 'switch' : 'menuitemcheckbox'}
      aria-checked={expert}
      className={row ? MORE_ROW : MENU_ROW}
      onClick={() => set.mutate(expert ? 'simple' : 'expert')}
      aria-label="Expert mode"
      title={hint}
      data-testid="ui-mode-switch"
    >
      <SlidersHorizontal
        size={row ? 18 : 16}
        strokeWidth={1.8}
        className={`shrink-0 ${expert ? 'text-ac' : 'text-tx2'}`}
      />
      <span className="flex min-w-0 flex-1 items-center gap-2">
        <span>Expert mode</span>
        <span className="ml-auto font-mono text-[11px] text-tx3">{expert ? 'on' : 'off'}</span>
      </span>
    </button>
  );
}

export function SignOutButton({ row = false }: { row?: boolean }) {
  const client = useQueryClient();
  const logout = useMutation({
    mutationFn: () => api.ops.authLogout(),
    onSettled: () => {
      noteSignOut();
      clearDrafts(); // drafts stay on this machine only while signed in (task VM-83)
      void client.invalidateQueries({ queryKey: ME_KEY });
    },
  });
  return (
    <button
      type="button"
      role={row ? undefined : 'menuitem'}
      className={row ? MORE_ROW : MENU_ROW}
      onClick={() => logout.mutate()}
      aria-label="Sign out"
      title="Sign out"
    >
      <LogOut size={row ? 18 : 16} strokeWidth={1.8} className="shrink-0 text-tx2" />
      <span>Sign out</span>
    </button>
  );
}

function TopBar({
  title,
  live,
  frame,
  q,
  setQ,
  titleSlot,
  back = null,
  detail = '',
}: {
  title: string;
  /** Read after the title by screen readers only (a project page's section or task). */
  detail?: string;
  live: LiveState;
  frame: boolean;
  /** The desktop search field's text; Ctrl+K opens the palette with it (the palette lives in the Shell). */
  q: string;
  setQ: (q: string) => void;
  /** Desktop: takes the element beside the title (a project's pencil and pin, VM-2756). */
  titleSlot: (el: HTMLElement | null) => void;
  /** Phones: a project page's sub-view on a global page (its inbox, VM-1631) — back to the project, its name above. */
  back?: { to: string; label: string; name: string } | null;
}) {
  const navigate = useNavigate();
  const submit = (e: FormEvent) => {
    e.preventDefault();
    navigate(q.trim() ? `/search?q=${encodeURIComponent(q.trim())}` : '/search');
  };
  if (frame) {
    // Global pages on phones (design VM-1598): title · search · health (a dot) · ⋮; no live pill (the reconnecting
    // banner says when it is not live).
    return (
      <header className="h-12 shrink-0 border-b border-bd bg-bg">
        <div className={PHONE_BAR_ROW}>
          {back ? (
            <>
              <Link
                to={back.to}
                aria-label={back.label}
                className="flex size-11 shrink-0 items-center justify-center rounded-md text-tx2"
              >
                <ArrowLeft size={18} aria-hidden="true" />
              </Link>
              <h1 className="flex min-w-0 flex-1 flex-col leading-tight">
                <span className="truncate text-[15px] font-[650]">{back.name}</span>
                <span className="truncate text-[12px] text-tx2">{title}</span>
              </h1>
            </>
          ) : (
            <h1 className="min-w-0 flex-1 truncate pl-2 text-[16px] font-[650]">
              {title}
              {detail ? <span className="sr-only">{` · ${detail}`}</span> : null}
            </h1>
          )}
          <Link
            to="/search"
            className="flex size-11 shrink-0 items-center justify-center rounded-md text-tx2"
            aria-label="Search"
          >
            <Search size={18} strokeWidth={1.8} />
          </Link>
          <HealthDot />
          <GlobalMenu />
        </div>
      </header>
    );
  }
  return (
    <header className="shrink-0 border-b border-bd bg-bg">
      {/* Title and controls sit in the page column, so their edges match the page's on wide screens (VM-1264). */}
      <div className={COLUMN_GUTTER}>
        <div className={`${COLUMN} @container/bar`}>
          <div className="flex min-h-[58px] items-center gap-4 max-md:min-h-[52px]">
            <span className="md:hidden">
              <Logo compact />
            </span>
            {/* The title keeps 232 px (a project's name 160 px beside its pencil and pin): the search field gives way,
              then becomes an icon (VM-2756). While the slot holds the rename form it stands in for the name. */}
            <div className="group/title flex min-w-[232px] flex-1 has-[form]:min-w-[340px] items-center gap-1.5">
              <h1
                title={title}
                className="min-w-0 truncate text-[16px] font-[650] group-has-[form]/title:sr-only md:text-[18px]"
              >
                {title}
                {detail ? <span className="sr-only">{` · ${detail}`}</span> : null}
              </h1>
              <span
                ref={titleSlot}
                className="flex shrink-0 items-center gap-0.5 empty:hidden has-[form]:min-w-0 has-[form]:flex-1"
              />
            </div>
            <form
              role="search"
              onSubmit={submit}
              className="relative min-w-0 shrink basis-[280px] max-md:hidden @max-[620px]/bar:hidden"
            >
              <Search size={14} className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-tx3" />
              <input
                id="global-search"
                type="search"
                value={q}
                onChange={(e) => setQ(e.target.value)}
                placeholder="Search…"
                aria-label="Search"
                className="h-8 w-full rounded-md border border-bd bg-s1 pr-14 pl-8 text-tx placeholder:text-tx3"
              />
              <kbd className="pointer-events-none absolute top-1/2 right-2 -translate-y-1/2 rounded border border-bd px-1 font-mono text-[10px] text-tx3">
                Ctrl K
              </kbd>
            </form>
            <Link
              to="/search"
              className="flex h-11 w-11 shrink-0 items-center justify-center rounded-md text-tx2 @min-[620px]/bar:md:hidden"
              aria-label="Search"
            >
              <Search size={18} strokeWidth={1.8} />
            </Link>
            <HealthBadge />
            <LivePill state={live} />
          </div>
        </div>
      </div>
    </header>
  );
}

/** Red badge while system health items are open (task VM-145); opens the inbox filtered to them. */
function HealthBadge() {
  const n = useOpenHealthCount();
  if (n === null) {
    return (
      <Link
        to="/inbox?type=health"
        aria-label={HEALTH_UNKNOWN}
        title={HEALTH_UNKNOWN}
        className="inline-flex h-[24px] shrink-0 items-center gap-1 rounded-full border border-bd px-2 font-mono text-[11px] font-bold text-tx3 max-md:h-11 max-md:px-2.5"
      >
        <HeartPulse size={14} strokeWidth={2} aria-hidden="true" />?
        <span className="font-sans font-semibold max-md:hidden">health</span>
      </Link>
    );
  }
  if (!n) return null;
  const label = healthBadgeLabel(n);
  return (
    <Link
      to="/inbox?type=health"
      aria-label={label}
      title={label}
      className="inline-flex h-[24px] shrink-0 items-center gap-1 rounded-full px-2 font-mono text-[11px] font-bold text-red max-md:h-11 max-md:px-2.5"
      style={{ background: 'color-mix(in srgb, var(--red) 14%, transparent)' }}
    >
      <HeartPulse size={14} strokeWidth={2} aria-hidden="true" />
      {n >= 200 ? '200+' : n}
      <span className="font-sans font-semibold max-md:hidden">health</span>
    </Link>
  );
}

/**
 * The phone frame's status strip (VM-1626): the connection, a newer build and the scheduler switch (on the Dashboard
 * and product pages, as the banner was), then what the page adds (a project's runs, a chat's node, a run's state).
 */
function PhoneStatus({
  pathname,
  live,
  update,
  pages,
}: {
  pathname: string;
  live: LiveState;
  update: { state: UpdateState; reload: () => void };
  pages: PageStatus[];
}) {
  const scheduler = useSchedulerStatus();
  const set = useSetScheduler();
  const slug = projectSlugOf(pathname);
  const project = useProjectByRef(slug ?? '', slug !== null);
  const showScheduler = pathname === '/' || (slug !== null && !!project.data && project.data.kind !== 'workshop');
  const items = [
    ...globalStatusItems({ live, update: update.state, scheduler: scheduler.data, showScheduler }),
    ...pages.flatMap((p) => p.items),
  ];
  const details: Record<string, ReactNode> = {};
  for (const p of pages) {
    for (const it of p.items) if (it.detail && p.details[it.detail]) details[it.key] = p.details[it.detail];
  }
  if (set.error) {
    items.push({
      key: 'scheduler-error',
      tone: 'red',
      short: 'Turn on failed',
      text: errorMessage(set.error),
      order: 2,
    });
  }
  return (
    <StatusStrip
      items={items}
      details={details}
      onTurnOn={() => set.mutate('on')}
      onReload={update.reload}
      pending={set.isPending}
    />
  );
}

/** The phone bar's health button (VM-1625): the heart with a red dot while system health items are open. */
function HealthDot() {
  const n = useOpenHealthCount();
  if (!n && n !== null) return null;
  const label = n === null ? HEALTH_UNKNOWN : healthBadgeLabel(n);
  return (
    <Link
      to="/inbox?type=health"
      aria-label={label}
      title={label}
      className="relative flex size-11 shrink-0 items-center justify-center rounded-md text-tx2"
    >
      <HeartPulse size={18} strokeWidth={1.8} aria-hidden="true" />
      {n === null ? (
        <span className="absolute top-1.5 right-1.5 font-mono text-[10px] font-bold text-tx3" aria-hidden="true">
          ?
        </span>
      ) : (
        <span className="absolute top-2.5 right-2.5 size-[7px] rounded-full bg-red" aria-hidden="true" />
      )}
    </Link>
  );
}

/** The phone bar's ⋮ on global pages (VM-1625): theme, install and sign out in a sheet. */
function GlobalMenu() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        aria-label="Menu"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen(true)}
        className="flex size-11 shrink-0 items-center justify-center rounded-md text-tx2"
      >
        <MoreVertical size={18} strokeWidth={1.8} aria-hidden="true" />
      </button>
      {open ? (
        <Sheet title="VibeMachine" label="Menu" onClose={() => setOpen(false)}>
          <div onClick={() => setOpen(false)}>
            <UiModeButton row />
            <ThemeButton row />
            <InstallButton row />
            <SignOutButton row />
          </div>
        </Sheet>
      ) : null}
    </>
  );
}

function LivePill({ state }: { state: LiveState }) {
  const map = {
    live: { text: 'live', color: 'var(--green)' },
    connecting: { text: 'connecting', color: 'var(--gray)' },
    reconnecting: { text: 'offline', color: 'var(--red)' },
    degraded: { text: 'polling', color: 'var(--yellow)' },
  } as const;
  const s = map[state];
  return (
    <span
      className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-bd px-2 font-mono text-[11px] leading-[22px] text-tx2"
      title={
        state === 'live'
          ? 'Live updates on'
          : state === 'connecting'
            ? 'Connecting…'
            : state === 'degraded'
              ? 'Live updates unavailable: lists refresh every 15 s'
              : 'Reconnecting…'
      }
    >
      <span className="h-1.5 w-1.5 rounded-full" style={{ background: s.color }} aria-hidden="true" />
      {s.text}
    </span>
  );
}

/**
 * Danger switches (decision 51, task 319): a persistent red banner while controllers may approve gated actions or
 * change security settings. `config.changed` events invalidate it; the poll catches the silent auto-revert time.
 */
export function DangerBanner() {
  const client = useQueryClient();
  const q = useQuery({
    queryKey: ['config', 'danger'],
    queryFn: () => api.ops.getDangerSwitches(),
    refetchInterval: 60_000,
    staleTime: 30_000,
  });
  const off = useMutation({
    mutationFn: (a: { switch: DangerSwitch; project_id: string | null }) =>
      api.ops.setDangerSwitch({
        body: { switch: a.switch, on: false, ...(a.project_id ? { project: a.project_id } : {}) },
      }),
    onSuccess: (state) => {
      client.setQueryData(['config', 'danger'], state);
      void client.invalidateQueries({ queryKey: ['config'] });
    },
  });
  const active = q.data?.active ?? [];
  if (active.length === 0) return null;
  return (
    // A solid red bar with white text and a white button (VM-734, DESIGN §4 DangerBanner).
    <div
      role="alert"
      className="flex shrink-0 flex-col gap-1.5 px-6 py-2 text-white max-md:px-3"
      style={{ background: 'var(--red)' }}
    >
      {active.map((a) => (
        <div key={`${a.switch}-${a.project_id ?? 'global'}`} className="flex min-w-0 items-center gap-2">
          <ShieldAlert size={16} className="shrink-0" aria-hidden="true" />
          <span className="min-w-0 flex-1 break-words">
            <strong className="font-semibold">{a.banner}</strong>
            <span className="opacity-90">{a.until ? ` · ${remaining(a.until)} left` : ' · until turned off'}</span>
          </span>
          <button
            type="button"
            disabled={off.isPending}
            onClick={() => off.mutate({ switch: a.switch, project_id: a.project_id })}
            className="h-7 shrink-0 rounded-md bg-white px-2.5 text-[12px] font-semibold disabled:opacity-50 max-md:h-9"
            style={{ color: 'var(--red)' }}
          >
            {a.switch === 'danger_mode' ? 'Stop now' : 'Turn off now'}
          </button>
        </div>
      ))}
      {off.error ? <span className="text-[12px] font-semibold">{errorMessage(off.error)}</span> : null}
    </div>
  );
}

/** "1 h 05 min" / "12 min" / "<1 min" until `iso`. */
export function remaining(iso: string, now = Date.now()): string {
  const m = Math.max(0, Math.round((Date.parse(iso) - now) / 60_000));
  if (m < 1) return '<1 min';
  if (m < 60) return `${m} min`;
  return `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} min`;
}

export function ReconnectBanner({ degraded = false }: { degraded?: boolean }) {
  return (
    <div
      role="status"
      className="flex shrink-0 items-center gap-2 border-b border-bd px-6 py-2 text-tx max-md:px-3"
      style={{ background: `color-mix(in srgb, var(${degraded ? '--yellow' : '--ac'}) 12%, transparent)` }}
    >
      {degraded ? (
        <AlertTriangle size={14} className="shrink-0 text-yellow" aria-hidden="true" />
      ) : (
        <RefreshCw size={14} className="shrink-0 animate-spin text-ac" aria-hidden="true" />
      )}
      {degraded ? (
        // The master answers, only the events socket is refused (VM-2094): name the likely cause.
        <span className="min-w-0">
          <strong className="font-semibold">Live updates are unavailable.</strong>{' '}
          <span className="text-tx2">{DEGRADED_DETAIL}</span>
        </span>
      ) : browserOffline() ? (
        // The browser has no network (VM-2090): actions fail at once instead of waiting, so say it.
        <span className="min-w-0">
          <strong className="font-semibold">Offline.</strong>{' '}
          <span className="text-tx2">{OFFLINE_TEXT.replace('You are offline. ', '')}</span>
        </span>
      ) : (
        <span className="min-w-0">
          <strong className="font-semibold">Reconnecting to the master…</strong>{' '}
          <span className="text-tx2">Live updates pause meanwhile; nothing is lost.</span>
        </span>
      )}
    </div>
  );
}

/** A newer build is deployed (task VM-343): non-blocking, the page reloads by itself once the edit ends (`held`). */
export function UpdateBanner({ state, onReload }: { state: Exclude<UpdateState, 'current'>; onReload: () => void }) {
  return (
    <div
      role="status"
      data-testid="update-banner"
      className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-bd px-6 py-2 text-tx max-md:px-3"
      style={{ background: 'color-mix(in srgb, var(--ac) 12%, transparent)' }}
    >
      <RefreshCw size={14} className="shrink-0 text-ac" aria-hidden="true" />
      <span className="min-w-0 flex-1">
        <strong className="font-semibold">VibeMachine was updated</strong>{' '}
        <span className="text-tx2">
          {state === 'held'
            ? '— the page reloads by itself when you finish this edit.'
            : '— reload to use the new version.'}
        </span>
      </span>
      <button
        type="button"
        onClick={onReload}
        className="inline-flex h-7 shrink-0 items-center rounded-md bg-ac px-2.5 text-[12px] font-medium text-ac-tx hover:bg-ac2 max-md:h-9"
      >
        Reload
      </button>
    </div>
  );
}

function BottomTabs({ counts, pathname, hidden }: { counts: NavCounts; pathname: string; hidden: boolean }) {
  const tabs = PHONE_TABS.map((to) => NAV.find((n) => n.to === to)!);
  const simple = useUiMode() === 'simple';
  // More is active on /more and the screens it lists — not on search or an unknown path (task 349).
  // Activity · Jobs · History is a More row too (VM-380).
  const moreActive =
    pathname === '/more' ||
    (!simple && isActive(NAV_LOW.to, pathname)) ||
    navFor(NAV, simple).some((n) => !(PHONE_TABS as readonly string[]).includes(n.to) && isActive(n.to, pathname));
  const cls = (active: boolean) =>
    `relative flex h-[52px] flex-1 flex-col items-center justify-center gap-0.5 text-[11px] ${active ? 'font-semibold text-tx' : 'text-tx3'}`;
  return (
    <nav
      aria-label="Main"
      // Steps aside while the keyboard is up (VM-1625): the field and its buttons keep the room.
      className={`fixed inset-x-0 bottom-0 z-20 flex border-t border-bd bg-s1 pb-[env(safe-area-inset-bottom)] md:hidden ${hidden ? 'hidden' : ''}`}
    >
      {tabs.map((t) => {
        const Icon = t.icon;
        const active = isActive(t.to, pathname);
        return (
          <NavLink
            key={t.to}
            to={t.to}
            end={t.to === '/'}
            className={cls(active)}
            aria-current={active ? 'page' : undefined}
          >
            {active && <span className="absolute top-0 h-0.5 w-8 rounded bg-ac" aria-hidden="true" />}
            <span className="relative">
              <Icon size={20} strokeWidth={1.8} aria-hidden="true" />
              {t.badge && (
                <span className="absolute -top-1.5 left-3">
                  <Badge n={counts[t.badge]} small />
                </span>
              )}
            </span>
            {/* The page's own name (DESIGN §3: Needs me, Controller, Dashboard, Projects, More; VM-1245, VM-1720, VM-1752). */}
            {t.label}
          </NavLink>
        );
      })}
      {/* A plain Link: NavLink sets aria-current only on /more itself and drops ours (VM-380). */}
      <Link to="/more" className={cls(moreActive)} aria-current={moreActive ? 'page' : undefined}>
        {moreActive && <span className="absolute top-0 h-0.5 w-8 rounded bg-ac" aria-hidden="true" />}
        <MoreHorizontal size={20} strokeWidth={1.8} aria-hidden="true" />
        More
      </Link>
    </nav>
  );
}
