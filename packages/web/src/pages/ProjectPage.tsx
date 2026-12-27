/**
 * Project page frame (task 62, DESIGN §4 `ProjectTabs`): header with the name (rename in place), status, Pause /
 * Resume and Run now ▾ (auto, dev, test, merge, research, design; Start a run… — VM-956), then the tabs of SPEC §14. Each tab's screen arrives with its own
 * task (Board: task 63, Milestones: task 64); until then the tab says what will be there.
 */
import { boardQuery } from './board/boardData.js';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ControllerPendingList, Project, Run } from '@vibem/shared';
import { TEXT_LIMITS } from '@vibem/shared';
import { ArrowUpRight, ChevronDown, MoreHorizontal, Pause, Pencil, Pin, Play } from 'lucide-react';
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Link, Navigate, useLocation, useNavigate, useParams } from 'react-router';
import { api, errorMessage, isNotFound } from '../lib/api.js';
import { DRAFT_DOT_CLASS, useHasDraft } from '../ui/drafts.js';
import { EmptyState, ErrorLine, FullAccessPill, Pill, SCROLL_FADE, StatusPill, QueryLoadError } from '../ui/kit.js';
import { BoardSkeleton, Skeleton, SkeletonBar } from '../ui/Skeleton.js';
import { useActiveInView } from '../ui/scroll.js';
import { indicatorBox, resetMainScroll, slideIndicator, useSwitchFade, type IndicatorBox } from '../ui/motion.js';
import { PHONE_QUERY, useMediaQuery, usePhoneFrame } from '../ui/media.js';
import { Sheet, SHEET_ROW, SHEET_ROW_ON } from '../ui/Sheet.js';
import { useDismiss } from '../ui/useDismiss.js';
import {
  isPutAway,
  PROJECTS_KEY,
  projectKey,
  projectRefQuery,
  reactivateLabel,
  useProjectByRef,
} from '../ui/projects.js';
import { recordRecentProject, usePins } from '../ui/pins.js';
import { useDocumentTitle } from '../shell/Shell.js';
import { BOARD_VIEW_LABELS, useBoardViews, BoardPage, type BoardTabView, useMilestones } from './board/BoardPage.js';
import { TaskPage } from './board/TaskPage.js';
import { MilestonesPage } from './milestones/MilestonesPage.js';
import { RunPage } from './runs/RunPage.js';
import { shortRun } from './runs/model.js';
import { ChatsPage, ControllerChats } from './chats/ChatsPage.js';
import { MemoryPage } from './memory/MemoryPage.js';
import { RunsPage } from './runs/RunsPage.js';
import { WorkbenchPage } from './workbench/WorkbenchPage.js';
import { ControllerChat, controllerModel, hasControllerSession, refreshAfter } from './controller/ControllerChat.js';
import { ProjectSettings, useProjectConfig } from './settings/ProjectSettings.js';
import { ClosedLanes, LaneDrawer, LanesTab } from './board/LanesTab.js';
import { useLanes } from './board/Lanes.js';
import { RunbooksPage } from './workshop/RunbooksPage.js';
import { useOpenInboxByProject } from '../shell/SidebarProjects.js';
import { DormantPill, KindPill, WorkshopSummary } from './workshop/WorkshopSummary.js';
import { Button, Dialog, Segmented } from './controls.js';
import { refusalText } from '../ui/runRefusal.js';
import { ExpertOnly, useKitMode } from '../ui/simple.js';
import { useSimple } from '../ui/uiMode.js';
import { AutomationTab, MovedToast, movedTab, NeedsYouButton, type MovedState } from './ProjectFrame.js';
import { ProjectMenuBody, ProjectPhoneBar, ProjectPhoneBarLoading } from './ProjectTopBar.js';
import { SectionExtraSlot, type SectionExtra } from './sectionExtra.js';
import { useProjectStatusStrip } from './ProjectStatus.js';
import { ProjectHeadline } from './ProjectHeadline.js';
import { BesideTitle } from '../shell/phoneBar.js';
import { ProjectSchedulerLine } from '../ui/scheduler.js';
import { ProjectPhaseLine, ReviewQueueLine, ReviewSkippedLine } from '../ui/phase.js';
import { ProjectPaceLine } from '../ui/limitPace.js';
import { ProjectBlockerLine, useProjectBlocker } from './ProjectBlocker.js';
import { ProjectPutAwayLine, putAwayComposer } from './ProjectPutAway.js';
import { inTrash, ProjectTrashLine, TRASHED_COMPOSER } from './ProjectTrash.js';
import { ComposersClosed } from '../ui/Composer.js';
import { SecretNeedsBanner, useSecretNeeds } from './ProjectSecretNeeds.js';
import {
  DrainingLine,
  PauseAfterCycleDialog,
  PendingPausePoints,
  pauseChoices,
  useDraining,
  usePauseAfterCycle,
} from './pause-points/PausePoints.js';
import { forceableOf, StartAnyway } from '../ui/StartAnyway.js';
import { START_MODES, START_RUN_LABEL, StartRunDialog, type StartMode } from './board/StartRun.js';
import { useLiveSearchParams } from '../ui/searchParams.js';
import { rovingTabIndex } from '../ui/ariaKeys.js';
import { useBackCloses } from '../ui/backClose.js';
import { latestError } from '../lib/latestError.js';
import { openClean } from '../lib/openClean.js';

/** Tabs in DESIGN order; `task` = the backlog task that builds the screen. */
export const PROJECT_TABS = [
  { path: 'controller', label: 'Controller', task: 76, what: 'The pinned chat with the project controller.' },
  { path: 'board', label: 'Board', task: 63, what: 'Tasks by status with filters and the task drawer.' },
  { path: 'milestones', label: 'Milestones', task: 64, what: 'Milestones with progress and acceptance.' },
  { path: 'lanes', label: 'Lanes', task: 1014, what: 'Parallel lanes with all their settings.' },
  { path: 'runs', label: 'Runs', task: 66, what: 'Runs of this project, live, with transcripts.' },
  { path: 'inbox', label: 'Inbox', task: 1027, what: 'What this project’s runs and controller asked of you.' },
  { path: 'chats', label: 'Chats', task: 80, what: 'Manual chats with Claude or Codex in the project.' },
  { path: 'workbench', label: 'Workbench', task: 168, what: 'Files, browser and terminals of the workspace.' },
  { path: 'containers', label: 'Containers', task: 182, what: 'Containers, images and volumes of this project.' },
  { path: 'memory', label: 'Memory', task: 69, what: 'Decisions, facts, state and run summaries.' },
  { path: 'repos', label: 'Repos', task: 339, what: 'Repositories with their roles and branches.' },
  {
    path: 'pipelines',
    label: 'Pipelines',
    task: 990,
    what: 'Commands on nodes, servers and integrations, on triggers.',
  },
  { path: 'automations', label: 'Automations', task: 357, what: 'Rules that react to events.' },
  { path: 'runbooks', label: 'Runbooks', task: 331, what: 'Saved procedures, run on demand or on a schedule.' },
  { path: 'automation', label: 'Automation', task: 1445, what: 'Pipelines, rules, schedules and runbooks.' },
  { path: 'settings', label: 'Settings', task: 70, what: 'Config overrides, prompts, MCP and the danger zone.' },
] as const;

export type ProjectTab = (typeof PROJECT_TABS)[number];

/**
 * Tabs of a workshop (task 331, VM-712, DESIGN `Workshop`): Chat (default) · Files · Runbooks · Memory · Terminal ·
 * Settings. Terminal is the workbench's terminal pane. The product tabs a workshop still has (controller, an optional
 * board, runs, repos, automations, containers) sit behind "More" (DESIGN deviation, DECISIONS VM-712); no Milestones.
 */
const WORKSHOP_PRIMARY = ['chats', 'workbench', 'runbooks', 'memory', 'terminal', 'settings'] as const;
// VM-1440: the project inbox is the header's Needs you, Repos a Settings section, Containers a Workbench view and
// rules an Automation section, as for products.
const WORKSHOP_MORE = ['controller', 'board', 'runs', 'automation'] as const;
const WORKSHOP_LABELS: Partial<Record<ProjectTab['path'], string>> = { chats: 'Chat', workbench: 'Files' };

