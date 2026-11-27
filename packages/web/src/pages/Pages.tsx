/**
 * Section pages of the shell (task 60). Each section gets its real screen in its own M4 task (Dashboard 61,
 * Projects 62, Inbox 67, Activity 68, Nodes/Accounts/Settings 71, Search 72); until then a page says what will appear.
 */
import type { ReactNode } from 'react';
import { Link, useLocation } from 'react-router';
import { NAV } from '../shell/nav.js';
import { SignOutButton, ThemeButton } from '../shell/Shell.js';
import { GlobalSettings } from './settings/GlobalSettings.js';

function Empty({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="mx-auto mt-10 max-w-[520px] rounded-lg border border-dashed border-bd bg-s1 p-6 text-center max-md:mt-4">
      <h2 className="mb-1.5 text-[16px] font-[650]">{title}</h2>
      <div className="text-tx2">{children}</div>
    </section>
  );
}

export function ControllerPage() {
  return (
    <Empty title="Global controller">
      Talk to the global controller here to plan and create projects.{' '}
      <span className="text-tx3">(coming with task 77, M5)</span>
    </Empty>
  );
}

export function JobsPage() {
  return (
    <Empty title="Jobs">
      The job list with logs is not built yet (task 375); `vibem job ls` and `vibem job logs` show background jobs (tool
      updates, package syncs, prunes) meanwhile.
    </Empty>
  );
}

export function SettingsPage() {
  return <GlobalSettings />;
}

export function MorePage() {
  const rest = NAV.filter((n) => !['/', '/inbox', '/projects', '/nodes'].includes(n.to));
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
              </Link>
            </li>
          );
        })}
      </ul>
      <div className="mt-4 flex flex-col divide-y divide-bd overflow-hidden rounded-xl border border-bd bg-s1">
        <ThemeButton />
        <SignOutButton />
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
