/**
 * The project frame of design VM-1426 (task VM-1440): the redirect table of the tabs that moved, the one-time "moved"
 * toast, the header's Needs-you button and the Automation tab (the phone bar and its menus: ProjectTopBar, VM-1625).
 *
 * Where a moved tab's new home is redesigned by its own task (Board › Lanes VM-1442, Board › Milestones VM-1443,
 * Controller chats VM-1444, Automation VM-1445, Settings › Repos VM-1446, Workbench › Containers VM-1447), the new
 * home shows today's page until then, so nothing is lost on the way.
 */
import type { Project } from '@vibem/shared';
import { Inbox, Info, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Link, useLocation, useSearchParams } from 'react-router';
import { AutomationsPanel, ExecutionLogLine, useRules } from './automations/AutomationsPanel.js';
import { SchedulesSection } from './automations/SchedulesSection.js';
import { PipelinesPage, usePipelineList } from './pipelines/PipelinesPage.js';
import { RunbooksPage, useProjectSchedules, useRunbookList } from './workshop/RunbooksPage.js';
import { Segmented } from './controls.js';
import { holdInView } from '../ui/scroll.js';

/** Where an old project URL moved: `to` (absolute, with its query) and the toast's text; `key` = the old tab. */
export interface MovedTab {
  key: string;
  to: string;
  text: string;
}

/** `location.state` of a redirect from an old tab URL: the toast reads it on the new page. */
export interface MovedState {
  moved?: { key: string; text: string };
}

/**
 * The new home of an old project tab URL (design VM-1426 "Old URLs redirect"), null when the path did not move.
 * `rest` is the path after the slug, `search` the query string (kept, merged with the new one). Workshops (VM-712)
 * keep their Chat (`chats`) and Runbooks tabs.
 */
export function movedTab(kind: Project['kind'], slug: string, rest: string, search: string): MovedTab | null {
  const [head = '', ...tail] = rest.split('/');
  const sub = tail.join('/');
  const base = `/projects/${encodeURIComponent(slug)}`;
  const query = (path: string, extra: Record<string, string>, hash = ''): string => {
    const q = new URLSearchParams(search);
    for (const [k, v] of Object.entries(extra)) q.set(k, v);
    const s = q.toString();
    return `${path}${s ? `?${s}` : ''}${hash}`;
  };
  const workshop = kind === 'workshop';
  switch (head) {
    case 'lanes':
      return { key: 'lanes', to: query(`${base}/board`, { view: 'lanes' }), text: 'Lanes moved to Board › Lanes.' };
    case 'milestones':
      return {
        key: 'milestones',
        // The old `?view=graph` (VM-1023) is the table's Dependency graph button now (VM-1443).
        to: query(`${base}/board`, {
          view: 'milestones',
          ...(new URLSearchParams(search).get('view') === 'graph' ? { graph: '1' } : {}),
        }),
        text: 'Milestones moved to Board › Milestones.',
      };
    case 'inbox':
      return {
        key: 'inbox',
        to: query('/inbox', { project: slug }),
        text: 'The project inbox moved to the Inbox, filtered to this project; Needs you in the project header opens it.',
      };
    case 'chats':
      if (workshop) return null;
      return {
        key: 'chats',
        to: query(`${base}/controller`, sub ? { chat: tail[0]! } : {}),
        text: 'Chats moved to the Controller tab.',
      };
    case 'containers':
      return {
        key: 'containers',
        to: query(`${base}/workbench/containers`, {}),
        text: 'Containers moved to Workbench › Containers.',
      };
    case 'repos':
      return {
        key: 'repos',
        to: query(`${base}/settings`, { section: 'repos' }),
        text: 'Repos moved to Settings › Repos & Git.',
      };
    case 'pipelines':
      return {
        key: 'pipelines',
        to: query(`${base}/automation/pipelines${sub ? `/${sub}` : ''}`, {}),
        text: 'Pipelines moved to the Automation tab.',
      };
    case 'automations':
      return {
        key: 'automations',
        to: query(`${base}/automation`, {}, '#rules'),
        text: 'Rules and schedules moved to the Automation tab.',
      };
    case 'runbooks':
      if (workshop) return null;
      return {
        key: 'runbooks',
        to: query(`${base}/automation`, {}, '#runbooks'),
        text: 'Runbooks moved to the Automation tab.',
      };
    default:
      return null;
  }
}

/** Old tabs whose toast was shown already (once per browser, design VM-1426 artboard 09). */
const SEEN_KEY = 'vm-moved-tabs';

function seenMoved(): string[] {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(SEEN_KEY) ?? '[]');
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

/** The one-time "moved" toast after a redirect from an old tab URL; dismissable, never shown twice for one tab. */
export function MovedToast() {
  const location = useLocation();
  const moved = (location.state as MovedState | null)?.moved;
  const [shown, setShown] = useState<{ key: string; text: string } | null>(null);
  useEffect(() => {
    if (!moved) return;
    const seen = seenMoved();
    if (seen.includes(moved.key)) return;
    setShown(moved);
    try {
      localStorage.setItem(SEEN_KEY, JSON.stringify([...seen, moved.key]));
    } catch {
      // Private mode: the toast may show again next time.
    }
  }, [moved]);
  if (!shown) return null;
  // Desktop shows it in the sticky project head; phones keep it sticky at the top of main (the bar is outside it), on
  // an opaque layer above the chat's toolbar (VM-1816): the Controller tab jumps its transcript to the end on open.
  return (
    <div
      role="status"
      className="flex items-start gap-2.5 rounded-lg border border-blue/40 px-3 py-2.5 text-[13px] text-tx max-md:sticky max-md:top-0 max-md:z-[16] bg-[color-mix(in_oklab,var(--color-blue)_10%,var(--color-bg))]"
    >
      <Info size={16} className="mt-0.5 shrink-0 text-blue" aria-hidden="true" />
      <p className="min-w-0 flex-1">{shown.text}</p>
      <button
        type="button"
        aria-label="Dismiss"
        onClick={() => setShown(null)}
        className="-m-1 flex size-7 shrink-0 items-center justify-center rounded-md text-tx3 hover:bg-s2 hover:text-tx max-md:size-10"
      >
        <X size={14} aria-hidden="true" />
      </button>
    </div>
  );
}

/**
 * Needs you · N (design VM-1426): the project's open inbox items; opens the global Inbox filtered to the project.
 * Hidden at 0 (and while the count loads). Phones show the icon and the count.
 */
export function NeedsYouButton({ project, count }: { project: Project; count: number | null }) {
  if (!count) return null;
  return (
    <Link
      to={`/inbox?project=${encodeURIComponent(project.slug)}`}
      aria-label={`Needs you: ${count} open inbox item${count === 1 ? '' : 's'}`}
      title="Open inbox items of this project"
      className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-md border border-ac px-3 text-[13px] whitespace-nowrap text-ac hover:bg-ac/10 max-md:h-11 max-md:min-w-11 max-md:justify-center max-md:px-2.5"
    >
      <Inbox size={14} aria-hidden="true" />
      <span className="max-md:sr-only">Needs you</span>
      <span className="font-mono font-semibold">{count}</span>
    </Link>
  );
}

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
  const section = (id: AutomationSectionId, body: React.ReactNode) => (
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
