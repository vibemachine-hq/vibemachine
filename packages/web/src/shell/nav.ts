/** Global navigation (DESIGN §3, second batch): sidebar/rail items, phone tab bar, dense routes that use the rail. */
import type { UiMode } from '@vibem/shared';
import {
  Activity,
  BellDot,
  Bot,
  FolderKanban,
  History,
  Images,
  Inbox,
  LayoutDashboard,
  ListChecks,
  Plug,
  ChartColumn,
  Server,
  Settings,
  Workflow,
  type LucideIcon,
} from 'lucide-react';

export interface NavItem {
  to: string;
  label: string;
  icon: LucideIcon;
  /** Shows a counter: open inbox items, or the 'Needs me' queue (VM-1752). */
  badge?: NavBadge;
  /** Shown in expert mode only (VM-1779: simple mode hides it; its page still opens by link). */
  expert?: true;
}

export type NavBadge = 'inbox' | 'needs';
/** The counters the shell shows on its entries: `undefined` while loading, `null` when the read failed (VM-2086). */
export type NavCounts = Partial<Record<NavBadge, number | null | undefined>>;

/**
 * 'Needs me' (VM-1752: every open owner action in one queue) comes first, then the Controller (role
 * `global_controller`, VM-1599; VM-1720): the sidebar shows them on top and the phone tab bar as its first tabs. The
 * More page lists the entries that are not tabs in this order.
 */
export const NAV: NavItem[] = [
  { to: '/needs-me', label: 'Needs me', icon: BellDot, badge: 'needs' },
  { to: '/controller', label: 'Controller', icon: Bot },
  { to: '/', label: 'Dashboard', icon: LayoutDashboard },
  { to: '/inbox', label: 'Inbox', icon: Inbox, badge: 'inbox', expert: true },
  { to: '/projects', label: 'Projects', icon: FolderKanban },
  { to: '/gallery', label: 'Gallery', icon: Images, expert: true },
  { to: '/nodes', label: 'Nodes', icon: Server, expert: true },
  { to: '/integrations', label: 'Integrations', icon: Plug, expert: true },
  { to: '/pipelines', label: 'Pipelines', icon: Workflow, expert: true },
  { to: '/usage', label: 'Usage', icon: ChartColumn },
  { to: '/settings', label: 'Settings', icon: Settings },
];

/**
 * Activity, Jobs and History: one entry low in the navigation (task VM-1006) — below Usage in the sidebar, in More on
 * phones — opening one page with the three as tabs.
 */
export const NAV_LOW: NavItem = { to: '/activity', label: 'Activity · Jobs · History', icon: Activity, expert: true };

/** The sidebar's entries: {@link NAV} with {@link NAV_LOW} below Usage (VM-2740). */
export const SIDEBAR_NAV: NavItem[] = NAV.flatMap((n) => (n.to === '/usage' ? [n, NAV_LOW] : [n]));

/**
 * The entries a mode shows (VM-1779): simple mode keeps Needs me, the Controller, the Dashboard, Projects, Usage and
 * Settings — the Inbox (Needs me lists what in it waits), Nodes (the dashboard has its card), the Gallery of all projects (each project has its own), Integrations, Pipelines
 * and Activity · Jobs · History are expert entries.
 */
export function navFor<T extends Pick<NavItem, 'expert'>>(items: readonly T[], simple: boolean): T[] {
  return simple ? items.filter((n) => !n.expert) : [...items];
}

/** Jump targets (command palette): the main entries and the hub's tabs by their own names. */
export const NAV_TARGETS: NavItem[] = [
  ...NAV,
  { to: '/activity', label: 'Activity', icon: Activity, expert: true },
  { to: '/activity/jobs', label: 'Jobs', icon: ListChecks, expert: true },
  // History too (VM-1244, DESIGN §4): 'history' jumped to the history.* settings first.
  { to: '/activity/history', label: 'History', icon: History, expert: true },
];

/**
 * Phone bottom tab bar: four destinations + More. 'Needs me' is the first tab (VM-1752: what waits for the owner, one
 * tap from every page), the Controller the second (VM-1720); the Inbox moved to More (Needs me lists what it holds
 * that waits), as Nodes did before (the dashboard has its card), to keep five entries.
 */
export const PHONE_TABS = ['/needs-me', '/controller', '/', '/projects'] as const;

/** Whether a nav item is the current section (`/` only matches itself). */
export function isActive(to: string, pathname: string): boolean {
  if (to === '/') return pathname === '/';
  return pathname === to || pathname.startsWith(`${to}/`);
}

/** Badge text: hidden at 0, capped at 99+. */
export function badgeText(n: number | null | undefined): string | null {
  // A failed read (VM-2086) is a '?', never the same as nothing open.
  if (n === null) return '?';
  if (!n) return null;
  return n > 99 ? '99+' : String(n);
}

/** An entry's name in `mode`: simple mode calls the Nodes page Machines, as the links to it do (VM-3055). */
export function navLabel(item: Pick<NavItem, 'to' | 'label'>, mode: UiMode): string {
  return mode === 'simple' && item.to === '/nodes' ? 'Machines' : item.label;
}

/** Page title of a path for the top bar and `document.title`: the hub's tabs by their tab names (VM-1245). */
export function titleOf(pathname: string, mode: UiMode = 'expert'): string {
  if (pathname === '/more') return 'More';
  if (pathname.startsWith('/search')) return 'Search';
  if (pathname === '/share') return 'Share';
  // Registered pages without a nav entry (VM-1977): the term help links open the glossary.
  if (pathname === '/glossary') return 'Glossary';
  if (pathname.startsWith('/history') || pathname.startsWith('/activity/history')) return 'History';
  if (pathname.startsWith('/activity/jobs') || pathname.startsWith('/jobs')) return 'Jobs';
  if (isActive('/activity', pathname)) return 'Activity';
  const item = [...NAV].reverse().find((n) => isActive(n.to, pathname));
  if (pathname.startsWith('/projects/')) return 'Projects';
  return item ? navLabel(item, mode) : 'Not found';
}
