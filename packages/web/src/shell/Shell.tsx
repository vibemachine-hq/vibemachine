/**
 * App shell (DESIGN §3): 232 px sidebar (logo, nav, theme, sign out) that collapses to a 56 px icon rail when the user
 * toggles it (one remembered state for every page — no per-page switching, which made the layout jump, task 369;
 * default: rail below 1100 px); below 768 px a bottom tab bar (Dashboard, Inbox · N, Projects,
 * Nodes, More) with 52 px targets. Top bar 58 px: page title, global search, live state. A dropped event socket shows
 * the reconnecting banner (task 179).
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Download,
  Info,
  LogOut,
  Moon,
  ShieldAlert,
  MoreHorizontal,
  PanelLeftClose,
  PanelLeftOpen,
  RefreshCw,
  Search,
  Sun,
} from 'lucide-react';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from 'react';
import { Link, NavLink, useLocation, useNavigate } from 'react-router';
import type { Project, Run } from '@vibem/shared';
import { ME_KEY } from '../auth/AuthGate.js';
import { api, errorMessage } from '../lib/api.js';
import { useLiveState, type LiveState } from '../lib/events.js';
import { promptInstall, useInstallState } from '../lib/pwa.js';
import { applyTheme, saveTheme, storedTheme } from '../lib/theme.js';
import { useProjects } from '../ui/projects.js';
import { SchedulerBanner } from '../ui/scheduler.js';
import { CommandPalette } from './CommandPalette.js';
import { Logo } from './Logo.js';
import { NAV, PHONE_TABS, badgeText, isActive, titleOf, type NavItem } from './nav.js';

const RAIL_KEY = 'vm-rail';
/** One icon size in the sidebar and the rail (task 369, DESIGN §3). */
const NAV_ICON = 18;

/** Open inbox items (the orange counter); live events invalidate `['inbox', …]`. */
export function useOpenInboxCount(enabled = true): number | undefined {
  const q = useQuery({
    queryKey: ['inbox', 'open-count'],
    queryFn: async () => {
      const res = (await api.ops.listInbox({ query: { status: 'open', limit: 200, fields: 'id' } })) as {
        items: unknown[];
      };
      return res.items.length;
    },
    enabled,
    staleTime: 30_000,
  });
  return q.data;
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
  const { pathname } = useLocation();
  // Read synchronously in the initializer, so the stored state is there on the first paint (task 369).
  const [railPref, setRailPref] = useState<boolean | null>(readRail);
  const rail = railPref ?? defaultRail();
  const inbox = useOpenInboxCount();
  const live = useLiveState();
  const title = titleOf(pathname);

  const [pageTitle, setPageTitle] = useState<string | null>(null);
  useEffect(() => {
    const t = pageTitle ?? title;
    document.title = t === 'Dashboard' ? 'VibeMachine' : `${t} · VibeMachine`;
  }, [title, pageTitle]);

  const toggleRail = () => {
    const next = !rail;
    setRailPref(next);
    localStorage.setItem(RAIL_KEY, next ? '1' : '0');
  };

  return (
    <div className="flex h-full min-h-0 bg-bg text-tx">
      <Sidebar rail={rail} onToggle={toggleRail} inbox={inbox} pathname={pathname} />
      <div className="flex min-w-0 flex-1 flex-col">
        {/* Project pages: the project's name instead of "Projects" (task 392). */}
        <TopBar
          title={pathname.startsWith('/projects/') && pageTitle ? (pageTitle.split(' · ')[0] ?? title) : title}
          live={live}
        />
        {live === 'reconnecting' && <ReconnectBanner />}
        <DangerBanner />
        {/* Task 530: where runs would start — the Dashboard and project pages. */}
        {pathname === '/' || pathname.startsWith('/projects/') ? <SchedulerBanner /> : null}
        <main
          id="main"
          className="min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable] px-6 py-5 max-md:px-3 max-md:pt-3 max-md:pb-[76px]"
        >
          <PageTitleContext.Provider value={setPageTitle}>{children}</PageTitleContext.Provider>
        </main>
      </div>
      <BottomTabs inbox={inbox} pathname={pathname} />
    </div>
  );
}

function Badge({ n, small = false }: { n: number | undefined; small?: boolean }) {
  const text = badgeText(n);
  if (!text) return null;
  return (
    <span
      className={`rounded-full bg-ac font-mono font-bold text-ac-tx ${small ? 'px-1 text-[10px] leading-[14px]' : 'px-1.5 text-[11px] leading-[18px]'}`}
      aria-label={`${text} open`}
    >
      {text}
    </span>
  );
}