/** One entry of a project's tab bar: `key` is unique, `to` the path under the project, `more` = behind "More". */
export interface ProjectTabItem {
  key: string;
  tab: ProjectTab;
  label: string;
  to: string;
  more: boolean;
}

const tabOf = (path: ProjectTab['path']) => PROJECT_TABS.find((t) => t.path === path)!;

/**
 * Product projects (VM-1440, design VM-1426; supersedes the VM-1144 "More" row): seven tabs, no "More". Lanes and
 * Milestones are Board views, Chats sit in the Controller tab, Containers in the Workbench, Repos in Settings,
 * pipelines, rules and runbooks in Automation, and the project inbox is the header's Needs you button; their old URLs
 * redirect ({@link movedTab}).
 */
const PRODUCT_TABS = ['controller', 'board', 'runs', 'workbench', 'memory', 'automation', 'settings'] as const;

export function projectTabs(kind: Project['kind']): ProjectTabItem[] {
  if (kind !== 'workshop') {
    return PRODUCT_TABS.map((key) => {
      const tab = tabOf(key);
      return { key, tab, label: tab.label, to: key, more: false };
    });
  }
  const primary = WORKSHOP_PRIMARY.map((key): ProjectTabItem => {
    if (key === 'terminal') {
      return { key, tab: tabOf('workbench'), label: 'Terminal', to: 'workbench/terminal', more: false };
    }
    const tab = tabOf(key);
    return {
      key,
      tab,
      label: WORKSHOP_LABELS[key] ?? tab.label,
      to: key === 'workbench' ? 'workbench/files' : key,
      more: false,
    };
  });
  const more = WORKSHOP_MORE.map((key): ProjectTabItem => {
    const tab = tabOf(key);
    return { key, tab, label: tab.label, to: key, more: true };
  });
  return [...primary, ...more];
}

/**
 * Product tabs simple mode hides (VM-1779): the Workbench (files, terminals, containers), Memory and Automation
 * (pipelines, rules, schedules). Controller, Board, Runs and Settings stay. Workshops keep their tabs.
 */
export const EXPERT_TABS: ReadonlySet<string> = new Set(['workbench', 'memory', 'automation']);

/** The tabs a mode shows; a hidden tab opened by link stays in the bar while it is the current one. */
export function visibleTabs(
  items: readonly ProjectTabItem[],
  kind: Project['kind'],
  simple: boolean,
  currentKey?: string,
): ProjectTabItem[] {
  if (!simple || kind === 'workshop') return [...items];
  return items.filter((t) => !EXPERT_TABS.has(t.key) || t.key === currentKey);
}

/** The tab item a project path (`rest` after the slug) shows; the first tab for an empty or unknown path. */
export function currentTab(items: readonly ProjectTabItem[], rest: string): ProjectTabItem {
  const [path, sub] = rest.split('/');
  // A task's own page (VM-1017) belongs to the Board.
  const head = path === 'tasks' && sub ? 'board' : path;
  if (head === 'workbench' && sub === 'terminal') {
    const terminal = items.find((t) => t.key === 'terminal');
    if (terminal) return terminal;
  }
  return items.find((t) => t.tab.path === head && t.key !== 'terminal') ?? items[0]!;
}

/** The task of a standalone task page path (`tasks/<KEY>`, VM-1017; the router decoded it), else null. */
export function taskPageRef(rest: string): string | null {
  const [head, ref] = rest.split('/');
  return head === 'tasks' && ref ? ref : null;
}

/** Run now ▾ items (VM-956): auto and the work modes (research and design are task types of dev runs, VM-1841). */
export const RUN_MODES = START_MODES;

// Moved to ui/projects (VM-707: the shell reads the same query); re-exported for the pages and tests that import it.
export { projectKey, projectRefQuery };

const CLOSED_TASK = new Set(['done', 'cancelled']);

/**
 * Header meta and tab counts (task 383): open tasks (Board), live runs (Runs) and the current milestone (the
 * first open one by order). Queries share the keys of the pages that show the same data.
 */
export function useProjectStats(project: Project) {
  const tasks = useQuery(boardQuery(project.id));
  const milestones = useMilestones(project.id);
  const live = useQuery({
    queryKey: ['runs', 'live', project.id],
    queryFn: async () =>
      (
        await api.ops.listRuns({
          query: { project: project.id, limit: 50, filter: { status: 'starting,running' } } as never,
        })
      ).items as Run[],
    refetchInterval: 30_000,
  });
  // The Inbox tab's badge (task VM-1027): open items this project sent; shares the sidebar badges' query.
  const inbox = useOpenInboxByProject();
  const current = [...(milestones.data ?? [])].sort((a, b) => a.order - b.order).find((m) => m.status === 'open');
  return {
    openInbox: inbox.data ? (inbox.data[project.id] ?? 0) : null,
    openTasks: tasks.data ? tasks.data.tasks.filter((t) => !CLOSED_TASK.has(t.status)).length : null,
    liveRuns: live.data ? live.data.length : null,
    milestone: current ? `${current.key} ${current.title}` : null,
  };
}

export function ProjectPage() {
  const { slug = '', '*': rest = '' } = useParams();
  // Loaded from the list (VM-616): an unknown slug is an empty page (null), not a 404 logged as a console error.
  const q = useProjectByRef(slug);
  const tabs = projectTabs(q.data?.kind ?? kindOfPath(rest));
  const current = currentTab(tabs, rest);
  const tab = current.tab;
  const runId = tab.path === 'runs' || tab.path === 'chats' ? rest.split('/')[1] : undefined;
  const taskRef = taskPageRef(rest);
  // A run page names its run (VM-2056), as a task page names its task.
  const runRef = tab.path === 'runs' && runId ? shortRun(runId) : null;
  // While it loads its slug stands in for the name (VM-2815); null = no such project.
  const name = q.data ? q.data.name : q.isPending ? slug : null;
  useDocumentTitle(name ? `${name} · ${taskRef ?? runRef ?? current.label}` : null);
  // The tab row scrolls sideways when it does not fit; keep the active tab in view (tasks 347, VM-353).
  const navRef = useActiveInView<HTMLElement>(`${current.key}|${q.data !== undefined}`);
  const location = useLocation();
  // Not found only for an unknown slug or a 404; any other failed read is "not loaded" with Retry (VM-2093).
  const notFound = q.data === null || (!!q.error && isNotFound(q.error));
  if (notFound || (q.error && q.data === undefined)) {
    return (
      <EmptyState title={notFound ? 'Project not found' : 'Project not loaded'}>
        {notFound ? `There is no project “${slug}”.` : <QueryLoadError what="the project" q={q} />}{' '}
        <Link className="text-blue hover:underline" to="/projects">
          All projects
        </Link>
      </EmptyState>
    );
  }
  if (!q.data) return <ProjectLoading slug={slug} rest={rest} current={current} navRef={navRef} />;
  const project = q.data;
  // An old tab URL (bookmarks, notifications, links in tasks and memory) goes to its new home (VM-1440).
  const moved = movedTab(project.kind, project.slug, rest, location.search);
  if (moved) {
    const state: MovedState = { moved: { key: moved.key, text: moved.text } };
    return <Navigate to={moved.to} replace state={state} />;
  }
  return <ProjectView project={project} current={current} rest={rest} runId={runId} navRef={navRef} />;
}

/** The kind a path tells while the project loads: only workshops have Chat and Runbooks tabs. */
export function kindOfPath(rest: string): Project['kind'] {
  const head = rest.split('/')[0];
  return head === 'chats' || head === 'runbooks' ? 'workshop' : 'product';
}

const NO_STATS = { openInbox: null, openTasks: null, liveRuns: null, milestone: null };

