/**
 * Activity, Jobs and History as one page with three tabs (task VM-1006): one navigation entry low in the sidebar (in
 * More on phones) instead of three. `/activity`, `/activity/jobs`, `/activity/history`; the old `/jobs` and `/history`
 * links redirect to their tab with their query (filters, `?job=<id>`) and hash.
 */
import { Navigate, Link, useLocation } from 'react-router';
import { SCROLL_FADE } from '../ui/kit.js';
import { ActivityPage } from './ActivityPage.js';
import { HistoryPage } from './HistoryPage.js';
import { JobsPage } from './JobsPage.js';

export const ACTIVITY_TABS = [
  { key: 'activity', label: 'Activity', to: '/activity' },
  { key: 'jobs', label: 'Jobs', to: '/activity/jobs' },
  { key: 'history', label: 'History', to: '/activity/history' },
] as const;
export type ActivityTab = (typeof ACTIVITY_TABS)[number]['key'];

/** The hub's sidebar entry label. */
export const ACTIVITY_HUB_LABEL = 'Activity · Jobs · History';

export function ActivityHub({ tab }: { tab: ActivityTab }) {
  return (
    // A block, not a flex column: the tab pages centre themselves with `mx-auto`, which in a flex column turns off
    // stretching and sizes them to their content — wide tables and chip rows then scroll the whole page sideways.
    <div className="mx-auto max-w-[1240px] min-w-0">
      <nav
        aria-label="Activity, jobs and history"
        className={`mb-3 flex gap-1 overflow-x-auto border-b border-bd ${SCROLL_FADE}`}
      >
        {/* Phones: each tab is a full 44 px touch target (VM-367), not 43 px from padding plus line height. */}
        {ACTIVITY_TABS.map((t) => {
          const on = t.key === tab;
          return (
            <Link
              key={t.key}
              to={t.to}
              aria-current={on ? 'page' : undefined}
              className={`relative flex shrink-0 items-center px-3 py-2.5 text-[13px] whitespace-nowrap max-md:min-h-11 max-md:py-3 ${
                on ? 'font-semibold text-tx' : 'text-tx2 hover:text-tx'
              }`}
            >
              {t.label}
              {on && <span className="absolute inset-x-2 -bottom-px h-0.5 rounded bg-ac" aria-hidden="true" />}
            </Link>
          );
        })}
      </nav>
      {tab === 'jobs' ? <JobsPage /> : tab === 'history' ? <HistoryPage /> : <ActivityPage />}
    </div>
  );
}

/** `/jobs` → `/activity/jobs`, `/history` → `/activity/history`, keeping the query and hash (old links, VM-1006). */
export function ActivityRedirect({ tab }: { tab: Exclude<ActivityTab, 'activity'> }) {
  const { search, hash } = useLocation();
  return <Navigate to={{ pathname: `/activity/${tab}`, search, hash }} replace />;
}