function Sidebar({
  rail,
  onToggle,
  inbox,
  pathname,
}: {
  rail: boolean;
  onToggle: () => void;
  inbox: number | undefined;
  pathname: string;
}) {
  const [listRef, listHeight] = useHeight<HTMLUListElement>();
  return (
    <nav
      aria-label="Main"
      className={`flex shrink-0 flex-col border-r border-bd bg-s1 max-md:hidden ${rail ? 'w-14 items-center' : 'w-[232px]'}`}
    >
      <Link to="/" className={`flex h-[58px] shrink-0 items-center ${rail ? 'justify-center' : 'px-4'}`}>
        <Logo compact={rail} />
      </Link>
      <ul
        ref={listRef}
        className={`flex min-h-0 flex-1 flex-col gap-0.5 overflow-x-hidden overflow-y-auto [scrollbar-width:none] ${rail ? 'px-2' : 'px-2.5'}`}
      >
        {NAV.map((item) => (
          <li key={item.to}>
            <NavEntry item={item} rail={rail} active={isActive(item.to, pathname)} inbox={inbox} />
          </li>
        ))}
        {rail ? null : <SidebarProjects pathname={pathname} space={listHeight} />}
      </ul>
      <div className={`flex shrink-0 flex-col gap-0.5 border-t border-bd py-2 ${rail ? 'px-2' : 'px-2.5'}`}>
        <AboutLink rail={rail} />
        <InstallButton rail={rail} />
        <ThemeButton rail={rail} />
        <SignOutButton rail={rail} />
        <button
          type="button"
          onClick={onToggle}
          className={navClass(false, rail)}
          aria-label={rail ? 'Expand sidebar' : 'Collapse sidebar'}
          title={rail ? 'Expand sidebar' : 'Collapse sidebar'}
        >
          {rail ? (
            <PanelLeftOpen size={NAV_ICON} strokeWidth={1.8} className="shrink-0" />
          ) : (
            <PanelLeftClose size={NAV_ICON} strokeWidth={1.8} className="shrink-0" />
          )}
          {!rail && <span>Collapse</span>}
        </button>
      </div>
    </nav>
  );
}

/** Sidebar projects (DESIGN §3 Shell, task 378): at most this many, by priority. */
const SIDEBAR_PROJECTS = 6;
/** Height of one sidebar row (34 px + 2 px gap) and of the "Projects" heading (with its gap). */
const ROW_PX = 36;
const HEADING_PX = 40;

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

/**
 * How many projects fit the sidebar list (task 397): `space` is the list's height (0 = not measured yet → the
 * default), `fixed` the nav entries above the projects; when not every project fits, one row is kept for the
 * "All projects (N)" link so it stays visible without scrolling. Never fewer than one, never more than the default.
 */
export function sidebarLimit(space: number, fixed: number, total: number, max = SIDEBAR_PROJECTS): number {
  if (space <= 0) return max;
  const rows = Math.floor((space - fixed * ROW_PX - HEADING_PX) / ROW_PX);
  if (total <= Math.min(rows, max)) return max;
  return Math.max(1, Math.min(max, rows - 1));
}

export interface SidebarProject {
  slug: string;
  name: string;
  /** Status dot: the project is paused (yellow, even while a run finishes), a run is active (green), else idle (gray). */
  dot: 'green' | 'yellow' | 'gray';
  /** Mode of the active run, else `paused` or `idle`. */
  meta: string;
}

/**
 * Active and paused projects for the sidebar (tasks 378, 391): projects with a live run first, then by priority (lower
 * first) and name; at most `limit`, but the open project (`current` slug) always stays in the list. `total` counts all
 * active and paused projects, so the sidebar can link to the rest.
 */
export function sidebarProjects(
  projects: Pick<Project, 'id' | 'slug' | 'name' | 'status' | 'priority'>[],
  runs: Pick<Run, 'project_id' | 'status' | 'mode'>[],
  limit = SIDEBAR_PROJECTS,
  current: string | null = null,
): { items: SidebarProject[]; total: number } {
  const liveRun = (id: string) =>
    runs.find((r) => r.project_id === id && (r.status === 'running' || r.status === 'starting'));
  const open = projects
    .filter((p) => p.status === 'active' || p.status === 'paused')
    .sort(
      (a, b) =>
        Number(!liveRun(a.id)) - Number(!liveRun(b.id)) || a.priority - b.priority || a.name.localeCompare(b.name),
    );
  let shown = open.slice(0, limit);
  const cur = current ? open.find((p) => p.slug === current) : undefined;
  if (cur && !shown.includes(cur)) shown = [...shown.slice(0, Math.max(0, limit - 1)), cur];
  return {
    total: open.length,
    items: shown.map((p) => {
      const run = liveRun(p.id);
      return {
        slug: p.slug,
        name: p.name,
        dot: p.status === 'paused' ? 'yellow' : run ? 'green' : 'gray',
        meta: run ? run.mode : p.status === 'paused' ? 'paused' : 'idle',
      };
    }),
  };
}

