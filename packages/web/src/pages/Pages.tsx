/**
 * Section pages of the shell (task 60). Each section gets its real screen in its own M4 task (Dashboard 61,
 * Projects 62, Inbox 67, Activity 68, Nodes/Accounts/Settings 71, Search 72); until then a page says what will appear.
 */
import type { ReactNode } from 'react';
import { Info } from 'lucide-react';
import { Link, useLocation } from 'react-router';
import { NAV, NAV_LOW, PHONE_TABS, navFor } from '../shell/nav.js';
import { useSimple } from '../ui/uiMode.js';
import {
  InstallButton,
  MORE_ROW,
  SignOutButton,
  ThemeButton,
  UiModeButton,
  useOpenInboxCount,
} from '../shell/Shell.js';
import { Badge } from '../shell/SidebarProjects.js';

export function Empty({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="mx-auto mt-10 max-w-[520px] rounded-lg border border-dashed border-bd bg-s1 p-6 text-center max-md:mt-4">
      <h2 className="mb-1.5 text-[16px] font-[650]">{title}</h2>
      <div className="text-tx2">{children}</div>
    </section>
  );
}

export function MorePage() {
  // Everything that is not a phone tab, in NAV order: the Inbox first since 'Needs me' took its tab (VM-1752).
  // Simple mode (VM-1779) lists only its entries; the switch below brings the rest back.
  const simple = useSimple();
  const rest = navFor(NAV, simple).filter((n) => !(PHONE_TABS as readonly string[]).includes(n.to));
  const NavLowIcon = NAV_LOW.icon;
  // The Inbox's open count on its row (VM-1752: the Inbox left the tab bar for 'Needs me').
  const inbox = useOpenInboxCount();
  return (
    <div className="mx-auto max-w-[520px]">
      <ul className="overflow-hidden rounded-xl border border-bd bg-s1">
        {rest.map((n) => {
          const Icon = n.icon;
          return (
            <li key={n.to} className="border-b border-bd last:border-b-0">
              <Link to={n.to} className="flex h-12 items-center gap-3 px-4 text-tx">
                <Icon size={18} strokeWidth={1.8} className="text-tx2" aria-hidden="true" />
                {n.label}
                {n.badge === 'inbox' ? (
                  <span className="ml-auto">
                    <Badge n={inbox} />
                  </span>
                ) : null}
              </Link>
            </li>
          );
        })}
      </ul>
      <div className="mt-4 flex flex-col divide-y divide-bd overflow-hidden rounded-xl border border-bd bg-s1">
        {/* Activity, Jobs and History: one page with three tabs (VM-1006), the sidebar's icon (VM-1245). */}
        {simple ? null : (
          <Link to={NAV_LOW.to} className={MORE_ROW}>
            <NavLowIcon size={18} strokeWidth={1.8} className="text-tx2" aria-hidden="true" />
            {NAV_LOW.label}
          </Link>
        )}
        <Link to="/settings?section=about" className={MORE_ROW}>
          <Info size={18} strokeWidth={1.8} className="text-tx2" aria-hidden="true" />
          About
        </Link>
        <InstallButton row />
        <UiModeButton row />
        <ThemeButton row />
        <SignOutButton row />
      </div>
    </div>
  );
}

export function NotFoundPage() {
  const { pathname } = useLocation();
  return (
    <Empty title="Page not found">
      Nothing lives at <span className="font-mono text-[12px] break-all">{pathname}</span>.{' '}
      <Link to="/" className="text-blue hover:underline">
        Go to the dashboard
      </Link>
    </Empty>
  );
}