/** The project page before the project arrived (VM-2815): its frame at once — title, way back, tabs — and grey blocks. */
function ProjectLoading({
  slug,
  rest,
  current,
  navRef,
}: {
  slug: string;
  rest: string;
  current: ProjectTabItem;
  navRef: React.Ref<HTMLElement>;
}) {
  const phone = usePhoneFrame();
  return (
    <div className="mx-auto flex max-w-[1240px] flex-col gap-3">
      {phone ? (
        <ProjectPhoneBarLoading slug={slug} rest={rest} section={current.label} />
      ) : (
        // As high as ProjectHeader's row and tabs, so nothing moves when they come.
        <div data-testid="project-head" className="flex flex-col gap-3 max-md:gap-2">
          <div className="flex h-9 items-center justify-between gap-4">
            <SkeletonBar className="h-3 w-48" />
            <SkeletonBar className="h-9 w-56 rounded-md max-md:hidden" />
          </div>
          <ProjectTabsNav
            project={{ slug, kind: kindOfPath(rest) }}
            current={current}
            stats={NO_STATS}
            navRef={navRef}
          />
        </div>
      )}
      {current.key === 'board' && !taskPageRef(rest) ? (
        <>
          <SkeletonBar className="h-8 w-full rounded-md max-md:h-11" />
          <BoardSkeleton />
        </>
      ) : (
        <Skeleton title />
      )}
    </div>
  );
}

function ProjectView({
  project,
  current,
  rest,
  runId,
  navRef,
}: {
  project: Project;
  current: ProjectTabItem;
  rest: string;
  runId: string | undefined;
  navRef: React.Ref<HTMLElement>;
}) {
  const tab = current.tab;
  const stats = useProjectStats(project);
  // The sidebar lists recently opened projects first (task 539).
  useEffect(() => recordRecentProject(project.id), [project.id]);
  // Phones (VM-1632): a section's own rows in the Section sheet (the Controller's conversations).
  const [sectionExtra, setSectionExtra] = useState<SectionExtra | null>(null);
  // Another section fades in (VM-1776): what follows the marker is the section's content.
  const fadeMark = useSwitchFade<HTMLSpanElement>(current.key);
  const composersClosed = useMemo(
    () =>
      inTrash(project)
        ? { text: TRASHED_COMPOSER, exceptRunning: false }
        : isPutAway(project)
          ? { text: putAwayComposer(project), exceptRunning: true }
          : null,
    [project.status],
  );
  return (
    <ComposersClosed.Provider value={composersClosed}>
      <SectionExtraSlot.Provider value={setSectionExtra}>
        <div className="mx-auto flex max-w-[1240px] flex-col gap-3">
          <ProjectHeader
            project={project}
            stats={stats}
            current={current}
            rest={rest}
            sectionExtra={sectionExtra}
            nav={<ProjectTabsNav project={project} current={current} stats={stats} navRef={navRef} />}
            notice={<MovedToast />}
          />
          <span ref={fadeMark} hidden />
          {tab.path === 'board' ? (
            taskPageRef(rest) ? (
              <TaskPage project={project} taskRef={taskPageRef(rest)!} />
            ) : (
              <BoardTab project={project} />
            )
          ) : tab.path === 'memory' ? (
            <MemoryPage key={project.id} project={project} />
          ) : tab.path === 'workbench' ? (
            <WorkbenchPage project={project} sub={rest.split('/')[1]} />
          ) : tab.path === 'settings' ? (
            <ProjectSettings key={project.id} project={project} />
          ) : tab.path === 'automation' ? (
            <AutomationTab project={project} sub={rest.split('/').slice(1).join('/')} />
          ) : tab.path === 'runbooks' ? (
            <RunbooksPage project={project} />
          ) : tab.path === 'chats' ? (
            <div className="flex min-w-0 flex-col gap-3">
              {project.kind === 'workshop' && !runId ? <WorkshopSummary project={project} /> : null}
              <ChatsPage project={project} chatId={runId} />
            </div>
          ) : tab.path === 'runs' ? (
            runId ? (
              <RunPage project={project} runId={runId} />
            ) : (
              <RunsPage project={project} />
            )
          ) : (
            <ControllerTab project={project} />
          )}
        </div>
      </SectionExtraSlot.Provider>
    </ComposersClosed.Provider>
  );
}

/** The view switch above the Lanes and Milestones views; the Board's own toolbar carries the same one. */
function BoardViewSwitch({ view, fill = false }: { view: BoardTabView; fill?: boolean }) {
  const [, setParams] = useLiveSearchParams();
  const phone = useMediaQuery(PHONE_QUERY);
  const [sheet, setSheet] = useState(false);
  const views = useBoardViews(view);
  const pick = (v: BoardTabView) => {
    setParams((prev) => {
      const next = new URLSearchParams(prev);
      if (v === 'kanban') next.delete('view');
      else next.set('view', v);
      return next;
    });
  };
  if (phone) {
    // Phones (VM-1633): the view is a button with a sheet, as in the board's toolbar (VM-1628).
    return (
      <>
        <button
          type="button"
          aria-haspopup="dialog"
          aria-label={`View: ${BOARD_VIEW_LABELS[view]}`}
          onClick={() => setSheet(true)}
          className="inline-flex h-11 shrink-0 items-center gap-1 rounded-md border border-bd px-2.5 text-[13px] font-semibold text-tx hover:bg-s2"
        >
          {BOARD_VIEW_LABELS[view]}
          <ChevronDown size={14} className="text-tx3" aria-hidden="true" />
        </button>
        {sheet ? (
          <Sheet title="View" label="View" onClose={() => setSheet(false)}>
            <div role="radiogroup" aria-label="View" data-arrows="focus">
              {views.map((v, i) => (
                <button
                  key={v}
                  type="button"
                  role="radio"
                  aria-checked={v === view}
                  tabIndex={rovingTabIndex(views, i, (x) => x === view)}
                  onClick={() => {
                    setSheet(false);
                    pick(v);
                  }}
                  className={`${SHEET_ROW} ${v === view ? SHEET_ROW_ON : ''}`}
                >
                  {BOARD_VIEW_LABELS[v]}
                </button>
              ))}
            </div>
          </Sheet>
        ) : null}
      </>
    );
  }
  return (
    <Segmented<BoardTabView>
      label="View"
      fill={fill}
      value={view}
      options={views}
      labels={BOARD_VIEW_LABELS}
      onChange={pick}
    />
  );
}

/**
 * The Board tab: Kanban, List and (with open lanes) the swimlanes are the Board page. Lanes also shows today's Lanes
 * page — every lane setting, closed lanes, opening one — below the swimlanes (alone without open lanes); Milestones is
 * the grouped milestone table with the view switch in its toolbar (VM-1443).
 */
function BoardTab({ project }: { project: Project }) {
  const [params, setParams] = useLiveSearchParams();
  const lanes = useLanes(project.id);
  const view = params.get('view');
  if (view !== 'lanes' && view !== 'milestones') return <BoardPage project={project} />;
  if (view === 'lanes' && (lanes.data ?? []).length > 0) {
    // Swimlanes under the lane controls; a lane's Settings opens the LaneDrawer (VM-1442).
    const laneSettings = params.get('lane_settings');
    return (
      <div className="flex min-w-0 flex-col gap-3">
        <BoardPage
          project={project}
          lanesBar={<LanesTab project={project} />}
          lanesFooter={<ClosedLanes project={project} />}
        />
        {laneSettings ? (
          <LaneDrawer
            project={project}
            laneKey={laneSettings}
            onClose={() => {
              setParams(
                (prev) => {
                  const next = new URLSearchParams(prev);
                  next.delete('lane_settings');
                  return next;
                },
                { replace: true },
              );
            }}
          />
        ) : null}
      </div>
    );
  }
  if (view === 'milestones')
    return <MilestonesPage project={project} viewSwitch={<BoardViewSwitch view={view} fill />} />;
  return (
    <div className="flex min-w-0 flex-col gap-3">
      {/* In a row of its own, so the phone's button keeps its width. */}
      <div className="flex">
        <BoardViewSwitch view={view} />
      </div>
      <LanesTab project={project} />
      <ClosedLanes project={project} />
    </div>
  );
}

