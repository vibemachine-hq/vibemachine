/**
 * Workbench tab of a project (DESIGN `WbFiles` / `WbBrowser` / `WbTerminal`): `SubTabs` Files · Browser · Terminal.
 * Files is task 168, the browser pane task 166; terminals (task 169) arrive with M5.
 */
import type { Project } from '@vibem/shared';
import { NavLink } from 'react-router';
import { EmptyState } from '../../ui/kit.js';
import { BrowserPane } from './BrowserPane.js';
import { FilesPane } from './FilesPane.js';

export const WORKBENCH_TABS = [
  { path: 'browser', label: 'Browser', task: null, what: '' },
  { path: 'files', label: 'Files', task: null, what: '' },
  { path: 'terminal', label: 'Terminal', task: 169, what: 'Workspace, run and node terminals.' },
] as const;

export function WorkbenchPage({ project, sub }: { project: Project; sub: string | undefined }) {
  const tab = WORKBENCH_TABS.find((t) => t.path === sub) ?? WORKBENCH_TABS[1];
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <nav aria-label="Workbench sections" className="flex gap-1.5">
        {WORKBENCH_TABS.map((t) => (
          <NavLink
            key={t.path}
            to={`/projects/${encodeURIComponent(project.slug)}/workbench/${t.path}`}
            aria-current={t === tab ? 'page' : undefined}
            className={`inline-flex h-8 items-center rounded-full border px-3 text-[12px] max-md:h-10 ${
              t === tab ? 'border-tx3 bg-s3 font-semibold text-tx' : 'border-bd text-tx2 hover:bg-s2'
            }`}
          >
            {t.label}
          </NavLink>
        ))}
      </nav>
      {tab.path === 'files' ? (
        <FilesPane project={project} />
      ) : tab.path === 'browser' ? (
        <BrowserPane project={project} />
      ) : (
        <EmptyState title={tab.label}>
          {tab.what} <span className="text-tx3">(coming in M5)</span>
        </EmptyState>
      )}
    </div>
  );
}
