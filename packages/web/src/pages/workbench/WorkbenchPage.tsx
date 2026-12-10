/**
 * Workbench tab of a project (DESIGN `WbFiles` / `WbBrowser` / `WbTerminal`): `SubTabs` Files · Terminal · Browser ·
 * Containers.
 * Files is task 168, the browser pane task 166, terminals task 483. A workshop (VM-712) has Terminal as a project tab of
 * its own: there the terminal pane comes without sub-tabs and the Files tab's sub-tabs are Files · Browser · Containers.
 * Containers (VM-1440/VM-1447, design VM-1426): the former Containers tab is a sub-view here (`workbench/containers`);
 * a node that cannot report says so in each view (Files: `NoReadyNode`, Containers: "Containers unknown").
 */
import type { Project } from '@vibem/shared';
import { NavLink } from 'react-router';
import { ContainersPanel } from '../containers/ContainersPanel.js';
import { BrowserPane } from './BrowserPane.js';
import { FilesPane } from './FilesPane.js';
import { TerminalPane } from './TerminalPane.js';

/** In the design's order (VM-1447, VM-1426 artboard 09): Files · Terminal · Browser · Containers; Files is the default. */
export const WORKBENCH_TABS = [
  { path: 'files', label: 'Files', task: null, what: '' },
  { path: 'terminal', label: 'Terminal', task: null, what: '' },
  { path: 'browser', label: 'Browser', task: null, what: '' },
  { path: 'containers', label: 'Containers', task: null, what: '' },
] as const;

export function WorkbenchPage({ project, sub }: { project: Project; sub: string | undefined }) {
  const tab = WORKBENCH_TABS.find((t) => t.path === sub) ?? WORKBENCH_TABS[0];
  const workshop = project.kind === 'workshop';
  if (workshop && tab.path === 'terminal') return <TerminalPane project={project} />;
  const subs = workshop ? WORKBENCH_TABS.filter((t) => t.path !== 'terminal') : WORKBENCH_TABS;
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <nav aria-label="Workbench sections" className="flex gap-1.5">
        {subs.map((t) => (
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
      ) : tab.path === 'containers' ? (
        <ContainersPanel project={project} />
      ) : (
        <TerminalPane project={project} />
      )}
    </div>
  );
}