/**
 * The Controller tab (VM-1444): the controller chat and the project's manual chats in one list (`?chat=<id>` opens a
 * chat; the old `?view=chats` and `/chats/<id>` links land here).
 */
function ControllerTab({ project }: { project: Project }) {
  const [params] = useLiveSearchParams();
  return (
    <ControllerChats
      project={project}
      chatId={params.get('chat') || undefined}
      controller={<ProjectControllerChat project={project} />}
    />
  );
}

const TAB_CLASS =
  'relative shrink-0 px-1.5 py-2.5 text-[13px] whitespace-nowrap max-md:flex max-md:min-h-11 max-md:items-center max-md:px-3';
/** The active tab's underline; one at a time, it slides from the previous tab on a switch (VM-1776). */
const tabUnderline = (ref: React.Ref<HTMLSpanElement>) => (
  <span
    ref={ref}
    data-tab-underline=""
    className="absolute inset-x-1.5 -bottom-px h-0.5 rounded bg-ac"
    aria-hidden="true"
  />
);

/**
 * The project's tab bar. Workshops (VM-712) show DESIGN's six tabs and a "More" toggle that opens a second row with
 * the product tabs they still have; the row is open while one of them is the current tab.
 */
function ProjectTabsNav({
  project,
  current,
  stats,
  navRef,
}: {
  /** Without its id while the project loads (VM-2815). */
  project: Pick<Project, 'slug' | 'kind'> & { id?: string };
  current: ProjectTabItem;
  stats: ReturnType<typeof useProjectStats>;
  navRef: React.Ref<HTMLElement>;
}) {
  const { id } = project;
  const simple = useSimple();
  const items = visibleTabs(projectTabs(project.kind), project.kind, simple, current.key);
  const primary = items.filter((t) => !t.more);
  const more = items.filter((t) => t.more);
  const [moreOpen, setMoreOpen] = useState(current.more);
  useEffect(() => {
    if (current.more) setMoreOpen(true);
  }, [current.more]);
  // The More row scrolls sideways on phones too: its active tab stays in view like the main row's (VM-1144, VM-353).
  const moreRef = useActiveInView<HTMLElement>(`${current.key}|${moreOpen}`);
  // The underline moves to the new tab (VM-1776): measured in the row's content, slid from the last tab's box.
  const line = useRef<HTMLSpanElement>(null);
  const lineBox = useRef<IndicatorBox | null>(null);
  useLayoutEffect(() => {
    const el = line.current;
    const row = el?.closest('nav');
    if (!el || !row) {
      lineBox.current = null;
      return;
    }
    slideIndicator(el, lineBox.current, row);
    lineBox.current = indicatorBox(el, row);
  }, [current.key]);
  // Another section opens at the top (VM-1776).
  const switchTo = (t: ProjectTabItem) => (t.key === current.key ? undefined : resetMainScroll);
  const base = `/projects/${encodeURIComponent(project.slug)}`;
  // Plain links with our own aria-current: NavLink drops it unless the URL matches its route, so the default tab at
  // the bare project URL was never marked current.
  const count = (path: string): string | null =>
    path === 'board' && stats.openTasks
      ? String(stats.openTasks)
      : path === 'runs' && stats.liveRuns
        ? `${stats.liveRuns} live`
        : null;
  const extras = (t: ProjectTabItem) => (
    <>
      {id && (t.tab.path === 'controller' || t.tab.path === 'chats') ? (
        <TabDraftDot project={{ id, kind: project.kind }} path={t.tab.path} />
      ) : null}
      {count(t.key) ? (
        <span
          className={`ml-1.5 font-mono text-[11px] ${t.key === 'runs' ? 'text-green' : t.key === 'inbox' ? 'text-ac' : 'text-tx3'}`}
          aria-label={t.key === 'runs' ? `(${count(t.key)})` : `(${count(t.key)} open)`}
        >
          {count(t.key)}
        </span>
      ) : null}
    </>
  );
  return (
    <>
      <nav
        ref={navRef}
        aria-label="Project sections"
        // The divider is as wide as the content column at every width (VM-433, VM-2756).
        className={`flex gap-1 overflow-x-auto border-b border-bd ${SCROLL_FADE}`}
      >
        {primary.map((t) => (
          <Link
            key={t.key}
            to={`${base}/${t.to}`}
            aria-current={t.key === current.key ? 'page' : undefined}
            onClick={switchTo(t)}
            className={`${TAB_CLASS} ${t.key === current.key ? 'font-semibold text-tx' : 'text-tx2 hover:text-tx'}`}
          >
            {t.label}
            {extras(t)}
            {t.key === current.key && tabUnderline(line)}
          </Link>
        ))}
        {more.length ? (
          <button
            type="button"
            aria-expanded={moreOpen}
            aria-controls="project-more-tabs"
            // The current item of the main row while one of its tabs is current: scrolled into view like a tab
            // (VM-1258), announced as current.
            aria-current={current.more ? 'true' : undefined}
            data-current-tab={current.more ? '' : undefined}
            onClick={() => setMoreOpen((o) => !o)}
            className={`${TAB_CLASS} inline-flex items-center gap-1 ${current.more ? 'font-semibold text-tx' : 'text-tx2 hover:text-tx'}`}
          >
            {current.more && !moreOpen ? current.label : 'More'}
            <ChevronDown size={14} aria-hidden="true" className={moreOpen ? 'rotate-180' : ''} />
            {current.more && tabUnderline(line)}
          </button>
        ) : null}
      </nav>
      {more.length && moreOpen ? (
        <nav
          ref={moreRef}
          id="project-more-tabs"
          aria-label="More project sections"
          className={`flex gap-1.5 overflow-x-auto pt-2 ${SCROLL_FADE}`}
        >
          {more.map((t) => (
            <Link
              key={t.key}
              to={`${base}/${t.to}`}
              aria-current={t.key === current.key ? 'page' : undefined}
              onClick={switchTo(t)}
              className={`inline-flex h-8 shrink-0 items-center rounded-full border px-3 text-[12px] whitespace-nowrap max-md:h-10 ${
                t.key === current.key ? 'border-tx3 bg-s3 font-semibold text-tx' : 'border-bd text-tx2 hover:bg-s2'
              }`}
            >
              {t.label}
              {extras(t)}
            </Link>
          ))}
        </nav>
      ) : null}
    </>
  );
}

/**
 * Header and tabs stay on screen (task VM-71): one opaque sticky block at the top of `#main` — still the page's only
 * scroll container, so the chat's pinned composer, stick-to-bottom and the Board's fill height work as before — with
 * the tab content scrolling beneath it. The name stands only in the shell's top bar with pencil and pin beside it; the
 * block is one row — the state when it is not "active", one status line that opens the rest, Needs you, Pause, Run
 * now — and the tabs (VM-2756). The phone frame (VM-1625, design VM-1598) has no header block and no tab row:
 * the shell's 48 px top bar shows back · name with the section ▾ (the Section sheet) · Needs you · ⋮ (Run now, Pause,
 * rename, pin…); the status line, errors and pills follow in the page and scroll away.
 */
