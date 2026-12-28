import type { Project } from '@vibem/shared';
import { useEffect, type ReactNode } from 'react';
import { useLocation, useSearchParams } from 'react-router';
import { holdInView } from '../../ui/scroll.js';
import { Segmented } from '../controls.js';
import { PipelinesPage, usePipelineList } from '../pipelines/PipelinesPage.js';
import { RunbooksPage, useProjectSchedules, useRunbookList } from '../workshop/RunbooksPage.js';
import { AutomationsPanel, ExecutionLogLine, useRules } from './AutomationsPanel.js';
import { SchedulesSection } from './SchedulesSection.js';

/** The Automation tab's sections, in page order; `rules` is also the old Automations tab's anchor. */
export const AUTOMATION_SECTIONS = ['pipelines', 'rules', 'schedules', 'runbooks'] as const;
export type AutomationSectionId = (typeof AUTOMATION_SECTIONS)[number];

/** `?section=` → the one shown at 1280 (null = All); unknown values show all. */
export function automationSection(raw: string | null): AutomationSectionId | null {
  return (AUTOMATION_SECTIONS as readonly string[]).includes(raw ?? '') ? (raw as AutomationSectionId) : null;
}

/**
 * The Automation tab (VM-1445, design VM-1426 artboard 07): Pipelines, Rules, Schedules and Runbooks of the project on
 * one page as `AutomationSection`s of one-line `AutomationRow`s, then the execution log line. At 1280 a section switch
 * (All · Pipelines n · Rules n · Schedules n · Runbooks n, `?section=`) shows one; phones list them all. Each section
 * keeps its anchor (`#pipelines`, `#rules`, `#schedules`, `#runbooks`: the old tabs redirect there). A pipeline's own
 * pages live below it (`automation/pipelines/<name>…`).
 */
export function AutomationTab({ project, sub }: { project: Project; sub: string }) {
  const location = useLocation();
  const [params, setParams] = useSearchParams();
  const [head, ...rest] = sub.split('/');
  const pipelines = usePipelineList(project);
  const { rules } = useRules(project);
  const schedules = useProjectSchedules(project.id);
  const runbooks = useRunbookList(project.id);
  useEffect(() => {
    const id = location.hash.slice(1);
    const el = id ? document.getElementById(`automation-${id}`) : null;
    // The lists arrive one by one after the jump, some of them late: hold the section until the owner acts (VM-2675).
    return el ? holdInView(el, { block: 'start', quietMs: 10_000 }) : undefined;
  }, [location.hash]);
  if (head === 'pipelines' && rest.length > 0) {
    return <PipelinesPage project={project} sub={rest.join('/')} />;
  }
  const only = automationSection(params.get('section'));
  const counts: Record<AutomationSectionId, number | undefined> = {
    pipelines: pipelines.data?.length,
    rules: rules.length,
    schedules: schedules.data?.length,
    runbooks: runbooks.data?.length,
  };
  const labels: Record<AutomationSectionId, string> = {
    pipelines: 'Pipelines',
    rules: 'Rules',
    schedules: 'Schedules',
    runbooks: 'Runbooks',
  };
  const pick = (v: 'all' | AutomationSectionId) => {
    const next = new URLSearchParams(params);
    if (v === 'all') next.delete('section');
    else next.set('section', v);
    setParams(next, { replace: true });
  };
  // Anchors only: each section names its own region and heading. Not the chosen one: hidden at 1280, listed on phones.
  const section = (id: AutomationSectionId, body: ReactNode) => (
    <div
      id={`automation-${id}`}
      className={`flex min-w-0 scroll-mt-[var(--vm-head,0px)] flex-col ${only && only !== id ? 'md:hidden' : ''}`}
    >
      {body}
    </div>
  );
  return (
    <div className="flex min-w-0 flex-col gap-6">
      <div className="max-md:hidden">
        <Segmented
          label="Section"
          value={only ?? 'all'}
          options={['all', ...AUTOMATION_SECTIONS] as const}
          labels={{
            all: 'All',
            ...Object.fromEntries(
              AUTOMATION_SECTIONS.map((id) => [
                id,
                <span key={id}>
                  {labels[id]}
                  {counts[id] === undefined ? null : (
                    <span className="ml-1.5 font-mono text-[11px] text-tx3">{counts[id]}</span>
                  )}
                </span>,
              ]),
            ),
          }}
          onChange={pick}
        />
      </div>
      {section('pipelines', <PipelinesPage project={project} sub="" />)}
      {section('rules', <AutomationsPanel project={project} log={false} />)}
      {section('schedules', <SchedulesSection project={project} />)}
      {section('runbooks', <RunbooksPage project={project} primary={false} />)}
      <ExecutionLogLine project={project} />
    </div>
  );
}