function SidebarProjects({ pathname, space }: { pathname: string; space: number }) {
  const projects = useProjects();
  const runs = useQuery({
    queryKey: ['runs', 'sidebar'],
    queryFn: async () => (await api.ops.listRuns({ query: { status: 'running', limit: 50 } })).items as Run[],
    refetchInterval: 30_000,
  });
  // Both answers first: a meta flipping from `idle` to the run's mode would move things (task 369's zero shift).
  if (!projects.data || !runs.data) return null;
  const current = /^\/projects\/([^/]+)/.exec(pathname)?.[1];
  const open = current ? decodeURIComponent(current) : null;
  const all = sidebarProjects(projects.data, runs.data, SIDEBAR_PROJECTS, open).total;
  const { items: list, total } = sidebarProjects(projects.data, runs.data, sidebarLimit(space, NAV.length, all), open);
  if (list.length === 0) return null;
  return (
    <>
      <li
        className="px-2.5 pt-4 pb-1.5 text-[11px] font-semibold tracking-[.06em] text-tx3 uppercase"
        aria-hidden="true"
      >
        Projects
      </li>
      {list.map((p) => {
        const to = `/projects/${encodeURIComponent(p.slug)}`;
        const active = pathname === to || pathname.startsWith(`${to}/`);
        return (
          <li key={p.slug}>
            <Link
              to={`${to}/board`}
              className={navClass(active, false)}
              aria-current={active ? 'page' : undefined}
              title={p.name}
            >
              <span
                className="mx-[5px] size-2 shrink-0 rounded-full"
                style={{ background: `var(--${p.dot})` }}
                aria-label={p.dot === 'green' ? 'run active' : p.meta}
              />
              <span className="min-w-0 flex-1 truncate">{p.name}</span>
              <span className="w-11 shrink-0 truncate text-right font-mono text-[11px] text-tx3">{p.meta}</span>
            </Link>
          </li>
        );
      })}
      {total > list.length ? (
        <li>
          <Link to="/projects" className={navClass(false, false)}>
            <span className="mx-[5px] size-2 shrink-0" aria-hidden="true" />
            <span className="min-w-0 flex-1 truncate text-tx3">{`All projects (${total})`}</span>
          </Link>
        </li>
      ) : null}
    </>
  );
}

function navClass(active: boolean, rail: boolean): string {
  return [
    'relative flex items-center gap-2.5 rounded-md text-left',
    rail ? 'h-10 w-10 justify-center' : 'h-[34px] w-full px-2.5 max-md:h-11',
    active ? 'bg-s3 font-semibold text-tx' : 'text-tx2 hover:bg-s2 hover:text-tx',
  ].join(' ');
}

function NavEntry({
  item,
  rail,
  active,
  inbox,
}: {
  item: NavItem;
  rail: boolean;
  active: boolean;
  inbox: number | undefined;
}) {
  const Icon = item.icon;
  const count = item.badge === 'inbox' ? inbox : undefined;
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
      {!rail && <span className={`flex-1 truncate ${count ? 'pr-8' : ''}`}>{item.label}</span>}
      {rail ? (
        count ? (
          <span className="absolute -top-0.5 -right-0.5">
            <Badge n={count} small />
          </span>
        ) : null
      ) : count ? (
        // Absolute, so a badge arriving with the data never moves the label (task 369).
        <span className="absolute top-1/2 right-2 -translate-y-1/2">
          <Badge n={count} />
        </span>
      ) : null}
    </NavLink>
  );
}