function ProjectHeader({
  project,
  stats,
  current,
  rest,
  nav,
  notice,
  sectionExtra = null,
}: {
  project: Project;
  stats: ReturnType<typeof useProjectStats>;
  current: ProjectTabItem;
  rest: string;
  nav: ReactNode;
  /**
   * The one-time "moved" notice after an old tab URL (VM-1816): in the sticky head on desktop, sticky at the top of
   * main on phones — the Controller tab jumps its transcript to the end on open, which scrolled it out of view.
   */
  notice?: ReactNode;
  sectionExtra?: SectionExtra | null;
}) {
  const client = useQueryClient();
  const navigate = useNavigate();
  const simple = useSimple();
  // The phone frame (VM-1625): the name, section, Needs you and ⋮ sit in the shell's one top bar; no tab row.
  const phone = usePhoneFrame();
  const head = useStickyHead<HTMLDivElement>(phone);
  const [editing, setEditing] = useState(false);
  // The status details stay open only on the page they were opened on: another section starts with its full height.
  const place = `${current.key}|${rest}`;
  const [openAt, setOpenAt] = useState<string | null>(null);
  const open = openAt === place;
  const detailsId = useId();
  const workshop = project.kind === 'workshop';
  // Frozen until restored (VM-2600): the trash line stands in for the status line and the actions.
  const trashed = inTrash(project);
  const refresh = (p: Project) => {
    client.setQueryData(projectKey(p.slug), p);
    void client.invalidateQueries({ queryKey: PROJECTS_KEY });
  };
  // Archived or done: its line has the button and says that nothing starts (VM-2716).
  const putAway = isPutAway(project);
  const reactivate = workshop || putAway ? null : reactivateLabel(project.status);
  const pause = useMutation({
    // Paused, archived and done projects turn active again; an active one pauses (VM-2099).
    mutationFn: () =>
      reactivateLabel(project.status)
        ? api.ops.resumeProject({ params: { id: project.id } })
        : api.ops.pauseProject({ params: { id: project.id } }),
    onSuccess: refresh,
  });
  const run = useMutation({
    mutationFn: ({ mode, force }: { mode: StartMode; force?: boolean }) =>
      api.ops.startRun({
        params: { id: project.id },
        body: { ...(mode ? { mode } : {}), ...(force ? { force: true } : {}) },
      }),
    onSuccess: (r) => {
      void client.invalidateQueries({ queryKey: ['runs'] });
      void navigate(`/projects/${encodeURIComponent(project.slug)}/runs/${r.id}`);
    },
  });
  // Nothing can start (VM-416): the first real blocker replaces the scheduler line and disables Run now.
  const blocker = useProjectBlocker(stats.openTasks, !workshop && project.status === 'active');
  // Missing secrets hold every run (VM-1517/1518): Run now says so instead of answering 409.
  const held = useSecretNeeds(project.id).data?.hold ?? null;
  // Run now › Start a run… (VM-956): the start dialog with the mode of the menu.
  const [choose, setChoose] = useState<{ mode: StartMode } | null>(null);
  // Pause after cycle (VM-945): drain the work in flight, then pause; the header says "draining" meanwhile.
  const draining = useDraining(project.id) !== null;
  // The phone frame's status strip (VM-1626) takes the scheduler line, draining, pause points and missing secrets.
  const { inStrip, items, limited } = useProjectStatusStrip(project, { blocker, liveRuns: stats.liveRuns, draining });
  // Expert mode asks first what happens to fixes the tests ask for (VM-2846).
  const [askCycle, setAskCycle] = useState(false);
  const afterCycle = usePauseAfterCycle(project.id, () => {
    setAskCycle(false);
    void client.invalidateQueries({ queryKey: projectKey(project.slug) });
  });
  const startAfterCycle = () => {
    if (simple) return afterCycle.mutate(undefined);
    afterCycle.reset();
    setAskCycle(true);
  };
  const cycleDialog = askCycle ? (
    <PauseAfterCycleDialog
      pending={afterCycle.isPending}
      error={afterCycle.error}
      onPause={(fixups) => afterCycle.mutate(fixups)}
      onClose={() => setAskCycle(false)}
    />
  ) : null;
  // The open dialog shows its own refusal.
  const error = askCycle ? latestError(pause, run) : latestError(pause, run, afterCycle);
  // A refusal belongs to the page it was given on: another tab of the project starts without it (VM-2697).
  const actionsNow = useRef([pause, run, afterCycle]);
  useEffect(() => {
    actionsNow.current = [pause, run, afterCycle];
  });
  useEffect(() => {
    for (const a of actionsNow.current) if (a.isError) a.reset();
  }, [current.key]);
  // A run refused only for taken resources (task VM-177): Start anyway.
  const forceRun = forceableOf(error);
  const renameForm = <RenameForm project={project} onDone={() => setEditing(false)} onSaved={refresh} />;
  // One state pill (VM-423): a dormant workshop is "dormant", not "active" next to "dormant".
  const state =
    project.dormant_since && project.status === 'active' ? (
      <DormantPill project={project} />
    ) : draining && project.status === 'active' ? (
      <span title="Pause after cycle: no new tasks; the project pauses when the work in flight is merged and tested">
        <Pill tone="yellow">{simple ? 'stopping after current work' : 'draining'}</Pill>
      </span>
    ) : project.status === 'active' ? null : (
      // "active" is the usual state and says nothing: the pill shows only when it is not (VM-2198, VM-2756).
      <StatusPill status={project.status} />
    );
  const actions = (
    <div className="flex shrink-0 items-center gap-2">
      <NeedsYouButton project={project} count={stats.openInbox} />
      {trashed ? null : workshop ? (
        <PromoteButton project={project} onDone={refresh} menu={simple} />
      ) : (
        <>
          {reactivate && (
            <button
              type="button"
              onClick={() => pause.mutate()}
              disabled={pause.isPending}
              title={`${reactivate} the project: it becomes active again`}
              className="inline-flex h-9 items-center gap-1.5 rounded-md border border-bd px-3 text-[13px] text-tx hover:bg-s2 disabled:opacity-50 max-md:h-11 max-md:w-11 max-md:justify-center max-md:px-0"
            >
              <Play size={14} aria-hidden="true" />
              <span className="max-md:sr-only">{reactivate}</span>
            </button>
          )}
          {project.status === 'active' && (
            <PauseButton
              disabled={pause.isPending || afterCycle.isPending}
              draining={draining}
              onPause={() => pause.mutate()}
              onAfterCycle={startAfterCycle}
            />
          )}
          {cycleDialog}
          <RunNowButton
            // Paused stops only automatic starts (VM-939): Run now works.
            disabled={
              (project.status !== 'active' && project.status !== 'paused') ||
              run.isPending ||
              blocker !== null ||
              held !== null
            }
            reason={blocker ? `Nothing can start: ${blocker.reason}` : (held ?? undefined)}
            onRun={(m) => run.mutate({ mode: m })}
            onChoose={() => setChoose({ mode: '' })}
          />
          {choose ? (
            <StartRunDialog
              project={project}
              mode={choose.mode}
              onClose={() => setChoose(null)}
              onStarted={(r) => {
                setChoose(null);
                void navigate(`/projects/${encodeURIComponent(project.slug)}/runs/${r.id}`);
              }}
            />
          ) : null}
        </>
      )}
    </div>
  );
  const status = (unfolded: boolean) => (
    <>
      {blocker ? (
        phone ? (
          <ProjectBlockerLine project={project} blocker={blocker} />
        ) : null
      ) : (
        <ProjectSchedulerLine projectId={project.id} unfolded={unfolded} />
      )}
      {/* The work cycle phase in direct mode (VM-1787). Simple mode (VM-2198): the phase and its time box are
          direct-mode internals; the Running line says what happens. */}
      {simple || putAway ? null : <ProjectPhaseLine projectId={project.id} />}
      {/* Dev paused by the review-queue limit (VM-2126): every mode. */}
      {putAway ? null : <ReviewQueueLine projectId={project.id} />}
      {/* Review tasks no test run takes now, with why (VM-2175). */}
      {putAway ? null : <ReviewSkippedLine projectId={project.id} />}
      <DrainingLine projectId={project.id} />
      <PendingPausePoints projectId={project.id} />
    </>
  );
  if (phone) {
    // Design VM-1426/VM-1598: the state shows only when it is not the usual "active".
    const stateText =
      project.dormant_since && project.status === 'active'
        ? simple
          ? 'asleep' // VM-2204: the plain word of DormantPill
          : 'dormant'
        : draining && project.status === 'active'
          ? simple
            ? 'stopping after current work'
            : 'draining'
          : project.status === 'active'
            ? null
            : project.status.replace(/_/g, ' ');
    return (
      <>
        <ProjectPhoneBar
          project={project}
          current={current}
          rest={rest}
          extra={sectionExtra}
          counts={stats}
          state={stateText}
          draft={(t) =>
            t.tab.path === 'controller' || t.tab.path === 'chats' ? (
              <TabDraftDot project={project} path={t.tab.path} />
            ) : null
          }
          menu={(close) => (
            <ProjectMenuBody
              project={project}
              close={close}
              onRename={trashed ? null : () => setEditing(true)}
              run={
                workshop || trashed
                  ? null
                  : {
                      // Paused stops only automatic starts (VM-939): Run now works.
                      disabled:
                        (project.status !== 'active' && project.status !== 'paused') ||
                        run.isPending ||
                        blocker !== null ||
                        held !== null,
                      reason: blocker ? `Nothing can start: ${blocker.reason}` : (held ?? undefined),
                      // Simple mode (VM-1779): Auto only.
                      modes: simple ? RUN_MODES.filter((m) => m.mode === '') : RUN_MODES,
                      onRun: (m) => run.mutate({ mode: m }),
                      onChoose: simple ? null : () => setChoose({ mode: '' }),
                    }
              }
              pause={
                workshop || (project.status !== 'active' && !reactivate)
                  ? null
                  : {
                      paused: reactivate !== null,
                      resumeLabel: reactivate ?? 'Resume',
                      disabled: pause.isPending || afterCycle.isPending,
                      draining,
                      onPause: () => pause.mutate(),
                      onAfterCycle: startAfterCycle,
                      onResume: () => pause.mutate(),
                    }
              }
              extra={workshop && !trashed ? <PromoteButton project={project} onDone={refresh} /> : null}
            />
          )}
        />
        {/* Below the bar, scrolling away: rename in place, the status line, errors and the pills. */}
        <div className="hidden min-w-0 flex-col gap-2 has-[>:not(:empty)]:flex">
          <ProjectTrashLine project={project} />
          <ProjectPutAwayLine project={project} />
          {editing ? renameForm : null}
          {!workshop && !trashed && !editing && !inStrip ? (
            <div
              data-testid="project-status-line"
              className={`-mx-3 overflow-x-auto px-3 whitespace-nowrap [&_*]:whitespace-nowrap [&>*]:flex-nowrap ${SCROLL_FADE}`}
            >
              {status(false)}
            </div>
          ) : null}
          {/* VM-1834: with the status strip the pace line is its limits item (a row here scrolled under the strip). */}
          {!workshop && !trashed && !editing && !inStrip ? (
            <ProjectPaceLine projectId={project.id} warnOnly={simple} />
          ) : null}
          {error ? (
            <p role="alert" className="text-[13px] text-red">
              {refusalText(errorMessage(error), simple ? 'simple' : 'expert')}
            </p>
          ) : null}
          {forceRun ? (
            <StartAnyway
              forceable={forceRun}
              pending={run.isPending}
              onForce={() => run.mutate({ mode: run.variables?.mode ?? '', force: true })}
            />
          ) : null}
          {inStrip || trashed ? null : <SecretNeedsBanner project={project} />}
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 empty:hidden">
            <KindPill kind={project.kind} />
            <ProjectFullAccess projectId={project.id} />
          </div>
        </div>
        {notice}
        {cycleDialog}
        {choose ? (
          <StartRunDialog
            project={project}
            mode={choose.mode}
            onClose={() => setChoose(null)}
            onStarted={(r) => {
              setChoose(null);
              void navigate(`/projects/${encodeURIComponent(project.slug)}/runs/${r.id}`);
            }}
          />
        ) : null}
      </>
    );
  }
  return (
    <div
      ref={head}
      data-testid="project-head"
      className="sticky -top-5 z-20 -mx-6 -mt-5 flex flex-col gap-3 bg-bg px-6 pt-5 max-md:-mx-3 max-md:-top-3 max-md:-mt-3 max-md:gap-2 max-md:px-3 max-md:pt-3"
    >
      <BesideTitle>
        {editing ? renameForm : <RenameAndPin project={project} onRename={() => setEditing(true)} />}
      </BesideTitle>
      <header className="flex flex-col gap-2">
        {/* One row; when it is too narrow for the line's 160 px beside the buttons, the buttons go below it. */}
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <div className="flex min-h-9 min-w-40 flex-1 items-center gap-x-3">
            {state}
            <KindPill kind={project.kind} />
            <ProjectFullAccess projectId={project.id} />
            {workshop || trashed ? null : (
              <ProjectHeadline
                project={project}
                blocker={blocker}
                items={items}
                limited={limited}
                open={open}
                onToggle={() => setOpenAt(open ? null : place)}
                controls={detailsId}
              />
            )}
          </div>
          {actions}
        </div>
        {!workshop && !trashed && open ? (
          <div id={detailsId} data-testid="project-status-details" className="flex min-w-0 flex-col gap-2">
            {status(true)}
            {/* How long the subscription accounts last at this pace (VM-1810); simple mode (VM-2198): only accounts that
                are limited or near their limit. */}
            <ProjectPaceLine projectId={project.id} warnOnly={simple} />
            {simple ? null : (
              <div className="flex min-w-0 flex-wrap items-center gap-2 text-[12px] text-tx3 empty:hidden">
                {stats.milestone ? <span className="min-w-0 break-words">Milestone {stats.milestone}</span> : null}
                <CyclePill projectId={project.id} />
              </div>
            )}
          </div>
        ) : null}
      </header>
      {error ? (
        <p role="alert" className="text-[13px] text-red">
          {refusalText(errorMessage(error), simple ? 'simple' : 'expert')}
        </p>
      ) : null}
      {forceRun ? (
        <StartAnyway
          forceable={forceRun}
          pending={run.isPending}
          onForce={() => run.mutate({ mode: run.variables?.mode ?? '', force: true })}
        />
      ) : null}
      <ProjectPutAwayLine project={project} />
      {trashed ? <ProjectTrashLine project={project} /> : <SecretNeedsBanner project={project} />}
      {notice}
      {nav}
    </div>
  );
}

