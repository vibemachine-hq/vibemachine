/** Global navigation (DESIGN §3, second batch): sidebar/rail items, phone tab bar, dense routes that use the rail. */
import {
  Activity,
  Bot,
  FolderKanban,
  Inbox,
  KeyRound,
  LayoutDashboard,
  ListChecks,
  Server,
  Settings,
  type LucideIcon,
} from 'lucide-react';

export interface NavItem {
  to: string;
  label: string;
  icon: LucideIcon;
  /** Shows the open-inbox counter. */
  badge?: 'inbox';
}

export const NAV: NavItem[] = [
  { to: '/', label: 'Dashboard', icon: LayoutDashboard },
  { to: '/inbox', label: 'Inbox', icon: Inbox, badge: 'inbox' },
  { to: '/activity', label: 'Activity', icon: Activity },
  { to: '/projects', label: 'Projects', icon: FolderKanban },
  { to: '/controller', label: 'Global controller', icon: Bot },
  { to: '/nodes', label: 'Nodes', icon: Server },
  { to: '/accounts', label: 'Accounts', icon: KeyRound },
  { to: '/jobs', label: 'Jobs', icon: ListChecks },
  { to: '/settings', label: 'Settings', icon: Settings },
];

/** Phone bottom tab bar: four destinations + More. */
export const PHONE_TABS = ['/', '/inbox', '/projects', '/nodes'] as const;

/** Whether a nav item is the current section (`/` only matches itself). */
export function isActive(to: string, pathname: string): boolean {
  if (to === '/') return pathname === '/';
  return pathname === to || pathname.startsWith(`${to}/`);
}

/** Dense screens (Board, Run, Nodes, Accounts, Settings) collapse the sidebar to the 56 px rail by default. */
export function isDense(pathname: string): boolean {
  return (
    /^\/(nodes|accounts|settings)(\/|$)/.test(pathname) ||
    // Every tab of a project page (task 327: board and milestones used to differ), not the project list.
    /^\/projects\/[^/]+\/[^/]+/.test(pathname)
  );
}

/** Badge text: hidden at 0, capped at 99+. */
export function badgeText(n: number | undefined): string | null {
  if (!n) return null;
  return n > 99 ? '99+' : String(n);
}

/** Page title of a path for the top bar and `document.title`. */
export function titleOf(pathname: string): string {
  if (pathname === '/more') return 'More';
  if (pathname.startsWith('/search')) return 'Search';
  const item = [...NAV].reverse().find((n) => isActive(n.to, pathname));
  if (pathname.startsWith('/projects/')) return 'Projects';
  return item?.label ?? 'Not found';
}