/** Footer link to Settings › About with the running version (task 371). */
function AboutLink({ rail }: { rail: boolean }) {
  const v = useQuery({
    queryKey: ['system', 'version'],
    queryFn: () => api.ops.getVersion({}) as Promise<{ version: string }>,
    staleTime: 60_000,
  });
  const label = `About VibeMachine${v.data ? ` ${v.data.version}` : ''}`;
  return (
    <Link
      to="/settings?section=about"
      className={navClass(false, rail)}
      aria-label={rail ? label : undefined}
      title={rail ? label : undefined}
    >
      <Info size={NAV_ICON} strokeWidth={1.8} className="shrink-0" aria-hidden="true" />
      {!rail && (
        <span className="flex min-w-0 flex-1 items-baseline gap-2">
          <span>About</span>
          {/* Fixed slot: the version arriving later never moves anything (task 369). */}
          <span className="truncate font-mono text-[11px] text-tx3">{v.data?.version ?? ''}</span>
        </span>
      )}
    </Link>
  );
}

/** "Install app" (task 85): only while the browser offers installing; the About page explains the other cases. */
export function InstallButton({ rail = false, row = false }: { rail?: boolean; row?: boolean }) {
  const state = useInstallState();
  if (state !== 'available') return null;
  return (
    <button
      type="button"
      className={row ? MORE_ROW : navClass(false, rail)}
      onClick={() => void promptInstall()}
      aria-label="Install VibeMachine as an app"
      title="Install VibeMachine as an app"
    >
      <Download size={row ? 18 : NAV_ICON} strokeWidth={1.8} className={`shrink-0 ${row ? 'text-tx2' : ''}`} />
      {!rail && <span>Install app</span>}
    </button>
  );
}

/** Row look of the phone More page (task 392): same height, padding, icon size and colour as its links. */
export const MORE_ROW = 'flex h-12 w-full items-center gap-3 px-4 text-left text-tx';

export function ThemeButton({ rail = false, row = false }: { rail?: boolean; row?: boolean }) {
  const [theme, setTheme] = useState<'dark' | 'light'>(() =>
    typeof document === 'undefined' ? 'dark' : applyTheme(storedTheme()),
  );
  const next = theme === 'dark' ? 'light' : 'dark';
  return (
    <button
      type="button"
      className={row ? MORE_ROW : navClass(false, rail)}
      onClick={() => {
        saveTheme(next);
        setTheme(next);
      }}
      aria-label={`Switch to ${next} theme`}
      title={`Switch to ${next} theme`}
    >
      {theme === 'dark' ? (
        <Sun size={row ? 18 : NAV_ICON} strokeWidth={1.8} className={`shrink-0 ${row ? 'text-tx2' : ''}`} />
      ) : (
        <Moon size={row ? 18 : NAV_ICON} strokeWidth={1.8} className={`shrink-0 ${row ? 'text-tx2' : ''}`} />
      )}
      {!rail && <span>{theme === 'dark' ? 'Light theme' : 'Dark theme'}</span>}
    </button>
  );
}

export function SignOutButton({ rail = false, row = false }: { rail?: boolean; row?: boolean }) {
  const client = useQueryClient();
  const logout = useMutation({
    mutationFn: () => api.ops.authLogout(),
    onSettled: () => void client.invalidateQueries({ queryKey: ME_KEY }),
  });
  return (
    <button
      type="button"
      className={row ? MORE_ROW : navClass(false, rail)}
      onClick={() => logout.mutate()}
      aria-label="Sign out"
      title="Sign out"
    >
      <LogOut size={row ? 18 : NAV_ICON} strokeWidth={1.8} className={`shrink-0 ${row ? 'text-tx2' : ''}`} />
      {!rail && <span>Sign out</span>}
    </button>
  );
}

function TopBar({ title, live }: { title: string; live: LiveState }) {
  const navigate = useNavigate();
  const [q, setQ] = useState('');
  const [palette, setPalette] = useState(false);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    navigate(q.trim() ? `/search?q=${encodeURIComponent(q.trim())}` : '/search');
  };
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
  return (
    <header className="flex h-[58px] shrink-0 items-center gap-4 border-b border-bd bg-bg px-6 max-md:h-[52px] max-md:px-3">
      <span className="md:hidden">
        <Logo compact />
      </span>
      <h1 className="min-w-0 flex-1 truncate text-[16px] font-[650] md:text-[18px]">{title}</h1>
      <form role="search" onSubmit={submit} className="relative max-md:hidden">
        <Search size={14} className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-tx3" />
        <input
          id="global-search"
          type="search"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Search…"
          aria-label="Search"
          className="h-8 w-[280px] rounded-md border border-bd bg-s1 pr-14 pl-8 text-tx placeholder:text-tx3"
        />
        <kbd className="pointer-events-none absolute top-1/2 right-2 -translate-y-1/2 rounded border border-bd px-1 font-mono text-[10px] text-tx3">
          Ctrl K
        </kbd>
      </form>
      <Link
        to="/search"
        className="flex h-11 w-11 items-center justify-center rounded-md text-tx2 md:hidden"
        aria-label="Search"
      >
        <Search size={18} strokeWidth={1.8} />
      </Link>
      <LivePill state={live} />
      <CommandPalette open={palette} onClose={() => setPalette(false)} initialQuery={q} />
    </header>
  );
}

