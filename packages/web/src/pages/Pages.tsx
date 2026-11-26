/**
 * Section pages of the shell (task 60). Each section gets its real screen in its own M4 task (Dashboard 61,
 * Projects 62, Inbox 67, Activity 68, Nodes/Accounts/Settings 71, Search 72); until then a page says what will appear.
 */
import type { ReactNode } from 'react';
import { Link, useLocation, useParams, useSearchParams } from 'react-router';
import { NAV } from '../shell/nav.js';
import { SignOutButton, ThemeButton, useOpenInboxCount } from '../shell/Shell.js';

function Empty({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="mx-auto mt-10 max-w-[520px] rounded-lg border border-dashed border-bd bg-s1 p-6 text-center max-md:mt-4">
      <h2 className="mb-1.5 text-[16px] font-[650]">{title}</h2>
      <div className="text-tx2">{children}</div>
    </section>
  );
}

export function DashboardPage() {
  const open = useOpenInboxCount();
  return (
    <Empty title="Nothing running yet">
      Live runs, questions that need you and node health appear here.
      {open ? (
        <p className="mt-3">
          <Link to="/inbox" className="font-semibold text-ac hover:underline">
            {open} open inbox item{open === 1 ? '' : 's'} →
          </Link>
        </p>
      ) : null}
    </Empty>
  );
}

export function InboxPage() {
  const open = useOpenInboxCount();
  if (open) {
    return (
      <Empty title={`${open} open item${open === 1 ? '' : 's'}`}>
        The inbox list comes with the Inbox screen; until then answer with{' '}
        <span className="font-mono text-[12px] whitespace-nowrap">vibem inbox</span>.
      </Empty>
    );
  }
  return <Empty title="Agents need nothing from you right now">Questions, approvals and limits show up here.</Empty>;
}

export function ActivityPage() {
  return <Empty title="No activity yet">Every change by you, controllers and runs is listed here, newest first.</Empty>;
}

export function ProjectsPage() {
  return (
    <Empty title="No projects on this page yet">
      Projects with their status, current task and milestone progress appear here. Until then use{' '}
      <span className="font-mono text-[12px] whitespace-nowrap">vibem project create</span>.
    </Empty>
  );
}

export function ProjectPage() {
  const { slug = '' } = useParams();
  return (
    <Empty title={slug}>
      The project page (controller, board, milestones, runs) comes next.{' '}
      <Link className="text-blue hover:underline" to="/projects">
        All projects
      </Link>
    </Empty>
  );
}

export function ControllerPage() {
  return <Empty title="Global controller">Talk to the global controller here to plan and create projects.</Empty>;
}

export function NodesPage() {
  return <Empty title="Nodes">Machines that run sessions, with their load, devices and capacity.</Empty>;
}

export function AccountsPage() {
  return <Empty title="Accounts">Claude and Codex accounts, their usage windows and the order they are used in.</Empty>;
}

export function JobsPage() {
  return <Empty title="No jobs yet">Background jobs (tool updates, package syncs, backups) and their logs.</Empty>;
}

export function SettingsPage() {
  return <Empty title="Settings">Global configuration with provenance, prompts, MCP servers and secrets.</Empty>;
}

export function SearchPage() {
  const [params] = useSearchParams();
  const q = params.get('q');
  return (
    <Empty title={q ? `Search: ${q}` : 'Search'}>Full-text search over tasks, runs, memory and inbox items.</Empty>
  );
}

/** Phone "More": the sections that are not in the bottom tab bar, plus theme and sign out. */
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
      <div className="mt-4 flex flex-col gap-1 rounded-xl border border-bd bg-s1 p-2">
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