function RenameAndPin({ project, onRename }: { project: Project; onRename: () => void }) {
  return (
    <>
      {inTrash(project) ? null : (
        <button
          type="button"
          aria-label="Rename project"
          onClick={onRename}
          className="flex size-8 shrink-0 items-center justify-center rounded-md text-tx3 hover:bg-s2 hover:text-tx max-md:size-11"
        >
          <Pencil size={14} />
        </button>
      )}
      <PinButton project={project} />
    </>
  );
}

/**
 * Publishes the sticky block's height on `#main` (task VM-71): `scroll-padding-top` so scrolled-to elements land below
 * it, and `--vm-head` for sticky elements inside the content (`top-[var(--vm-head)]`).
 */
function useStickyHead<T extends HTMLElement>(phone: boolean) {
  const ref = useRef<T | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    const main = typeof document === 'undefined' ? null : document.getElementById('main');
    if (!el || !main) return;
    const set = () => {
      const h = Math.ceil(el.getBoundingClientRect().height);
      main.style.setProperty('--vm-head', `${h}px`);
      main.style.scrollPaddingTop = `${h}px`;
    };
    set();
    const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(set);
    ro?.observe(el);
    return () => {
      ro?.disconnect();
      main.style.removeProperty('--vm-head');
      main.style.scrollPaddingTop = '';
    };
    // The phone frame has no sticky block (VM-1625): re-attach when the layout switches.
  }, [phone]);
  return ref;
}

/** Pin / unpin the project in the sidebar (task 539); archived and trashed projects cannot be pinned. */
function PinButton({ project }: { project: Project }) {
  const pins = usePins();
  if (project.status !== 'active' && project.status !== 'paused' && project.status !== 'done') return null;
  const pinned = pins.isPinned(project.id);
  const label = pinned ? 'Unpin project' : 'Pin project';
  return (
    <button
      type="button"
      aria-label={label}
      aria-pressed={pinned}
      title={pinned ? 'Unpin from the sidebar' : 'Pin to the sidebar'}
      onClick={() => pins.toggle(project.id)}
      className={`flex size-8 shrink-0 items-center justify-center rounded-md hover:bg-s2 hover:text-tx max-md:size-11 ${
        pinned ? 'text-ac' : 'text-tx3'
      }`}
    >
      <Pin size={14} fill={pinned ? 'currentColor' : 'none'} aria-hidden="true" />
    </button>
  );
}