function LivePill({ state }: { state: LiveState }) {
  const map = {
    live: { text: 'live', color: 'var(--green)' },
    connecting: { text: 'connecting', color: 'var(--gray)' },
    reconnecting: { text: 'offline', color: 'var(--red)' },
  } as const;
  const s = map[state];
  return (
    <span
      className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-bd px-2 font-mono text-[11px] leading-[22px] text-tx2"
      title={state === 'live' ? 'Live updates on' : state === 'connecting' ? 'Connecting…' : 'Reconnecting…'}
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
    mutationFn: (a: { switch: 'allow_approvals' | 'allow_security_changes'; project_id: string | null }) =>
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
    <div
      role="alert"
      className="flex shrink-0 flex-col gap-1.5 border-b px-6 py-2 text-tx max-md:px-3"
      style={{
        background: 'color-mix(in srgb, var(--red) 16%, transparent)',
        borderColor: 'color-mix(in srgb, var(--red) 45%, transparent)',
      }}
    >
      {active.map((a) => (
        <div key={`${a.switch}-${a.project_id ?? 'global'}`} className="flex min-w-0 items-center gap-2">
          <ShieldAlert size={16} className="shrink-0" style={{ color: 'var(--red)' }} aria-hidden="true" />
          <span className="min-w-0 flex-1 break-words">
            <strong className="font-semibold">{a.banner}</strong>
            <span className="text-tx2">{a.until ? ` · ${remaining(a.until)} left` : ' · until turned off'}</span>
          </span>
          <button
            type="button"
            disabled={off.isPending}
            onClick={() => off.mutate({ switch: a.switch, project_id: a.project_id })}
            className="h-7 shrink-0 rounded-md border px-2.5 text-[12px] font-semibold disabled:opacity-50 max-md:h-9"
            style={{ color: 'var(--red)', borderColor: 'color-mix(in srgb, var(--red) 60%, transparent)' }}
          >
            Turn off
          </button>
        </div>
      ))}
      {off.error ? <span className="text-[12px] text-red">{errorMessage(off.error)}</span> : null}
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

export function ReconnectBanner() {
  return (
    <div
      role="status"
      className="flex shrink-0 items-center gap-2 border-b border-bd px-6 py-2 text-tx max-md:px-3"
      style={{ background: 'color-mix(in srgb, var(--ac) 12%, transparent)' }}
    >
      <RefreshCw size={14} className="animate-spin text-ac" aria-hidden="true" />
      <span className="min-w-0">
        <strong className="font-semibold">Reconnecting to the master…</strong>{' '}
        <span className="text-tx2">Live updates pause meanwhile; nothing is lost.</span>
      </span>
    </div>
  );
}

function BottomTabs({ inbox, pathname }: { inbox: number | undefined; pathname: string }) {
  const tabs = PHONE_TABS.map((to) => NAV.find((n) => n.to === to)!);
  // More is active on /more and the screens it lists — not on search or an unknown path (task 349).
  const moreActive =
    pathname === '/more' ||
    NAV.some((n) => !(PHONE_TABS as readonly string[]).includes(n.to) && isActive(n.to, pathname));
  const cls = (active: boolean) =>
    `relative flex h-[52px] flex-1 flex-col items-center justify-center gap-0.5 text-[11px] ${active ? 'font-semibold text-tx' : 'text-tx3'}`;
  return (
    <nav
      aria-label="Main"
      className="fixed inset-x-0 bottom-0 z-20 flex border-t border-bd bg-s1 pb-[env(safe-area-inset-bottom)] md:hidden"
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
              {t.badge === 'inbox' && (
                <span className="absolute -top-1.5 left-3">
                  <Badge n={inbox} small />
                </span>
              )}
            </span>
            {t.label === 'Dashboard' ? 'Home' : t.label}
          </NavLink>
        );
      })}
      <NavLink to="/more" className={cls(moreActive)} aria-current={moreActive ? 'page' : undefined}>
        {moreActive && <span className="absolute top-0 h-0.5 w-8 rounded bg-ac" aria-hidden="true" />}
        <MoreHorizontal size={20} strokeWidth={1.8} aria-hidden="true" />
        More
      </NavLink>
    </nav>
  );
}