function RenameForm({
  project,
  onDone,
  onSaved,
}: {
  project: Project;
  onDone: () => void;
  onSaved: (p: Project) => void;
}) {
  const [name, setName] = useState(project.name);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => input.current?.select(), []);
  const save = useMutation({
    mutationFn: (n: string) =>
      api.ops.updateProject({ params: { id: project.id }, body: { name: n } }, { ifVersion: project.version }),
    onSuccess: (p) => {
      onSaved(p);
      onDone();
    },
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const n = name.trim();
    if (!n || n === project.name) onDone();
    else save.mutate(n);
  };
  return (
    <form onSubmit={submit} className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
      <label htmlFor="rename-project" className="sr-only">
        Project name
      </label>
      <input
        id="rename-project"
        ref={input}
        value={name}
        maxLength={TEXT_LIMITS.name}
        onChange={(e) => setName(e.target.value)}
        onKeyDown={(e) => e.key === 'Escape' && onDone()}
        // A failed save marks the field and is announced (VM-2055).
        aria-invalid={save.error ? true : undefined}
        aria-describedby={save.error ? 'rename-project-err' : undefined}
        className="h-9 min-w-0 flex-1 rounded-md border border-bd bg-s1 px-3 text-[15px] font-semibold text-tx aria-[invalid=true]:border-red"
      />
      <button
        type="submit"
        disabled={save.isPending}
        className="h-9 rounded-md bg-ac px-3 text-[13px] font-semibold text-ac-tx hover:bg-ac2 disabled:opacity-50"
      >
        Save
      </button>
      <button type="button" onClick={onDone} className="h-9 rounded-md px-2 text-[13px] text-tx2 hover:bg-s2">
        Cancel
      </button>
      {save.error ? (
        <p id="rename-project-err" role="alert" className="w-full text-[13px] text-red">
          {errorMessage(save.error)}
        </p>
      ) : null}
    </form>
  );
}

/**
 * "Promote to product…" (task 331, SPEC §17.34): one way — the project gets the backlog and the autonomous loop. `menu`: simple mode's header (VM-2204) — a rare, one-way action behind a
 * "⋯" menu as "Turn into a software project…"; its dialog says the same (VM-2509).
 */
function PromoteButton({
  project,
  onDone,
  menu = false,
}: {
  project: Project;
  onDone: (p: Project) => void;
  menu?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const closeMenu = () => setMenuOpen(false);
  useDismiss(menuOpen, closeMenu, root);
  // The header stays while the project's tabs change under it (VM-2713).
  const { pathname } = useLocation();
  useEffect(closeMenu, [pathname]);
  const promote = useMutation({
    mutationFn: () => api.ops.promoteProject({ params: { id: project.id } }),
    onSuccess: (p) => {
      setOpen(false);
      onDone(p);
    },
  });
  const show = () => {
    openClean(promote);
    setOpen(true);
  };
  return (
    <>
      {menu ? (
        <div
          ref={root}
          className="relative"
          // Tab out of the button or the menu; a click beside them is `useDismiss`.
          onBlur={(e) => {
            if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget)) closeMenu();
          }}
        >
          <button
            type="button"
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            aria-label="More actions"
            onClick={() => setMenuOpen((o) => !o)}
            className="inline-flex size-9 items-center justify-center rounded-md border border-bd text-tx2 hover:bg-s2 max-md:size-11"
          >
            <MoreHorizontal size={16} aria-hidden="true" />
          </button>
          {menuOpen ? (
            <div
              role="menu"
              className="absolute right-0 z-30 mt-1 w-60 rounded-lg border border-bd bg-s1 py-1 shadow-xl"
            >
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  closeMenu();
                  show();
                }}
                className="flex w-full items-center gap-2 px-3 py-2 text-start text-[13px] hover:bg-s2"
              >
                <ArrowUpRight size={14} aria-hidden="true" /> Turn into a software project…
              </button>
            </div>
          ) : null}
        </div>
      ) : (
        <button
          type="button"
          onClick={show}
          aria-label="Promote to product…"
          className="inline-flex h-9 items-center gap-1.5 rounded-md border border-bd px-3 text-[13px] text-tx hover:bg-s2 max-md:h-11"
        >
          <ArrowUpRight size={14} aria-hidden="true" /> <span className="max-md:hidden">Promote to product…</span>
          <span className="md:hidden">Promote…</span>
        </button>
      )}
      {open ? (
        <Dialog
          title={menu ? `Turn “${project.name}” into a software project?` : `Promote “${project.name}” to a product?`}
          onClose={() => setOpen(false)}
          actions={
            <>
              <Button onClick={() => setOpen(false)}>Cancel</Button>
              <Button kind="primary" disabled={promote.isPending} onClick={() => promote.mutate()}>
                {menu ? 'Turn into a software project' : 'Promote'}
              </Button>
            </>
          }
        >
          <p>
            It becomes a {menu ? 'software project' : 'product'}: milestones and the board drive it and the scheduler
            starts dev and test runs on its own. Files, chats, memory and runbooks stay. This cannot be undone.
          </p>
          {promote.error ? <ErrorLine className="mt-2">{errorMessage(promote.error)}</ErrorLine> : null}
        </Dialog>
      ) : null}
    </>
  );
}

/**
 * Pause with its dropdown (VM-945, the Run now split-button pattern): Pause now (no automatic run starts, VM-939) or
 * Pause after cycle (no new tasks; the work in flight is merged and tested, then the project pauses).
 */
function PauseButton({
  disabled,
  draining,
  onPause,
  onAfterCycle,
}: {
  disabled: boolean;
  draining: boolean;
  onPause: () => void;
  onAfterCycle: () => void;
}) {
  const [open, setOpen] = useState(false);
  const choices = pauseChoices(useKitMode() === 'simple', draining, 'header');
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => !box.current?.contains(e.target as globalThis.Node) && setOpen(false);
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', esc);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', esc);
    };
  }, [open]);
  useBackCloses(open, () => setOpen(false));
  const item = (label: string, hint: string, act: () => void, off = false) => (
    <button
      type="button"
      role="menuitem"
      disabled={off}
      onClick={() => {
        setOpen(false);
        act();
      }}
      className="flex w-full flex-col px-3 py-2 text-start hover:bg-s2 disabled:opacity-50 disabled:hover:bg-transparent"
    >
      <span className="text-[13px] font-semibold">{label}</span>
      <span className="text-[12px] text-tx3">{hint}</span>
    </button>
  );
  return (
    <div ref={box} className="relative">
      <button
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={disabled}
        title="Pause the project"
        onClick={() => setOpen((o) => !o)}
        className="inline-flex h-9 items-center gap-1.5 rounded-md border border-bd px-3 text-[13px] text-tx hover:bg-s2 disabled:opacity-50 max-md:h-11 max-md:gap-0.5 max-md:px-2.5"
      >
        <Pause size={14} aria-hidden="true" />
        <span className="max-md:sr-only">Pause</span>
        <ChevronDown size={14} aria-hidden="true" />
      </button>
      {open && (
        <div role="menu" className="absolute right-0 z-30 mt-1 w-56 rounded-lg border border-bd bg-s1 py-1 shadow-xl">
          {item(choices.now.label, choices.now.hint, onPause)}
          {item(choices.after.label, choices.after.hint, onAfterCycle, draining)}
        </div>
      )}
    </div>
  );
}

/**
 * "Run now ▾" split menu (DESIGN §4 SplitButton): one click per mode (auto, dev, test, merge, research, design; VM-956)
 * and "Start a run…" for the start dialog (task, node with its modes and memory, the owner's overcommit).
 */
function RunNowButton({
  disabled,
  reason,
  onRun,
  onChoose,
}: {
  disabled: boolean;
  /** Why it is disabled (VM-416), as its tooltip. */
  reason?: string | undefined;
  onRun: (mode: StartMode) => void;
  onChoose: () => void;
}) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  // Simple mode (VM-1779): no run modes, one button that starts what the scheduler would start (auto).
  const simple = useSimple();
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => !box.current?.contains(e.target as globalThis.Node) && setOpen(false);
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', esc);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', esc);
    };
  }, [open]);
  useBackCloses(open, () => setOpen(false));
  if (simple) {
    return (
      <button
        type="button"
        disabled={disabled}
        title={reason ?? 'Start the next piece of work now'}
        onClick={() => onRun('')}
        className="inline-flex h-9 w-full items-center justify-center gap-1.5 rounded-md bg-ac px-3 text-[13px] font-semibold whitespace-nowrap text-ac-tx hover:bg-ac2 disabled:opacity-50 max-md:h-11"
      >
        <Play size={14} />
        <span>
          Run<span className="max-md:sr-only"> now</span>
        </span>
      </button>
    );
  }
  return (
    <div ref={box} className="relative">
      <button
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={disabled}
        title={reason}
        onClick={() => setOpen((o) => !o)}
        className="inline-flex h-9 w-full items-center justify-center gap-1.5 rounded-md bg-ac px-3 text-[13px] font-semibold whitespace-nowrap text-ac-tx hover:bg-ac2 disabled:opacity-50 max-md:h-11"
      >
        <Play size={14} />
        <span>
          Run<span className="max-md:sr-only"> now</span>
        </span>
        <ChevronDown size={14} />
      </button>
      {open && (
        <div role="menu" className="absolute right-0 z-30 mt-1 w-56 rounded-lg border border-bd bg-s1 py-1 shadow-xl">
          {RUN_MODES.map((m) => (
            <button
              key={m.label}
              type="button"
              role="menuitem"
              onClick={() => {
                setOpen(false);
                onRun(m.mode);
              }}
              className="flex w-full flex-col px-3 py-2 text-start hover:bg-s2"
            >
              <span className="text-[13px] font-semibold">{m.label}</span>
              <span className="text-[12px] text-tx3">{m.hint}</span>
            </button>
          ))}
          <div role="separator" className="my-1 border-t border-bd" />
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setOpen(false);
              onChoose();
            }}
            className="flex w-full flex-col px-3 py-2 text-start hover:bg-s2"
          >
            <span className="text-[13px] font-semibold">{START_RUN_LABEL}</span>
            <span className="text-[12px] text-tx3">choose mode, task and node</span>
          </button>
        </div>
      )}
    </div>
  );
}

/** The project's pinned controller chat (tasks 76, 406) with its context limit (task 78). */
function ProjectControllerChat({ project }: { project: Project }) {
  const config = useProjectConfig(project.id);
  return (
    <ControllerChat
      draftKey={`controller:${project.id}`}
      queryKey={['projects', project.id, 'controller']}
      load={async () => {
        // A project without a controller session is the normal empty state: ask the run list first, so the browser
        // does not log a failed 404 request for it (task 526).
        if (!(await hasControllerSession(project.id))) return null;
        return (await api.ops.getProjectController({ params: { id: project.id } })) as Run;
      }}
      send={async (text, attachments) =>
        (await api.ops.sayProjectController({
          params: { id: project.id },
          body: { text, ...(attachments.length ? { attachments } : {}) },
        })) as Run
      }
      loadPending={async () =>
        (await api.ops.getProjectControllerPending({ params: { id: project.id } })) as ControllerPendingList
      }
      refresh={async () => (await api.ops.refreshProjectController({ params: { id: project.id } })) as Run}
      compact={async (instructions) =>
        (await api.ops.compactProjectController({
          params: { id: project.id },
          body: instructions ? { instructions } : {},
        })) as Run
      }
      refreshConfig={refreshAfter(config.data)}
      nextModel={controllerModel(config.data)}
      scope={`controller:${project.slug}`}
      confirmActor={`controller:${project.id}`}
      history
      projectId={project.id}
      placeholder="Message the controller"
      intro={
        <>
          <p className="font-[650] text-tx">Project controller</p>
          {/* Wraps anywhere: a long name or slug ran past the card on phones (VM-1028). */}
          <p className="mt-1 max-w-[72ch] [overflow-wrap:anywhere]">
            It plans milestones and tasks, keeps the backlog healthy, answers inbox items with you and changes the
            project&apos;s settings — ask it anything about {project.name}.
            <ExpertOnly>
              {' '}
              From a terminal:{' '}
              <code className="font-mono text-[12px] text-tx">vibem controller say &quot;…&quot; -p</code>{' '}
              {/* The slug may wrap (VM-2104): a long one ran past the panel at 390 px. */}
              <code data-wrap className="font-mono text-[12px] text-tx">
                {project.slug}
              </code>
              .
            </ExpertOnly>
          </p>
        </>
      }
    />
  );
}

/**
 * A "draft" dot on the Controller / Chat tab while an unsent message waits there (task VM-83); a product's Controller
 * tab also lists its chats (VM-1444), so their drafts count there.
 */
function TabDraftDot({ project, path }: { project: Pick<Project, 'id' | 'kind'>; path: 'controller' | 'chats' }) {
  const controller = useHasDraft(`controller:${project.id}`);
  const chats = useHasDraft(`chat:${project.id}:`);
  const has = path === 'chats' ? chats : controller || (project.kind !== 'workshop' && chats);
  return has ? <span className={DRAFT_DOT_CLASS} title="Unsent draft" aria-label="(unsent draft)" /> : null;
}

/**
 * The work cycle pill of the project header (task VM-1607): the filling cycle's number and fill (`cycle 4 · 3/10`),
 * blue while a test pass verifies an earlier one; its title spells out both. Nothing before the first cycle.
 */
function CyclePill({ projectId }: { projectId: string }) {
  const cycles = useQuery({
    queryKey: ['cycle', projectId],
    queryFn: () => api.ops.getProjectCycle({ params: { id: projectId } }),
    refetchInterval: 30_000,
  });
  const c = cycles.data;
  const shown = c?.filling ?? c?.testing ?? null;
  if (!c || !shown) return null;
  const describe = (v: NonNullable<typeof shown>) =>
    `cycle ${v.seq} ${v.state}: ${v.tasks.total}${v.size > 0 ? ` of ${v.size}` : ''} tasks (${v.tasks.in_progress} in progress, ` +
    `${v.tasks.review} in review, ${v.tasks.verified} verified)${v.closed_by ? `, closed early: ${v.closed_by}` : ''}`;
  const title = [c.filling, c.testing]
    .filter((v) => v !== null)
    .map((v) => describe(v))
    .join('\n');
  const testing = c.testing?.state === 'testing';
  return (
    <span title={title} data-testid="cycle-pill">
      <Pill tone={testing ? 'blue' : 'gray'} mono>
        cycle {shown.seq} · {shown.tasks.total}
        {shown.size > 0 ? `/${shown.size}` : ''}
        {testing && c.filling ? ` · cycle ${c.testing!.seq} testing` : testing ? ' testing' : ''}
      </Pill>
    </span>
  );
}

/**
 * The project's persistent "full access" badge (decision 67, task VM-36) while its effective `full_access` is on. Shares
 * the effective project config query of the other project views.
 */
function ProjectFullAccess({ projectId }: { projectId: string }) {
  const config = useQuery({
    queryKey: ['config', 'project', projectId, 'effective'],
    queryFn: async () =>
      (
        (await api.ops.getProjectConfig({ params: { id: projectId }, query: { effective: true } as never })) as {
          effective?: { full_access?: boolean };
        }
      ).effective ?? null,
    staleTime: 60_000,
  });
  return (config.data as { full_access?: boolean } | null)?.full_access ? <FullAccessPill what="project" /> : null;
}
