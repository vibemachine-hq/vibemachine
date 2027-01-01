/**
 * Project · Board (task 63, DESIGN §5 `Board`): toolbar (Kanban / List, milestone, source, label, mode, search,
 * + Task, board settings), a list view, the task drawer (`?task=KEY`) and the create / edit dialog. Filters and the
 * open task live in the URL; column set, density and collapsed columns in localStorage.
 *
 * Kanban (task 535): To do (ready, then backlog below a divider) · In progress (+ blocked / waiting as badges) ·
 * Review (+ verified) · Done (latest N); or the Classic set (one column per status). Columns share the width (no
 * horizontal scroll), scroll on their own and collapse; phones show one column with a switcher. Moving a card — drag
 * (pointer, long-press on touch), Alt+Arrow or "Move to…" — runs the one status action that gets it there; illegal
 * moves are refused before any request, with the reason shown.
 */
import { nodeDownText } from '../../ui/nodeDown.js';
import { GlossaryTerm } from '../../ui/Glossary.js';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  InboxItem,
  LaneView,
  MilestoneView,
  Project,
  Run,
  SchedulerStatus,
  Task,
  TaskAction,
  TaskStatus,
} from '@vibem/shared';
import {
  ChevronDown,
  ChevronsLeft,
  ChevronsRight,
  Clock,
  EllipsisVertical,
  Filter,
  TriangleAlert,
  Inbox,
  Paperclip,
  PanelRight,
  Play,
  Plus,
  Search,
  SlidersHorizontal,
  X,
} from 'lucide-react';
import {
  createContext,
  useContext,
  useDeferredValue,
  useEffect,
  useMemo,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import { Link, useParams } from 'react-router';
import { EntityLink } from '../../ui/EntityLink.js';
import { SourceTag } from './SourceTag.js';
import { ROW, RowButton, rowProps } from '../../ui/rowlink.js';
import { api, errorMessage } from '../../lib/api.js';
import { usePointerDrag, type DropHit } from '../../ui/dnd.js';
import { ago, plural } from '../../ui/format.js';
import { SortCell, statusRank, useTableSort } from '../../ui/sort.js';
import { runProfileSet } from '@vibem/shared';
import { RunProfileBadge } from '../../ui/RunProfile.js';
import {
  Card,
  Chip,
  EmptyState,
  LoadError,
  Pill,
  QueryRefreshError,
  StatusPill,
  statusTone,
  toneVar,
} from '../../ui/kit.js';
import { BoardSkeleton, Skeleton } from '../../ui/Skeleton.js';
import { useFillHeight } from '../../ui/fill.js';
import { SHEET_LABEL, SHEET_ROW, SHEET_ROW_ON, Sheet } from '../../ui/Sheet.js';
import { LANDSCAPE_QUERY, PHONE_QUERY, useMediaQuery } from '../../ui/media.js';
import { TAB_BAR_PX } from '../../ui/phoneBars.js';
import { useProjectMap } from '../../ui/projects.js';
import { useSchedulerStatus } from '../../ui/scheduler.js';
import { Button, Segmented } from '../controls.js';
import { lazyPage } from '../../ui/lazyPage.js';
import { AttachmentCounts, useTaskAttachmentCounts } from './TaskAttachments.js';
import { CostMark, TaskCostIndex, useTaskCostIndex } from './TaskCost.js';
import { shortRun } from '../runs/model.js';
import { inTrash } from '../ProjectTrash.js';
import { TaskFormDialog } from './TaskForm.js';
import { FollowupNote, Followups, useFollowups } from './Later.js';
import {
  heldIndex,
  runPath,
  START_RUN_LABEL,
  startOffer,
  StartedNote,
  StartRunContext,
  StartRunDialog,
} from './StartRun.js';
import {
  LaneBadge,
  LaneContext,
  liveRunIndex,
  LiveRuns,
  type LiveRun,
  LanesPanel,
  laneIndex,
  RunsByLane,
  SwimlaneBoard,
  useLanes,
  useMaxLanes,
  useProjectRuns,
} from './Lanes.js';
import {
  activeFilters,
  boardFilterFields,
  PRIORITY_WORDS,
  allLabels,
  allCycles,
  boardColumns,
  clearedFilters,
  columnOfStatus,
  cardMeta,
  heldByIndex,
  columnViews,
  DEFAULT_PREFS,
  DONE_DAYS,
  doneSince,
  dropFor,
  isFiltered,
  matchesFilter,
  needsOlder,
  moveTargets,
  landingIndex,
  actOnTask,
  moveTask,
  neighbourZone,
  ownerWaits,
  parseFilter,
  parsePrefs,
  phoneColumn,
  phoneGroups,
  PHONE_DONE_FIRST,
  type PhoneDone,
  PREFS_KEY,
  priorityTone,
  SOURCE_KINDS,
  sourceLabel,
  STATUS_LABEL,
  TASK_MODES,
  TASK_TYPES,
  taskFlags,
  type Flag,
  toggleCollapsed,
  upsert,
  waitingAge,
  zonesOf,
  type BoardFilter,
  type BoardPrefs,
  type ColumnSet,
  type ColumnView,
  type Density,
  type OwnerWait,
  type Zone,
} from './model.js';
import { boardKey, inFirstLoad, setBoardTasks, type BoardData, type BoardTask } from './boardData.js';
import { useBoardTasks, useTaskSearch } from './useBoard.js';
import { useLiveSearchParams } from '../../ui/searchParams.js';
import { plainTerm } from '../../ui/simple.js';
import { useSimple } from '../../ui/uiMode.js';
import { rovingTabIndex } from '../../ui/ariaKeys.js';
import { useDismiss } from '../../ui/useDismiss.js';
import { useLongPress } from '../../ui/longPress.js';
import { useMe } from '../../auth/AuthGate.js';
import { checkState } from '../inbox/bulk.js';
import { bulkRefusal, rangeIds, stillShown, type Outcome } from './bulkTasks.js';
import { TaskBulkBar, useBulkStep } from './TaskBulkBar.js';
import { useRunNames } from '../runs/runNames.js';
import { milestonesQuery } from '../milestones/milestonesQuery.js';
import { SelectBox } from '../inbox/SelectBox.js';

const TaskDrawer = lazyPage(() => import('./TaskDrawer.js').then((m) => m.TaskDrawer), { fallback: null });
const NotePrompt = lazyPage(() => import('./TaskDrawer.js').then((m) => m.NotePrompt), { fallback: null });

export type BoardView = 'kanban' | 'list' | 'lanes';

/**
 * The Board tab's views (VM-1440, design VM-1426): Kanban and List here; Lanes and Milestones are the project page's
 * Board views (today's Lanes and Milestones pages until VM-1442 / VM-1443), reached through the same switch.
 */
export const BOARD_VIEWS = ['kanban', 'list', 'lanes', 'milestones'] as const;
export type BoardTabView = (typeof BOARD_VIEWS)[number];
export const BOARD_VIEW_LABELS: Record<BoardTabView, string> = {
  kanban: 'Kanban',
  list: 'List',
  lanes: 'Lanes',
  milestones: 'Milestones',
};

/**
 * The views a mode offers (VM-1779): simple mode leaves out Lanes and Milestones (expert concepts, VM-2199) unless it
 * is the view open now (a link to `?view=lanes` / `?view=milestones` still works).
 */
export function boardViews(simple: boolean, current?: BoardTabView): readonly BoardTabView[] {
  return simple ? BOARD_VIEWS.filter((v) => (v !== 'lanes' && v !== 'milestones') || v === current) : BOARD_VIEWS;
}

/** {@link boardViews} for the current interface mode. */
export function useBoardViews(current?: BoardTabView): readonly BoardTabView[] {
  return boardViews(useSimple(), current);
}

export function useMilestones(projectId: string) {
  return useQuery(milestonesQuery(projectId));
}

/** Task type → why no node runs its mode (task VM-770): ready cards of those types say so, with a link to the nodes. */
const ModeNowhere = createContext<ReadonlyMap<string, string>>(new Map());

/** `design` → "no node runs design tasks" for the project's side modes no node allows (`GET /scheduler`, VM-770). */
export function modeNowhereIndex(status: SchedulerStatus | undefined, projectId: string): Map<string, string> {
  const out = new Map<string, string>();
  const entry = status?.projects.find((p) => p.project_id === projectId);
  for (const slot of entry?.side ?? []) {
    for (const type of slot.nowhere?.types ?? []) out.set(type, `no node runs ${slot.mode} tasks`);
  }
  return out;
}

/** Task id → how many dependencies still hold it (VM-2606). */
const HeldBy = createContext<ReadonlyMap<string, number>>(new Map());

/** Task id → its wait for the owner (task VM-339): cards tinted, with the note line and the inbox item's link. */
const OwnerWaits = createContext<ReadonlyMap<string, OwnerWait>>(new Map());

/** The project's open inbox items (live events refresh `['inbox', …]`): which waiting tasks wait for the owner. */
function useOwnerWaits(projectId: string, tasks: readonly BoardTask[]): ReadonlyMap<string, OwnerWait> {
  const waiting = tasks.some((t) => t.status === 'waiting' && t.waiting_on);
  const q = useQuery({
    queryKey: ['inbox', 'board-waits', projectId],
    queryFn: async () =>
      (
        (await api.ops.listInbox({ query: { project: projectId, status: 'open', limit: 500 } as never })) as {
          items: InboxItem[];
        }
      ).items,
    enabled: waiting,
  });
  return ownerWaits(tasks, waiting ? (q.data ?? []) : []);
}

/** Move a task with an optimistic update of the board cache (rolled back on error). */
/** What a screen reader hears after a card moved (VM-2057). */
export function movedText(key: string, column: string): string {
  return `${key} moved to ${column}`;
}

export function useMoveTask(projectId: string) {
  const client = useQueryClient();
  return useMutation({
    /** `action`: the one the owner confirmed, whatever the task's status is by now; else the one that leads to `to`. */
    mutationFn: ({
      task,
      to,
      note,
      action,
    }: {
      task: BoardTask;
      to: TaskStatus;
      note?: string;
      action?: TaskAction;
    }) => (action ? actOnTask(task, action, note) : moveTask(task, to, note)),
    onMutate: async ({ task, to }) => {
      await client.cancelQueries({ queryKey: boardKey(projectId) });
      const before = client.getQueryData<BoardData>(boardKey(projectId));
      setBoardTasks(client, projectId, (l) => upsert(l, { ...task, status: to }));
      return { before };
    },
    onError: (_e, _v, ctx) => {
      if (ctx?.before) client.setQueryData(boardKey(projectId), ctx.before);
    },
    onSuccess: (t) => setBoardTasks(client, projectId, (l) => upsert(l, t)),
    onSettled: () => void client.invalidateQueries({ queryKey: ['tasks'] }),
  });
}

/**
 * Column set, density and collapsed columns, remembered in localStorage (`vm-board`). A change names only its own
 * fields, so what simple mode shows instead of the stored choice is never saved over it (VM-2503).
 */
function useBoardPrefs(): [BoardPrefs, (change: Partial<BoardPrefs>) => void] {
  const [prefs, setPrefs] = useState(() => parsePrefs(globalThis.localStorage?.getItem(PREFS_KEY)));
  const save = (change: Partial<BoardPrefs>) => {
    const p = { ...prefs, ...change };
    setPrefs(p);
    try {
      globalThis.localStorage?.setItem(PREFS_KEY, JSON.stringify(p));
    } catch {
      // Storage full or disabled: the setting lasts for this visit.
    }
  };
  return [prefs, save];
}

export function BoardPage({
  project,
  lanesBar,
  lanesFooter,
}: {
  project: Project;
  /** Board › Lanes: the lane controls (+ Lane, max dev runs) in place of the lanes chip (VM-1442). */
  lanesBar?: ReactNode;
  /** Board › Lanes: under the swimlanes, the closed lanes folded to one line (VM-1458). */
  lanesFooter?: ReactNode;
}) {
  const [params, setParams] = useLiveSearchParams();
  const lanes = useLanes(project.id);
  const simple = useSimple();
  const maxLanes = useMaxLanes(project.id);
  const runs = useProjectRuns(project.id);
  const runNames = useRunNames();
  const openLanes = lanes.data ?? [];
  const rawView = params.get('view');
  // The swimlane view (task 476) exists while lanes are open.
  const view: BoardView =
    rawView === 'list' ? 'list' : rawView === 'lanes' && openLanes.length > 0 ? 'lanes' : 'kanban';
  const filter = parseFilter(params);
  const openKey = params.get('task');
  const [form, setForm] = useState<{ task: Task | null } | null>(null);
  const [pending, setPending] = useState<{ task: BoardTask; to: TaskStatus; label: string; action: TaskAction } | null>(
    null,
  );
  // A finished move, for screen readers (VM-2057): 'SHO-2 moved to In progress' in a polite live region; refusals and
  // failures already show (and are announced) as alerts.
  const [moved, setMoved] = useState('');
  // The open lane of the Lanes panel, kept across the switch between phone and desktop layout (VM-3166).
  const [selectedLane, setSelectedLane] = useState<string | null>(null);
  useEffect(() => {
    if (!moved) return;
    const t = setTimeout(() => setMoved(''), 6000);
    return () => clearTimeout(t);
  }, [moved]);
  // Start run from a card's ⋮ menu (task VM-499): the confirm dialog, then a note with the new run's link.
  const [startFor, setStartFor] = useState<BoardTask | null>(null);
  const [started, setStarted] = useState<Run | null>(null);
  useEffect(() => {
    if (!started) return;
    const t = setTimeout(() => setStarted(null), 10_000);
    return () => clearTimeout(t);
  }, [started]);
  // The first load has the open tasks and the newest closed ones; what else is on the screen may need the older ones too.
  const [olderAsked, setOlderAsked] = useState(false);
  const [listOlder, setListOlder] = useState(false);
  const filtered = needsOlder(filter);
  const askOlder = () => setOlderAsked(true);
  const tasks = useBoardTasks(project.id, {
    older: olderAsked || listOlder || filtered || form !== null || view === 'lanes',
  });
  const search = useTaskSearch(project.id, filter.q);
  const milestones = useMilestones(project.id);
  const move = useMoveTask(project.id);
  // The move of the note dialog (`pending`): its error shows there, and the dialog closes once it went through (VM-2721).
  const noted = useMoveTask(project.id);
  const moveError = move.error ?? (pending ? null : noted.error);
  const projects = useProjectMap();

  const set = (key: string, value: string | null) => {
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (value === null || value === '') next.delete(key);
        else next.set(key, value);
        return next;
      },
      { replace: key !== 'task' },
    );
  };
  // `?new=1` (command palette "Create task in …", task 385) opens the new-task form once.
  const wantsNew = params.get('new') === '1';
  // A project in the trash takes no new tasks (VM-2600); the line above the tabs says so.
  const trashed = inTrash(project);
  useEffect(() => {
    if (!wantsNew) return;
    if (!trashed) setForm({ task: null });
    set('new', null);
    // `set` is recreated every render; the effect only reacts to the flag.
  }, [wantsNew]);
  const all = tasks.data ?? [];
  const board = tasks.board;
  const older = board?.older ?? { done: 0, cancelled: 0 };
  const notLoaded = older.done + (filter.showCancelled ? older.cancelled : 0);
  const matching = all.filter((t) => matchesFilter(t, filter, search.ids));
  // Older closed tasks another view asked for do not join the list by themselves.
  const cut = view === 'list' && !filtered && !listOlder ? (board?.closedSince ?? null) : null;
  const shown = matching.filter((t) => inFirstLoad(t, cut));
  // Something on the screen waits for older tasks: what is there may not be all of it.
  const partial = tasks.loadingOlder || search.pending;
  // Nothing to search, filter or count yet (VM-2742): the view switch and the message with its + Task are enough. A
  // filter a link brought keeps the toolbar, so it can be cleared.
  const bare =
    all.length + older.done + older.cancelled === 0 &&
    tasks.data !== undefined &&
    !filter.q &&
    activeFilters(filter, new Map()).length === 0;
  const onNew = trashed ? null : () => setForm({ task: null });
  const open = openKey ? all.find((t) => t.key === openKey || t.id === openKey) : undefined;
  const ms = [...(milestones.data ?? [])].sort((a, b) => a.order - b.order);
  const msKey = new Map(ms.map((m) => [m.id, m.key]));
  const projectName = (id: string) => projects.get(id)?.slug;

  const [storedPrefs, setPrefs] = useBoardPrefs();
  // Simple mode has no Board settings (VM-2199): the default column set and density, whatever expert mode chose.
  const prefs: BoardPrefs = simple
    ? { ...storedPrefs, columns: DEFAULT_PREFS.columns, density: DEFAULT_PREFS.density }
    : storedPrefs;
  // An illegal move is refused before any request; the reason stays visible for a few seconds.
  const [refusal, setRefusal] = useState<string | null>(null);
  useEffect(() => {
    if (!refusal) return;
    const t = setTimeout(() => setRefusal(null), 6000);
    return () => clearTimeout(t);
  }, [refusal]);
  const attachmentCounts = useTaskAttachmentCounts(project.id);
  const taskCosts = useTaskCostIndex(project.id);
  const waits = useOwnerWaits(project.id, all);
  const followups = useFollowups(project.id);
  const scheduler = useSchedulerStatus();
  const nowhere = modeNowhereIndex(scheduler.data, project.id);
  const heldBy = useMemo(() => heldByIndex(tasks.data ?? []), [tasks.data]);
  const drop = (task: BoardTask, zone: Zone) => {
    const m = dropFor(task, zone);
    if (m === null) return;
    if (!m.ok) {
      setRefusal(`${task.key}: ${m.reason}`);
      return;
    }
    setRefusal(null);
    noted.reset();
    if (m.note) {
      if (!move.isPending) move.reset();
      setPending({ task, to: zone.target, label: zone.label, action: m.action });
      return;
    }
    setMoved('');
    move.mutate({ task, to: zone.target }, { onSuccess: () => setMoved(movedText(task.key, zone.label)) });
  };
  const moveWithNote = ({ task, to, label, action }: NonNullable<typeof pending>, note: string) => {
    setMoved('');
    noted.mutate(
      // The task as the board has it now: after a stale version the next press goes through.
      { task: all.find((t) => t.id === task.id) ?? task, to, note, action },
      {
        onSuccess: () => {
          setPending(null);
          setMoved(movedText(task.key, label));
        },
      },
    );
  };

  const clearFilters = () => setParams((prev) => clearedFilters(prev), { replace: true });
  const isPhone = useMediaQuery(PHONE_QUERY);
  // Phones in landscape (VM-1634): the phone's toolbar rules, the columns side by side.
  const landscape = useMediaQuery(LANDSCAPE_QUERY);
  const short = isPhone || landscape;
  const startRun = { project, held: heldIndex(runs.data), start: (t: BoardTask) => setStartFor(t) };
  const liveRuns = liveRunIndex(runs.data ?? [], runNames.node, runNames.nodeDown);

  return (
    <LaneContext.Provider value={laneIndex(openLanes)}>
      <LiveRuns.Provider value={liveRuns}>
        <OwnerWaits.Provider value={waits}>
          <Followups.Provider value={followups}>
            <HeldBy.Provider value={heldBy}>
              <ModeNowhere.Provider value={nowhere}>
                <AttachmentCounts.Provider value={attachmentCounts}>
                  <TaskCostIndex.Provider value={taskCosts}>
                    <StartRunContext.Provider value={startRun}>
                      <div className="flex flex-col gap-3 land:gap-2 max-md:gap-2">
                        <Toolbar
                          lanes={
                            view === 'lanes' || simple ? null : (
                              <LanesPanel
                                project={project}
                                lanes={openLanes}
                                maxLanes={maxLanes}
                                runs={runs.data ?? []}
                                tasks={all}
                                selectedKey={selectedLane}
                                setSelectedKey={setSelectedLane}
                              />
                            )
                          }
                          viewExtra={view === 'lanes' ? lanesBar : null}
                          view={view}
                          filter={filter}
                          set={set}
                          clear={clearFilters}
                          milestones={ms}
                          labels={allLabels(all)}
                          cycles={allCycles(all)}
                          known={tasks.data !== undefined}
                          count={matching.length + (isFiltered(filter) ? 0 : notLoaded)}
                          total={all.filter((t) => filter.showCancelled || t.status !== 'cancelled').length + notLoaded}
                          stuck={all.filter((t) => t.status === 'blocked' || t.status === 'waiting').length}
                          prefs={prefs}
                          setPrefs={setPrefs}
                          onNew={onNew}
                          bare={bare}
                          onFilters={askOlder}
                        />
                        {view === 'lanes' ? (
                          // Board › Lanes has its lane controls on top (VM-1442), then the filter chips.
                          <>
                            {/* Phones keep the lane controls in the View sheet (VM-1633). */}
                            {short ? null : lanesBar}
                            <div className="flex flex-wrap items-center gap-2 empty:hidden">
                              <FilterChips filter={filter} msKey={msKey} set={set} clear={clearFilters} />
                            </div>
                          </>
                        ) : short ? (
                          // Phones (VM-1628): the lanes strip is in the Filters sheet; filters that are on stay as chips.
                          <div
                            className="flex flex-wrap items-center gap-2 empty:hidden"
                            data-testid="board-filter-chips"
                          >
                            <FilterChips filter={filter} msKey={msKey} set={set} clear={clearFilters} />
                          </div>
                        ) : simple || bare ? (
                          // Simple mode (VM-1779): no lanes strip, only the filters that are on.
                          <div
                            className="flex flex-wrap items-center gap-2 empty:hidden"
                            data-testid="board-filter-chips"
                          >
                            <FilterChips filter={filter} msKey={msKey} set={set} clear={clearFilters} />
                          </div>
                        ) : (
                          <LanesPanel
                            project={project}
                            lanes={openLanes}
                            maxLanes={maxLanes}
                            runs={runs.data ?? []}
                            tasks={all}
                            selectedKey={selectedLane}
                            setSelectedKey={setSelectedLane}
                            chips={<FilterChips filter={filter} msKey={msKey} set={set} clear={clearFilters} />}
                          />
                        )}
                        {refusal ? (
                          <p role="alert" className="text-[13px] text-red">
                            {refusal}
                          </p>
                        ) : moveError ? (
                          <p role="alert" className="text-[13px] text-red">
                            {errorMessage(moveError)}
                          </p>
                        ) : null}
                        <p role="status" aria-live="polite" className="sr-only" data-testid="board-moved">
                          {moved}
                        </p>
                        {started ? <StartedNote project={project} run={started} /> : null}
                        <QueryRefreshError what="the tasks" q={tasks} />
                        {tasks.olderError || search.error ? (
                          <LoadError
                            what={tasks.olderError ? 'the older tasks' : 'the search results'}
                            error={tasks.olderError ?? search.error}
                            onRetry={tasks.olderError ? tasks.retryOlder : search.retry}
                          />
                        ) : partial ? (
                          <p role="status" className="text-[12px] text-tx3" data-testid="board-older">
                            {search.pending ? 'Searching all tasks…' : 'Loading older tasks…'}
                          </p>
                        ) : null}
                        {tasks.error && !tasks.data ? (
                          <LoadError
                            what="the tasks"
                            error={tasks.error}
                            retrying={tasks.isFetching}
                            onRetry={() => void tasks.refetch()}
                          />
                        ) : tasks.isPending ? (
                          view === 'list' ? (
                            <Skeleton cards={[6]} />
                          ) : (
                            <BoardSkeleton />
                          )
                        ) : all.length + notLoaded === 0 && view !== 'list' ? (
                          <NoTasksYet onNew={onNew} inMessage={bare} />
                        ) : view === 'lanes' ? (
                          <>
                            {shown.length === 0 && partial ? null : shown.length === 0 ? (
                              <EmptyState title="No task matches">Try other filters.</EmptyState>
                            ) : (
                              <SwimlaneBoard
                                project={project}
                                lanes={openLanes}
                                tasks={shown}
                                allTasks={all}
                                runs={runs.data ?? []}
                                renderCard={(t, flags) => (
                                  <TaskCard
                                    task={t}
                                    msKey={msKey}
                                    projectName={projectName}
                                    density="compact"
                                    flags={flags}
                                    onOpen={() => set('task', t.key)}
                                  />
                                )}
                                only={params.get('lane')}
                                allHref={(() => {
                                  const p = new URLSearchParams(params);
                                  p.delete('lane');
                                  return `?${p.toString()}`;
                                })()}
                                settingsHref={(l) => {
                                  const p = new URLSearchParams(params);
                                  p.set('lane_settings', l.key);
                                  return `?${p.toString()}`;
                                }}
                                taskHref={(key) => {
                                  const p = new URLSearchParams(params);
                                  p.set('task', key);
                                  return `?${p.toString()}`;
                                }}
                              />
                            )}
                            {lanesFooter}
                            <RunsByLane project={project} lanes={openLanes} runs={runs.data ?? []} tasks={all} />
                          </>
                        ) : view === 'kanban' ? (
                          <Kanban
                            tasks={shown}
                            filter={filter}
                            prefs={prefs}
                            setPrefs={setPrefs}
                            msKey={msKey}
                            projectName={projectName}
                            onOpen={(t) => set('task', t.key)}
                            onDrop={drop}
                            // Filtered, or once every older task is there, the time window alone decides.
                            older={isFiltered(filter) ? { done: 0, cancelled: 0 } : older}
                            closedSince={filtered ? null : (board?.closedSince ?? null)}
                            onOlder={askOlder}
                          />
                        ) : (
                          <TaskList
                            project={project}
                            tasks={shown}
                            milestones={ms}
                            labels={allLabels(all)}
                            lanes={openLanes}
                            msKey={msKey}
                            projectName={projectName}
                            onOpen={(t) => set('task', t.key)}
                            older={
                              isFiltered(filter) || filtered || listOlder
                                ? 0
                                : matching.length - shown.length + notLoaded
                            }
                            onOlder={() => setListOlder(true)}
                            onSelecting={askOlder}
                            empty={
                              partial ? null : all.length + notLoaded ? (
                                <EmptyState title="No task matches">Try other filters.</EmptyState>
                              ) : (
                                <NoTasksYet onNew={onNew} inMessage={bare} />
                              )
                            }
                          />
                        )}
                        {openKey ? (
                          <TaskDrawer
                            project={project}
                            taskRef={openKey}
                            listed={open}
                            all={all}
                            milestones={ms}
                            onClose={() => set('task', null)}
                            onOpen={(key) => set('task', key)}
                            onEdit={(t) => setForm({ task: t })}
                          />
                        ) : null}
                        {form ? (
                          <TaskFormDialog
                            project={project}
                            task={form.task}
                            all={all}
                            milestones={ms}
                            onClose={() => setForm(null)}
                            onSaved={(t) => {
                              setForm(null);
                              set('task', t.key);
                            }}
                          />
                        ) : null}
                        {startFor ? (
                          <StartRunDialog
                            project={project}
                            task={startFor}
                            onClose={() => setStartFor(null)}
                            onStarted={(r) => {
                              setStartFor(null);
                              setStarted(r);
                            }}
                          />
                        ) : null}
                        {pending ? (
                          <NotePrompt
                            task={pending.task}
                            action={pending.action}
                            busy={noted.isPending}
                            error={noted.error ? errorMessage(noted.error) : null}
                            onCancel={() => {
                              setPending(null);
                              if (!noted.isPending) noted.reset();
                            }}
                            onConfirm={(note) => moveWithNote(pending, note)}
                          />
                        ) : null}
                      </div>
                    </StartRunContext.Provider>
                  </TaskCostIndex.Provider>
                </AttachmentCounts.Provider>
              </ModeNowhere.Provider>
            </HeldBy.Provider>
          </Followups.Provider>
        </OwnerWaits.Provider>
      </LiveRuns.Provider>
    </LaneContext.Provider>
  );
}

/**
 * The board toolbar, one row (VM-1441): view switch · search · Filters (with the count of active ones) · task count ·
 * Board settings · + Task. The filter selects and toggles live in the Filters popover; the active ones show as
 * removable chips under the row (`FilterChips`). The search keeps 180 px (VM-2746): below 1280 px the count goes (the
 * columns show it), below 900 px Filters and View are icons, and a row still too narrow wraps. Phones: a full-width view switch, then search with icon buttons.
 */
function Toolbar({
  lanes,
  viewExtra,
  bare,
  view,
  filter,
  set,
  clear,
  milestones,
  labels,
  cycles = [],
  known,
  count,
  total,
  stuck,
  prefs,
  setPrefs,
  onNew,
  onFilters,
}: {
  view: BoardView;
  filter: BoardFilter;
  set: (key: string, value: string | null) => void;
  clear: () => void;
  milestones: MilestoneView[];
  labels: string[];
  /** Work cycles the project's tasks belong to, newest first (VM-1647). */
  cycles?: number[];
  /** The tasks loaded: else no count shows (VM-2087). */
  known: boolean;
  count: number;
  total: number;
  /** Blocked + waiting tasks (the chip's count). */
  stuck: number;
  prefs: BoardPrefs;
  setPrefs: (change: Partial<BoardPrefs>) => void;
  /** Null = no + Task (a project in the trash). */
  onNew: (() => void) | null;
  /** The lanes strip: in the Filters sheet on phones (VM-1628). */
  lanes: ReactNode;
  /** Board › Lanes' lane controls: in the View sheet on phones (VM-1633). */
  viewExtra?: ReactNode;
  /** A board without tasks (VM-2742): only the view switch. */
  bare: boolean;
  /** The Filters open: their labels and cycles come from every task, also the older ones. */
  onFilters: () => void;
}) {
  // No number before the tasks loaded (VM-2087): the list below says Loading… or why it failed.
  const countText = !known ? '' : count === total ? `${total} task${total === 1 ? '' : 's'}` : `${count} of ${total}`;
  const views = useBoardViews(view);
  const simple = useSimple();
  const isPhone = useMediaQuery(PHONE_QUERY);
  // Phones in landscape (VM-1634) get the same one row: the height is what is short there.
  const landscape = useMediaQuery(LANDSCAPE_QUERY);
  if (isPhone || landscape) {
    // One 40 px row on phones (design VM-1598 §2): View ▾ · search with the count · Filters · +.
    return (
      <div className="flex min-w-0 items-center gap-2" data-testid="board-toolbar">
        <ViewSheetButton view={view} set={set} prefs={prefs} setPrefs={setPrefs} extra={viewExtra} bare={bare} />
        {bare ? null : (
          <>
            <label className="relative flex min-w-0 flex-1 items-center">
              <Search size={14} className="pointer-events-none absolute left-2.5 text-tx3" aria-hidden="true" />
              <input
                type="search"
                aria-label="Search tasks"
                placeholder="Search"
                value={filter.q}
                onChange={(e) => set('q', e.target.value)}
                className="h-11 w-full rounded-md border border-bd bg-s1 pr-8 pl-8 text-[13px] text-tx placeholder:text-tx3"
              />
              {/* Keep the compact count visible; its title and screen-reader text explain the number. */}
              <span
                className="pointer-events-none absolute right-2.5 font-mono text-[12px] text-tx3"
                aria-hidden="true"
                title={countText}
              >
                {!known ? '' : count === total ? total : `${count}/${total}`}
              </span>
              <span className="sr-only">{countText}</span>
            </label>
            <FiltersButton
              filter={filter}
              set={set}
              clear={clear}
              milestones={milestones}
              labels={labels}
              cycles={cycles}
              stuck={stuck}
              onOpen={onFilters}
              extra={
                <>
                  {lanes ? <div className="flex min-w-0 flex-col gap-2 empty:hidden">{lanes}</div> : null}
                  {view === 'kanban' && !simple ? <ColumnSetting prefs={prefs} setPrefs={setPrefs} /> : null}
                </>
              }
            />
            {onNew ? (
              <button
                type="button"
                onClick={onNew}
                title="New task"
                aria-label="Task"
                className="inline-flex size-11 shrink-0 items-center justify-center rounded-md bg-ac text-ac-tx hover:bg-ac2"
              >
                <Plus size={16} aria-hidden="true" />
              </button>
            ) : null}
          </>
        )}
      </div>
    );
  }
  return (
    <div className="flex flex-wrap items-center gap-2" data-testid="board-toolbar">
      <div className="max-md:basis-full">
        <Segmented<BoardTabView>
          label="View"
          value={view}
          options={views}
          labels={BOARD_VIEW_LABELS}
          onChange={(v) => set('view', v === 'kanban' ? null : v)}
          fill
        />
      </div>
      {/* One group: it wraps as a whole, so no button ends up alone at the left of a second row. */}
      {bare ? null : (
        <div className="flex min-w-min flex-1 items-center gap-2">
          <label className="relative flex min-w-[180px] flex-[99_1_0%] items-center min-[900px]:max-w-[280px]">
            <Search size={14} className="pointer-events-none absolute left-2.5 text-tx3" aria-hidden="true" />
            <input
              type="search"
              aria-label="Search tasks"
              placeholder="Search key, title, text"
              value={filter.q}
              onChange={(e) => set('q', e.target.value)}
              className="h-8 w-full rounded-md border border-bd bg-s1 pr-2 pl-8 text-[12px] text-tx placeholder:text-tx3 max-md:h-10 max-md:pr-20"
            />
            {/* Phones: the count sits inside the search box, so the row keeps its icon buttons (VM-424, VM-1441). */}
            <span className="pointer-events-none absolute right-2.5 text-[12px] text-tx3 md:hidden" aria-hidden="true">
              {countText}
            </span>
          </label>
          <FiltersButton
            filter={filter}
            set={set}
            clear={clear}
            milestones={milestones}
            labels={labels}
            cycles={cycles}
            stuck={stuck}
            onOpen={onFilters}
          />
          <span className="text-[12px] whitespace-nowrap text-tx3 max-xl:sr-only">{countText}</span>
          <span className="grow max-[900px]:hidden" />
          {view === 'kanban' && !simple ? <BoardSettings prefs={prefs} setPrefs={setPrefs} /> : null}
          {onNew ? (
            <button
              type="button"
              onClick={onNew}
              title="New task"
              className="inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-md bg-ac px-3 text-[13px] font-semibold text-ac-tx hover:bg-ac2 max-md:size-10 max-md:px-0"
            >
              <Plus size={14} aria-hidden="true" />
              <span className="max-md:sr-only">Task</span>
            </button>
          ) : null}
        </div>
      )}
    </div>
  );
}

/** Filters: a button with the active count and a popover with every filter of the board (a sheet on phones). */
function FiltersButton({
  filter,
  set,
  clear,
  milestones,
  labels,
  cycles = [],
  stuck,
  extra,
  onOpen,
}: {
  filter: BoardFilter;
  set: (key: string, value: string | null) => void;
  clear: () => void;
  milestones: MilestoneView[];
  labels: string[];
  /** Work cycles the project's tasks belong to, newest first (VM-1647). */
  cycles?: number[];
  stuck: number;
  /** More of the board in the sheet on phones: the lanes strip and the column set (VM-1628). */
  extra?: ReactNode;
  onOpen: () => void;
}) {
  const [open, setOpen] = useState(false);
  const isPhone = useMediaQuery(PHONE_QUERY);
  const sheet = usePhoneSheetStyle(isPhone && open);
  const root = useRef<HTMLDivElement>(null);
  useDismiss(open, () => setOpen(false), root);
  const active = activeFilters(filter, new Map()).length;
  const simple = useSimple();
  return (
    <div ref={root} className="relative">
      <button
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls="board-filters"
        onClick={() => {
          if (!open) onOpen();
          setOpen(!open);
        }}
        title="Filters"
        className={`inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md border px-2.5 text-[12px] hover:bg-s2 max-[900px]:min-w-8 max-[900px]:justify-center max-[900px]:px-2 max-md:h-11 max-md:min-w-11 ${
          active ? 'border-ac text-tx' : 'border-bd text-tx2'
        }`}
      >
        <Filter size={14} aria-hidden="true" />
        <span className="max-[900px]:sr-only">Filters</span>
        {active ? <span className="font-mono text-tx3">{active}</span> : null}
      </button>
      {/* z-[45]: above the task drawer (z-40, VM-2097), which hid half of the filters while a task was open. */}
      {open ? (
        <div
          id="board-filters"
          role="dialog"
          aria-label="Filters"
          style={sheet}
          className={`z-[45] flex flex-col gap-3 rounded-lg border border-bd bg-s1 p-3 shadow-xl ${
            isPhone
              ? 'fixed inset-x-3 overflow-y-auto overscroll-contain'
              : 'absolute left-0 mt-1 w-72 max-xl:right-0 max-xl:left-auto'
          }`}
        >
          <FiltersPanel
            filter={filter}
            set={set}
            clear={clear}
            milestones={milestones}
            labels={labels}
            cycles={cycles}
            stuck={stuck}
            simple={simple}
          />
          {extra}
        </div>
      ) : null}
    </div>
  );
}

/** The Filters popover's body: every filter select and toggle of the board, then Clear filters. */
export function FiltersPanel({
  filter,
  set,
  clear,
  milestones,
  labels,
  cycles = [],
  stuck,
  simple = false,
}: {
  filter: BoardFilter;
  set: (key: string, value: string | null) => void;
  clear: () => void;
  milestones: MilestoneView[];
  labels: string[];
  /** Work cycles the project's tasks belong to, newest first (VM-1647). */
  cycles?: number[];
  stuck: number;
  /** Simple mode (VM-2214): status, priority, label and milestone only. */
  simple?: boolean;
}) {
  const fields = boardFilterFields(simple ? 'simple' : 'expert');
  const select = 'h-8 w-full min-w-0 rounded-md border border-bd bg-s1 px-2 text-[12px] text-tx max-md:h-10';
  const field = (label: ReactNode, control: ReactNode) => (
    <div className="flex flex-col gap-1">
      <span className="text-[11px] font-semibold tracking-wide text-tx3 uppercase" aria-hidden="true">
        {label}
      </span>
      {control}
    </div>
  );
  return (
    <>
      {field(
        'Milestone',
        <select
          aria-label="Milestone"
          value={filter.milestone ?? ''}
          onChange={(e) => set('milestone', e.target.value)}
          className={select}
        >
          <option value="">All milestones</option>
          {milestones.map((m) => (
            <option key={m.id} value={m.id}>
              {`${m.key} ${m.title}`}
            </option>
          ))}
          <option value="none">No milestone</option>
        </select>,
      )}
      {/* Work cycles (VM-1647): shown once a task belongs to one, or a cycle comes from the URL. */}
      {fields.has('cycle') && (cycles.length || filter.cycle !== null)
        ? field(
            <GlossaryTerm term="cycle">Cycle</GlossaryTerm>,
            <select
              aria-label="Cycle"
              value={filter.cycle ?? ''}
              onChange={(e) => set('cycle', e.target.value)}
              className={select}
            >
              <option value="">All cycles</option>
              {[...new Set([...cycles, ...(filter.cycle !== null ? [filter.cycle] : [])])]
                .sort((a, b) => b - a)
                .map((c) => (
                  <option key={c} value={String(c)}>
                    {`Cycle ${c}`}
                  </option>
                ))}
            </select>,
          )
        : null}
      <div className="grid grid-cols-2 gap-2">
        {fields.has('priority')
          ? field(
              'Priority',
              <select
                aria-label="Priority"
                value={filter.priority ?? ''}
                onChange={(e) => set('priority', e.target.value)}
                className={select}
              >
                <option value="">All priorities</option>
                {PRIORITY_WORDS.map((w, p) => (
                  <option key={w} value={String(p)}>
                    {w}
                  </option>
                ))}
              </select>,
            )
          : null}
        {fields.has('source')
          ? field(
              'Source',
              <select
                aria-label="Source"
                value={filter.source ?? ''}
                onChange={(e) => set('source', e.target.value)}
                className={select}
              >
                <option value="">All sources</option>
                {SOURCE_KINDS.map((s) => (
                  <option key={s} value={s}>
                    {s}
                  </option>
                ))}
              </select>,
            )
          : null}
        {fields.has('mode')
          ? field(
              'Mode',
              <select
                aria-label="Mode"
                value={filter.mode ?? ''}
                onChange={(e) => set('mode', e.target.value)}
                className={select}
              >
                <option value="">All modes</option>
                {TASK_MODES.map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
              </select>,
            )
          : null}
        {fields.has('type')
          ? field(
              'Type',
              <select
                aria-label="Type"
                value={filter.type ?? ''}
                onChange={(e) => set('type', e.target.value)}
                className={select}
              >
                <option value="">All types</option>
                {TASK_TYPES.map((t) => (
                  <option key={t} value={t}>
                    {t}
                  </option>
                ))}
              </select>,
            )
          : null}
        {/* No task carries a label: a select with nothing to pick is hidden (VM-424); a label from the URL keeps it. */}
        {labels.length || filter.label
          ? field(
              'Label',
              <select
                aria-label="Label"
                value={filter.label ?? ''}
                onChange={(e) => set('label', e.target.value)}
                className={select}
              >
                <option value="">All labels</option>
                {[...new Set([...labels, ...(filter.label ? [filter.label] : [])])].map((l) => (
                  <option key={l} value={l}>
                    {l}
                  </option>
                ))}
              </select>,
            )
          : null}
      </div>
      {simple ? (
        <span className="-mb-2 text-[11px] font-semibold tracking-wide text-tx3 uppercase" aria-hidden="true">
          Status
        </span>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        <Chip active={filter.stuck} count={stuck} onClick={() => set('stuck', filter.stuck ? null : '1')}>
          Blocked / waiting
        </Chip>
        <Chip active={filter.showCancelled} onClick={() => set('cancelled', filter.showCancelled ? null : '1')}>
          Cancelled
        </Chip>
      </div>
      {isFiltered(filter) ? (
        <button
          type="button"
          onClick={clear}
          className="h-8 self-start rounded-md px-1 text-[12px] text-blue hover:underline max-md:h-10"
        >
          Clear filters
        </button>
      ) : null}
    </>
  );
}

/** The active filters as removable chips (VM-1441), then Clear filters; nothing without a filter. */
export function FilterChips({
  filter,
  msKey,
  set,
  clear,
}: {
  filter: BoardFilter;
  msKey: ReadonlyMap<string, string>;
  set: (key: string, value: string | null) => void;
  clear: () => void;
}) {
  const chips = activeFilters(filter, msKey);
  if (chips.length === 0 && !isFiltered(filter)) return null;
  return (
    <>
      {chips.map((c) => (
        <button
          key={c.key}
          type="button"
          onClick={() => set(c.key, null)}
          aria-label={`Remove filter ${c.text}`}
          title={`Remove filter ${c.text}`}
          className="inline-flex h-7 max-w-full shrink-0 items-center gap-1 rounded-full border border-tx3 bg-s3 pr-1.5 pl-2.5 text-[12px] font-semibold text-tx hover:bg-s2 max-md:h-9"
        >
          <span className="truncate">{c.text}</span>
          <X size={12} aria-hidden="true" className="text-tx3" />
        </button>
      ))}
      {isFiltered(filter) ? (
        <button
          type="button"
          onClick={clear}
          className="h-7 rounded-md px-1 text-[12px] text-blue hover:underline max-md:h-9"
        >
          Clear filters
        </button>
      ) : null}
    </>
  );
}

/**
 * On phones the Board settings are a sheet fixed right above the bottom tab bar (task VM-615): an absolute popover
 * under the button ran past the screen bottom over the tab bar, and scrolling to it slid it over the sticky project
 * head. Fixed, it stays put while `#main` scrolls; its height is capped to the room between the sticky project head
 * (or the top of `#main` outside a project) and the tab bar — measured when it opens and on resize, since the head
 * only moves up from there — and it scrolls inside when that is not enough.
 */
const SHEET_GAP_PX = 8;

function usePhoneSheetStyle(on: boolean): CSSProperties | undefined {
  const [top, setTop] = useState(0);
  useLayoutEffect(() => {
    if (!on) return;
    const measure = () => {
      const above = document.querySelector('[data-testid="project-head"]') ?? document.getElementById('main');
      setTop(above ? Math.max(0, above.getBoundingClientRect()[above.id === 'main' ? 'top' : 'bottom']) : 0);
    };
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [on]);
  if (!on) return undefined;
  return {
    bottom: `calc(${TAB_BAR_PX + SHEET_GAP_PX}px + env(safe-area-inset-bottom))`,
    maxHeight: `calc(100dvh - ${Math.ceil(top) + TAB_BAR_PX + 2 * SHEET_GAP_PX}px - env(safe-area-inset-bottom))`,
  };
}

/** Board settings popover: column set (Simple / Classic), card density, expand collapsed columns. */
/**
 * The phone toolbar's View ▾ (VM-1628): Kanban, List, Lanes and Milestones and the card density in a sheet, with the
 * hint how to move cards on a touch screen.
 */
function ViewSheetButton({
  view,
  set,
  prefs,
  setPrefs,
  extra,
  bare,
}: {
  view: BoardView;
  set: (key: string, value: string | null) => void;
  prefs: BoardPrefs;
  setPrefs: (change: Partial<BoardPrefs>) => void;
  extra?: ReactNode;
  /** No cards yet: nothing about their density and moves. */
  bare: boolean;
}) {
  const views = useBoardViews(view);
  const simple = useSimple();
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`View: ${BOARD_VIEW_LABELS[view]}`}
        onClick={() => setOpen(true)}
        className="inline-flex h-11 shrink-0 items-center gap-1 rounded-md border border-bd px-2.5 text-[13px] font-semibold text-tx hover:bg-s2"
      >
        {BOARD_VIEW_LABELS[view]}
        <ChevronDown size={14} className="text-tx3" aria-hidden="true" />
      </button>
      {open ? (
        <Sheet title="View" label="View" onClose={() => setOpen(false)}>
          <div role="radiogroup" aria-label="View" data-arrows="focus">
            {views.map((v, i) => (
              <button
                key={v}
                type="button"
                role="radio"
                aria-checked={v === view}
                tabIndex={rovingTabIndex(views, i, (x) => x === view)}
                onClick={() => {
                  setOpen(false);
                  set('view', v === 'kanban' ? null : v);
                }}
                className={`${SHEET_ROW} ${v === view ? SHEET_ROW_ON : ''}`}
              >
                {BOARD_VIEW_LABELS[v]}
              </button>
            ))}
          </div>
          {extra ? (
            <div className="flex flex-col gap-1.5 px-4 pt-3">
              <span className="text-[11px] font-semibold tracking-wide text-tx3 uppercase">
                <GlossaryTerm term="lane">Lanes</GlossaryTerm>
              </span>
              {extra}
            </div>
          ) : null}
          {bare ? null : (
            <div className="flex flex-col gap-1.5 px-4 pt-3">
              {simple ? null : (
                <>
                  <span className="text-[11px] font-semibold tracking-wide text-tx3 uppercase">Cards</span>
                  <Segmented<Density>
                    label="Card density"
                    value={prefs.density}
                    options={['comfortable', 'compact']}
                    labels={{ comfortable: 'Comfortable', compact: 'Compact' }}
                    onChange={(density) => setPrefs({ density })}
                  />
                </>
              )}
              <p className="text-[12px] text-tx3" data-testid="board-move-hint">
                Move a card by holding it and dragging it onto a status chip above the board, or with its ⋮ menu.
              </p>
            </div>
          )}
        </Sheet>
      ) : null}
    </>
  );
}

/** The Kanban's column set (Simple / Classic): Board settings on desktops, the Filters sheet on phones. */
function ColumnSetting({ prefs, setPrefs }: { prefs: BoardPrefs; setPrefs: (change: Partial<BoardPrefs>) => void }) {
  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-[11px] font-semibold tracking-wide text-tx3 uppercase">Columns</span>
      <Segmented<ColumnSet>
        label="Columns"
        value={prefs.columns}
        options={['simple', 'classic']}
        labels={{ simple: 'Simple', classic: 'Classic' }}
        onChange={(columns) => setPrefs({ columns })}
      />
      <span className="text-[12px] text-tx3">
        {prefs.columns === 'simple'
          ? 'To do · In progress · Review · Done.'
          : 'One column per status (backlog, ready, …, waiting).'}
      </span>
    </div>
  );
}

function BoardSettings({ prefs, setPrefs }: { prefs: BoardPrefs; setPrefs: (change: Partial<BoardPrefs>) => void }) {
  const [open, setOpen] = useState(false);
  const isPhone = useMediaQuery(PHONE_QUERY);
  const sheet = usePhoneSheetStyle(isPhone && open);
  const root = useRef<HTMLDivElement>(null);
  useDismiss(open, () => setOpen(false), root);
  return (
    <div ref={root} className="relative">
      <button
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        title="Board settings"
        className="inline-flex h-8 items-center justify-center gap-1.5 rounded-md border border-bd px-2.5 text-[12px] text-tx2 hover:bg-s2 max-[900px]:w-8 max-[900px]:px-0"
      >
        <SlidersHorizontal size={14} aria-hidden="true" />
        <span className="max-[900px]:sr-only">View</span>
      </button>
      {open ? (
        <div
          role="dialog"
          aria-label="Board settings"
          style={sheet}
          className={`z-[45] flex flex-col gap-3 rounded-lg border border-bd bg-s1 p-3 shadow-xl ${
            isPhone ? 'fixed inset-x-3 overflow-y-auto overscroll-contain' : 'absolute right-0 mt-1 w-72'
          }`}
        >
          <div className="flex flex-col gap-1.5">
            <span className="text-[11px] font-semibold tracking-wide text-tx3 uppercase">Columns</span>
            <Segmented<ColumnSet>
              label="Columns"
              value={prefs.columns}
              options={['simple', 'classic']}
              labels={{ simple: 'Simple', classic: 'Classic' }}
              onChange={(columns) => setPrefs({ columns })}
            />
            <span className="text-[12px] text-tx3">
              {prefs.columns === 'simple'
                ? 'To do · In progress · Review · Done.'
                : 'One column per status (backlog, ready, …, waiting).'}
            </span>
          </div>
          <div className="flex flex-col gap-1.5">
            <span className="text-[11px] font-semibold tracking-wide text-tx3 uppercase">Cards</span>
            <Segmented<Density>
              label="Card density"
              value={prefs.density}
              options={['comfortable', 'compact']}
              labels={{ comfortable: 'Comfortable', compact: 'Compact' }}
              onChange={(density) => setPrefs({ density })}
            />
          </div>
          {prefs.collapsed.length ? (
            <button
              type="button"
              onClick={() => setPrefs({ collapsed: [] })}
              className="h-8 self-start rounded-md px-1 text-[12px] text-blue hover:underline"
            >
              {`Expand ${prefs.collapsed.length} collapsed column${prefs.collapsed.length === 1 ? '' : 's'}`}
            </button>
          ) : null}
          {/* Touch screens have no Alt key (VM-424): phones name the touch moves of DESIGN §5 Board instead. */}
          <p className="text-[12px] text-tx3" data-testid="board-move-hint">
            {isPhone
              ? 'Move a card by holding it and dragging it onto a column tab above the board, or with its ⋮ menu.'
              : 'Move a focused card with Alt+←/→ (next column) and Alt+↑ (backlog → ready), or with its ⋮ menu.'}
          </p>
        </div>
      ) : null}
    </div>
  );
}

function Kanban({
  tasks,
  filter,
  prefs,
  setPrefs,
  msKey,
  projectName,
  onOpen,
  onDrop,
  older,
  closedSince,
  onOlder,
}: {
  tasks: BoardTask[];
  filter: BoardFilter;
  prefs: BoardPrefs;
  setPrefs: (change: Partial<BoardPrefs>) => void;
  msKey: Map<string, string>;
  projectName: (id: string) => string | undefined;
  onOpen: (t: BoardTask) => void;
  onDrop: (t: BoardTask, zone: Zone) => void;
  /** Closed tasks not loaded yet: counted, and asked for with `onOlder`. */
  older: { done: number; cancelled: number };
  /** Older closed tasks were left out of the first load: Done starts there when that is later than its days. */
  closedSince: string | null;
  onOlder: () => void;
}) {
  const isPhone = useMediaQuery(PHONE_QUERY);
  const landscape = useMediaQuery(LANDSCAPE_QUERY);
  const columns = boardColumns(prefs.columns, filter.showCancelled);
  const [showAllDone, setShowAllDone] = useState(false);
  const waits = useContext(OwnerWaits);
  // Done keeps the last seven days (VM-1441: 1,263 cards on a real project); "Show all" lifts it.
  const [week] = useState(() => doneSince(Date.now()));
  const newestOnly = closedSince !== null && closedSince > week;
  const since = newestOnly ? closedSince : week;
  // Phones (VM-1628): one column of groups, Done folded to its header, then its latest 20, then all.
  const [phoneDone, setPhoneDoneState] = useState<PhoneDone>('folded');
  const setPhoneDone = (d: PhoneDone) => {
    setPhoneDoneState(d);
    if (d === 'all') onOlder();
  };
  const all = columnViews(tasks, columns, {
    showAllDone: isPhone || showAllDone,
    since,
    ownerWait: (t) => waits.has(t.id),
    older,
  });
  const views = isPhone
    ? phoneGroups(all).map((v) =>
        v.column.target !== 'done'
          ? v
          : {
              ...v,
              tasks:
                phoneDone === 'folded' ? [] : phoneDone === 'latest' ? v.tasks.slice(0, PHONE_DONE_FIRST) : v.tasks,
            },
      )
    : all;
  const [chosen, setChosen] = useState<string | null>(null);
  const active = phoneColumn(views, chosen);
  const marked = useGroupInView(isPhone, views.map((v) => v.column.id).join('|')) ?? active;
  const tabs = useMarkedTabInView(marked);
  const zones = new Map(zonesOf(columns).map((z) => [z.id, z]));
  // Phones (VM-1629): the card's ⋮ and a long press released on the spot open its Move/Run sheet.
  const [menuFor, setMenuFor] = useState<BoardTask | null>(null);
  const dnd = usePointerDrag<BoardTask>(
    (t, hit) => {
      const z = zones.get(hit.zone);
      if (z) onDrop(t, z);
    },
    isPhone || landscape ? setMenuFor : undefined,
  );
  const move = (t: BoardTask, to: TaskStatus) => {
    keepFocus(t.id);
    onDrop(t, { id: to, label: STATUS_LABEL[to], statuses: [to], target: to });
  };
  const dragging = dnd.drag?.item ?? null;
  // Keyboard / menu moves re-mount the card in another column: give it the focus back there.
  // Only while the focus was lost (the old element unmounted), and only for a few seconds.
  const refocus = useRef<{ id: string; until: number } | null>(null);
  const board = useRef<HTMLDivElement>(null);
  const fill = useFillHeight<HTMLDivElement>();
  // Columns wrap to a second row only when they do not fit side by side (VM-396): one row keeps the full height and
  // each column its own scroll (task VM-73).
  const width = useWidth(board);
  const expanded = views.filter((v) => !prefs.collapsed.includes(v.column.id)).length;
  const wrap =
    !isPhone &&
    width > 0 &&
    expanded * COLUMN_MIN + (views.length - expanded) * COLLAPSED_W + (views.length - 1) * GAP > width;
  useEffect(() => {
    const r = refocus.current;
    if (!r) return;
    if (Date.now() > r.until) {
      refocus.current = null;
      return;
    }
    const lost = !document.activeElement || document.activeElement === document.body;
    const el = board.current?.querySelector<HTMLElement>(`[data-drag-item="${r.id}"]`);
    if (lost && el) el.focus();
  });
  const keepFocus = (id: string) => (refocus.current = { id, until: Date.now() + 3000 });
  const keyMove = (t: BoardTask, e: KeyboardEvent) => {
    const dir = ARROW_DIR[e.key];
    if (!e.altKey || !dir) return false;
    e.preventDefault();
    const z = neighbourZone(columns, t.status, dir);
    if (!z) return true;
    keepFocus(t.id);
    onDrop(t, z);
    const col = columnOfStatus(columns, z.target);
    if (isPhone && col) setChosen(col.id);
    return true;
  };
  return (
    <div
      ref={fill.ref}
      // The board fills the rest of the page (task VM-73): the page does not scroll, each column does. Wrapped into
      // rows (VM-396) it grows instead, so the page scrolls down to the second row. Phones (VM-1627): the column grows
      // and #main scrolls — the only scroll container, so the chrome collapses on scroll.
      style={wrap || isPhone ? undefined : { height: fill.height ?? 'calc(100dvh - 14rem)' }}
      className="flex min-h-60 flex-col gap-2"
    >
      <div
        ref={tabs}
        role="tablist"
        aria-label="Board columns"
        // The page's sticky line on phones (VM-1627): the column tabs stay at the top of #main (inside its 12 px
        // padding) while the cards scroll.
        className="flex shrink-0 gap-0.5 overflow-x-auto rounded-md border border-bd bg-s2 p-0.5 max-md:sticky max-md:border-0 max-md:p-0 max-md:-top-3 max-md:z-10 md:hidden"
      >
        {views.map((v, i) => (
          <button
            key={v.column.id}
            type="button"
            role="tab"
            aria-selected={v.column.id === marked}
            tabIndex={rovingTabIndex(views, i, (x) => x.column.id === marked)}
            onClick={() => {
              setChosen(v.column.id);
              if (v.column.target === 'done' && phoneDone === 'folded') setPhoneDone('latest');
              // The page scrolls (VM-1628): a chip jumps to its group under the sticky chips — after the render, so
              // an unfolded Done has its cards and the jump is not cut short at the end of the page.
              requestAnimationFrame(() =>
                document
                  .querySelector(`[data-column="${v.column.id}"]`)
                  ?.scrollIntoView({ block: 'start', behavior: 'smooth' }),
              );
            }}
            // Phones show one column: a card dragged onto a tab moves to that column.
            data-drop-zone={v.column.id}
            className={`inline-flex h-11 min-w-max max-md:rounded-md flex-1 shrink-0 items-center justify-center gap-1.5 rounded px-2 text-[12px] whitespace-nowrap ${
              v.column.id === marked ? 'bg-s3 font-semibold text-tx' : 'text-tx2'
            } ${
              dragging && dnd.drag?.hit?.zone === v.column.id && dropFor(dragging, v.column)?.ok
                ? 'bg-ac/15 outline-2 outline-ac'
                : ''
            }`}
          >
            {v.column.label}
            <span className="font-mono text-tx3">{v.count}</span>
          </button>
        ))}
      </div>
      <div
        ref={board}
        aria-label="Task board"
        // Desktop: columns share the width and wrap to a second row instead of scrolling sideways (DESIGN §5 Board
        // "Fit the screen", VM-396); wrapped rows keep a usable height and the board then scrolls down.
        data-wrapped={wrap ? '' : undefined}
        className={`flex min-h-0 flex-1 items-stretch gap-3 max-md:flex-col max-md:gap-1 ${wrap ? 'flex-wrap' : ''}`}
      >
        {views.map((v) => (
          <Column
            key={v.column.id}
            view={v}
            phoneDone={isPhone && v.column.target === 'done' ? phoneDone : null}
            setPhoneDone={setPhoneDone}
            collapsed={!isPhone && prefs.collapsed.includes(v.column.id)}
            onToggle={() => setPrefs({ collapsed: toggleCollapsed(prefs.collapsed, v.column.id) })}
            dragging={dragging}
            hit={dnd.drag?.hit ?? null}
            placeholderHeight={Math.min(dnd.drag?.height ?? 40, 96)}
            showAllDone={showAllDone}
            setShowAllDone={(on) => {
              setShowAllDone(on);
              if (on) onOlder();
            }}
            newestOnly={newestOnly}
            renderCard={(t, dim) => (
              <TaskCard
                task={t}
                msKey={msKey}
                projectName={projectName}
                density={prefs.density}
                dim={dim}
                dragging={dragging?.id === t.id}
                dragProps={dnd.bind(t, t.id)}
                onOpen={() => {
                  if (!dnd.consumeClick()) onOpen(t);
                }}
                onKeyMove={(e) => keyMove(t, e)}
                onMove={(to) => move(t, to)}
                phone={isPhone || landscape}
                onMenu={isPhone || landscape ? () => setMenuFor(t) : undefined}
              />
            )}
          />
        ))}
      </div>
      {menuFor ? (
        <MoveSheet
          task={menuFor}
          onClose={() => setMenuFor(null)}
          onMove={(to) => {
            setMenuFor(null);
            move(menuFor, to);
          }}
          onOpen={() => {
            setMenuFor(null);
            onOpen(menuFor);
          }}
        />
      ) : null}
      {dnd.drag ? (
        <div
          ref={dnd.previewRef}
          aria-hidden="true"
          className="pointer-events-none fixed top-0 left-0 z-50 rounded-md shadow-2xl ring-1 ring-ac/60 will-change-transform"
          style={{ width: dnd.drag.width }}
        >
          <TaskCard
            task={dnd.drag.item}
            msKey={msKey}
            projectName={projectName}
            density={prefs.density}
            onOpen={() => {}}
          />
        </div>
      ) : null}
    </div>
  );
}

/**
 * Phones (VM-1628): the group whose header has passed under the sticky column chips, so the chip of the group in
 * view is marked while #main scrolls; null before any scroll or off phones.
 */
function useGroupInView(on: boolean, key: string): string | null {
  const [id, setId] = useState<string | null>(null);
  useEffect(() => {
    const main = document.getElementById('main');
    if (!on || !main) return;
    let frame = 0;
    const check = () => {
      frame = 0;
      const chips = main.querySelector<HTMLElement>('[aria-label="Board columns"]');
      const line = (chips?.getBoundingClientRect().bottom ?? main.getBoundingClientRect().top) + 8;
      let last: string | null = null;
      for (const el of main.querySelectorAll<HTMLElement>('section[data-column]')) {
        if (el.getBoundingClientRect().top <= line) last = el.dataset.column ?? null;
      }
      setId(last);
    };
    const onScroll = () => {
      if (!frame) frame = requestAnimationFrame(check);
    };
    main.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      main.removeEventListener('scroll', onScroll);
      if (frame) cancelAnimationFrame(frame);
    };
  }, [on, key]);
  return on ? id : null;
}

/** Phones: more column tabs than fit (Classic) scroll sideways; the marked one is kept in view. The page never moves. */
function useMarkedTabInView(marked: string | undefined): RefObject<HTMLDivElement | null> {
  const row = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const tab = row.current?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (!row.current || !tab) return;
    const [r, t] = [row.current.getBoundingClientRect(), tab.getBoundingClientRect()];
    if (t.left < r.left) row.current.scrollLeft -= r.left - t.left;
    else if (t.right > r.right) row.current.scrollLeft += t.right - r.right;
  }, [marked]);
  return row;
}

/** Column geometry of the desktop board (px): `md:min-w-[200px]`, the collapsed `w-11`, `gap-3`. */
const COLUMN_MIN = 200;
const COLLAPSED_W = 44;
const GAP = 12;

/** The element's content width, kept current (0 before it is measured). */
function useWidth(ref: RefObject<HTMLElement | null>): number {
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    setWidth(el.clientWidth);
    return () => ro.disconnect();
  }, [ref]);
  return width;
}

const ARROW_DIR: Record<string, 'left' | 'right' | 'up' | 'down'> = {
  ArrowLeft: 'left',
  ArrowRight: 'right',
  ArrowUp: 'up',
  ArrowDown: 'down',
};

/** Done cards of the first render: more than a tall column shows without scrolling. */
const DONE_FIRST = 15;

/** One column: sticky header (label, count, collapse), its own vertical scroll, drop zones with an insertion slot. */
function Column({
  view,
  collapsed,
  onToggle,
  dragging,
  hit,
  placeholderHeight,
  showAllDone,
  setShowAllDone,
  newestOnly,
  renderCard,
  phoneDone = null,
  setPhoneDone,
}: {
  view: ColumnView;
  /** Phones: Done's fold state (VM-1628), null for the other groups. */
  phoneDone?: PhoneDone | null;
  setPhoneDone?: (d: PhoneDone) => void;
  collapsed: boolean;
  onToggle: () => void;
  dragging: BoardTask | null;
  hit: DropHit | null;
  placeholderHeight: number;
  showAllDone: boolean;
  setShowAllDone: (v: boolean) => void;
  /** Done shows the newest ones only, less than its days. */
  newestOnly: boolean;
  renderCard: (t: BoardTask, dim: boolean) => ReactNode;
}) {
  const { column, count } = view;
  const simple = useSimple();
  const rows = useRowLimit(view.tasks);
  // Opening the board: the open tasks do not wait for a long Done column (VM-3078), whose rest follows at once.
  const opened = useDeferredValue(true, false);
  const shown = opened || column.target !== 'done' ? rows.shown : rows.shown.slice(0, DONE_FIRST);
  const zonesHere = column.backlog ? [column, column.backlog] : [column];
  const over = zonesHere.some((z) => hit?.zone === z.id && dragging && dropFor(dragging, z)?.ok);
  const dot = (
    <span className="size-2 shrink-0 rounded-[2px]" style={{ background: toneVar(statusTone(column.target)) }} />
  );
  if (collapsed) {
    return (
      <section
        aria-label={`${column.label} (${count}), collapsed`}
        data-column={column.id}
        data-drop-zone={column.id}
        className={`flex w-11 shrink-0 flex-col items-center gap-2 self-stretch rounded-lg border bg-s2/60 py-2 max-md:hidden ${
          over ? 'border-ac bg-ac/10' : 'border-bd'
        }`}
      >
        <button
          type="button"
          onClick={onToggle}
          aria-label={`Expand ${column.label}`}
          aria-expanded={false}
          title={`Expand ${column.label}`}
          className="inline-flex size-7 items-center justify-center rounded text-tx3 hover:bg-s3 hover:text-tx"
        >
          <ChevronsRight size={14} aria-hidden="true" />
        </button>
        {dot}
        <span className="font-mono text-[12px] text-tx3">{count}</span>
        <span className="text-[12px] font-semibold text-tx2 [writing-mode:vertical-rl]">{column.label}</span>
      </section>
    );
  }
  return (
    <section
      aria-label={`${column.label} (${count})`}
      data-column={column.id}
      // The whole column takes a card (VM-2723): beside its zones the nearest one gets it.
      data-drop-area
      className={`flex min-h-0 min-w-0 flex-col rounded-lg border bg-s2/60 max-md:w-full max-md:shrink-0 max-md:scroll-mt-12 max-md:rounded-none max-md:border-0 max-md:bg-transparent md:min-w-[200px] [[data-wrapped]>&]:h-[min(560px,70vh)] md:flex-[1_1_200px] ${over ? 'border-ac' : 'border-bd'}`}
    >
      {/* Phones (VM-1628): one column of groups, each under a plain one-line header. */}
      <header className="sticky top-0 z-[1] flex h-10 shrink-0 items-center gap-2 rounded-t-lg border-b border-bd bg-s2 px-3 land:h-8 max-md:static max-md:h-8 max-md:rounded-none max-md:border-0 max-md:bg-transparent max-md:px-1">
        {dot}
        <h3 className="min-w-0 truncate text-[13px] font-semibold">{column.label}</h3>
        <span className="font-mono text-[12px] text-tx3">{count}</span>
        {view.backlog.length ? (
          <span className="font-mono text-[11px] text-tx3" title="Ready · backlog">
            {`${view.tasks.length} ready`}
          </span>
        ) : null}
        <button
          type="button"
          onClick={onToggle}
          aria-label={`Collapse ${column.label}`}
          aria-expanded={true}
          title={`Collapse ${column.label}`}
          className="ml-auto inline-flex size-7 items-center justify-center rounded text-tx3 hover:bg-s3 hover:text-tx max-md:hidden"
        >
          <ChevronsLeft size={14} aria-hidden="true" />
        </button>
        {phoneDone && count > 0 ? (
          <button
            type="button"
            aria-expanded={phoneDone !== 'folded'}
            onClick={() => setPhoneDone?.(phoneDone === 'folded' ? 'latest' : 'folded')}
            className="-my-1.5 -mr-1 ml-auto inline-flex h-11 shrink-0 items-center gap-1 rounded-md px-2 text-[12px] text-blue md:hidden"
          >
            {phoneDone === 'folded' ? `Show the last ${Math.min(count, PHONE_DONE_FIRST)}` : 'Hide'}
            <ChevronDown size={14} aria-hidden="true" className={phoneDone === 'folded' ? '' : 'rotate-180'} />
          </button>
        ) : null}
      </header>
      <div
        data-testid="column-scroll"
        className="flex min-h-0 flex-1 flex-col gap-2 p-2 land:gap-1.5 land:p-1.5 max-md:px-0 max-md:pt-0 max-md:pb-2 md:overflow-y-auto md:overscroll-contain"
      >
        {phoneDone === 'folded' ? null : (
          <DropZone
            zone={column}
            tasks={shown}
            dragging={dragging}
            hit={hit}
            placeholderHeight={placeholderHeight}
            empty={column.backlog ? 'Nothing ready' : 'Empty'}
            renderCard={(t) => renderCard(t, false)}
          />
        )}
        {phoneDone === 'folded' ? null : <MoreRows {...rows} />}
        {phoneDone === 'latest' && count > PHONE_DONE_FIRST ? (
          <button
            type="button"
            onClick={() => setPhoneDone?.('all')}
            className="h-11 shrink-0 rounded-md text-[12px] text-blue md:hidden"
          >
            {`Show all ${count}`}
          </button>
        ) : null}
        {view.waiting.length ? (
          <>
            <div
              role="separator"
              title="Tasks waiting for your check or answer: open a card's inbox item"
              className="mt-1 flex shrink-0 items-center gap-2 text-[11px] font-semibold tracking-wide text-yellow uppercase"
            >
              <span className="h-px flex-1 bg-yellow/40" />
              <span className="shrink-0">Waiting for you</span>
              <span className="font-mono font-normal">{view.waiting.length}</span>
              <span className="h-px flex-1 bg-yellow/40" />
            </div>
            <ul aria-label="Waiting for you" className="flex shrink-0 flex-col gap-2 p-0.5">
              {view.waiting.map((t) => (
                <li key={t.id} className="list-none">
                  {renderCard(t, false)}
                </li>
              ))}
            </ul>
          </>
        ) : null}
        {column.backlog && (!simple || view.backlog.length > 0 || dragging) ? (
          // Simple mode (VM-2199): the backlog group only when it has tasks (or a card is dragged, to drop it there).
          <>
            <div
              role="separator"
              title="Agents only take Ready tasks"
              className="mt-1 flex shrink-0 items-center gap-2 text-[11px] font-semibold tracking-wide text-tx3 uppercase"
            >
              <span className="h-px flex-1 bg-bd" />
              <span className="shrink-0">{simple ? 'Not ready yet' : column.backlog.label}</span>
              <span className="font-mono font-normal">{view.backlog.length}</span>
              <span className="h-px flex-1 bg-bd" />
            </div>
            <DropZone
              zone={column.backlog}
              tasks={view.backlog}
              dragging={dragging}
              hit={hit}
              placeholderHeight={placeholderHeight}
              empty="No backlog"
              renderCard={(t) => renderCard(t, true)}
            />
          </>
        ) : null}
        {column.target === 'done' && (view.hidden > 0 || showAllDone) ? (
          <p
            className="flex flex-wrap items-center justify-center gap-x-1.5 text-[12px] text-tx3 max-md:hidden"
            data-testid="done-window"
          >
            <span>
              {showAllDone
                ? `All ${count} done`
                : `${newestOnly ? 'Newest done' : `Done in the last ${DONE_DAYS} days`} · ${count - view.hidden} of ${count}`}
            </span>
            <span aria-hidden="true">·</span>
            <button
              type="button"
              onClick={() => setShowAllDone(!showAllDone)}
              className="h-8 shrink-0 rounded-md text-blue hover:underline"
            >
              {showAllDone ? (newestOnly ? 'Show the newest' : `Show the last ${DONE_DAYS} days`) : `Show all ${count}`}
            </button>
          </p>
        ) : null}
      </div>
    </section>
  );
}

function DropZone({
  zone,
  tasks,
  dragging,
  hit,
  placeholderHeight,
  empty,
  renderCard,
}: {
  zone: Zone;
  tasks: BoardTask[];
  dragging: BoardTask | null;
  hit: DropHit | null;
  placeholderHeight: number;
  empty: string;
  renderCard: (t: BoardTask) => ReactNode;
}) {
  const drop = dragging ? dropFor(dragging, zone) : null;
  const allowed = drop?.ok === true;
  const refused = drop !== null && !drop.ok;
  const over = hit?.zone === zone.id;
  // The slot shows where the card will land in the column's sort order, not under the pointer (task 544).
  const slot = over && allowed && dragging ? landingIndex(dragging, tasks, zone.target) : -1;
  const items: ReactNode[] = tasks.map((t) => (
    <li key={t.id} className="list-none">
      {renderCard(t)}
    </li>
  ));
  if (slot >= 0) {
    items.splice(
      slot,
      0,
      <li
        key="slot"
        aria-hidden="true"
        data-testid="drop-slot"
        className="list-none rounded-md border-2 border-dashed border-ac bg-ac/10"
        style={{ height: placeholderHeight }}
      />,
    );
  }
  return (
    <ul
      data-drop-zone={zone.id}
      aria-label={zone.label}
      title={refused && drop && !drop.ok ? drop.reason : undefined}
      // shrink-0 (task VM-73): with `min-h-12` replacing the automatic min-height, the zone would shrink inside the
      // scrolling column and the next zone would be drawn over its cards.
      className={`flex min-h-12 shrink-0 flex-col gap-2 rounded-md p-0.5 transition-colors ${
        over && allowed
          ? 'bg-ac/10 outline-2 outline-ac'
          : allowed
            ? 'outline-1 outline-ac/40 outline-dashed'
            : refused
              ? 'opacity-50'
              : ''
      }`}
    >
      {items}
      {tasks.length === 0 && slot < 0 ? (
        <li className="list-none rounded-md border border-dashed border-bd px-3 py-3 text-center max-md:py-1.5 text-[12px] text-tx3">
          {allowed ? 'Drop here' : empty}
        </li>
      ) : null}
    </ul>
  );
}

/**
 * DESIGN TaskCard: key, priority, lane, title, flags, meta line (comfortable) or one line (compact). The whole
 * card opens the drawer; the "Move to…" button keeps its own behaviour. Drag with the pointer (long-press on touch) or
 * Alt+Arrow keys.
 */
export function TaskCard({
  task,
  msKey,
  projectName,
  onOpen,
  density = 'comfortable',
  dim = false,
  dragging = false,
  dragProps,
  onKeyMove,
  onMove,
  phone = false,
  onMenu,
  flags = taskFlags(task),
}: {
  task: BoardTask;
  msKey: Map<string, string>;
  projectName: (id: string) => string | undefined;
  onOpen: () => void;
  density?: Density;
  /** Phones (VM-1629): the comfortable density is the compact phone card (priority + 2-line title + one meta line). */
  phone?: boolean;
  /** Phones: ⋮ opens the card's Move/Run sheet instead of the drop-down menu. */
  onMenu?: () => void;
  /** Backlog cards: dimmed until hovered. */
  dim?: boolean;
  dragging?: boolean;
  dragProps?: { onPointerDown: (e: ReactPointerEvent<HTMLElement>) => void };
  /** Alt+Arrow handler; returns true when it handled the key. */
  onKeyMove?: (e: KeyboardEvent) => boolean;
  onMove?: (to: TaskStatus) => void;
  /** The badges; default: the Kanban's. */
  flags?: Flag[];
}) {
  // What the card shows in this interface mode (VM-2199): simple mode drops the run tuning and provenance.
  const meta = cardMeta(task, useSimple() ? 'simple' : 'expert', useContext(HeldBy).get(task.id));
  // The task's own run profile (VM-1913); a lane's shows on its header.
  const profile = meta.profile && runProfileSet(task.run_profile) ? task.run_profile : null;
  const ms = task.milestone_id ? msKey.get(task.milestone_id) : undefined;
  const slug = useParams<{ slug: string }>().slug;
  const laneOf = useContext(LaneContext).get(task.id);
  const lane = meta.lane ? laneOf : undefined;
  const files = useContext(AttachmentCounts).get(task.id) ?? 0;
  const anyCost = useContext(TaskCostIndex).get(task.id);
  const cost = meta.cost === 'always' || anyCost?.outlier ? anyCost : undefined;
  const wait = useContext(OwnerWaits).get(task.id);
  const followup = useContext(Followups).get(task.id);
  const live = useContext(LiveRuns).get(task.id);
  const nowhereText = useContext(ModeNowhere).get(task.type);
  const nowhere = meta.modeNowhere ? nowhereText : undefined;
  const attempts = meta.attempts ? task.attempts : 0;
  const priority = meta.priority ? (
    <Pill tone={priorityTone(task.priority)} mono={meta.priority.startsWith('P')}>
      {meta.priority}
    </Pill>
  ) : null;
  const compact = density === 'compact';
  const interactive = Boolean(dragProps);
  // Phones (VM-1629, design VM-1598 §2): the live run or review state is the card's coloured left edge.
  const phoneCard = phone && !compact;
  const edge = !phoneCard
    ? ''
    : live
      ? live.down
        ? 'border-l-[3px] border-l-red'
        : 'border-l-[3px] border-l-ac'
      : task.status === 'review'
        ? 'border-l-[3px] border-l-yellow'
        : '';
  return (
    <article
      tabIndex={interactive ? 0 : undefined}
      aria-label={`${task.key} ${task.title}`}
      aria-keyshortcuts={interactive ? 'Enter Alt+ArrowLeft Alt+ArrowRight Alt+ArrowUp Alt+ArrowDown' : undefined}
      data-drag-item={interactive ? task.id : undefined}
      data-density={density}
      title={dim ? 'Backlog: agents only take Ready tasks' : undefined}
      onClick={(e) => {
        const control = (e.target as Element).closest('button, a, [role="menu"]');
        if (control && e.currentTarget.contains(control)) return;
        onOpen();
      }}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return;
        if (onKeyMove?.(e)) return;
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onOpen();
        }
      }}
      onPointerDown={dragProps?.onPointerDown}
      data-owner-wait={wait ? '' : undefined}
      data-live={live ? (live.down ? 'node-down' : '') : undefined}
      data-phone-card={phoneCard ? '' : undefined}
      // A run works on the task (VM-397): the accent border, as on the Lanes view.
      className={`group relative cursor-pointer rounded-md border text-start select-none [-webkit-touch-callout:none] hover:border-tx3 focus-visible:border-ac focus-visible:outline-none ${
        wait
          ? 'border-yellow/50 border-l-[3px] border-l-yellow bg-yellow/10'
          : live && !phoneCard
            ? live.down
              ? 'border-red/50 bg-s1'
              : 'border-ac bg-s1'
            : 'border-bd bg-s1'
      } ${edge} ${
        compact ? 'px-2 py-1.5' : phoneCard ? 'min-h-[60px] py-2.5 pr-1 pl-3' : 'px-3 py-2'
      } ${dragging ? 'opacity-40' : dim ? 'opacity-60 hover:opacity-100 focus-visible:opacity-100' : ''}`}
    >
      {phoneCard ? (
        <>
          <div className="flex min-w-0 items-start gap-2">
            {priority ? <span className="mt-[-1px] shrink-0">{priority}</span> : null}
            <p className="min-w-0 flex-1 text-[13px] leading-[18px] break-words line-clamp-2">{task.title}</p>
            {onMove || onMenu ? <MoveMenu task={task} onMove={onMove} onMenu={onMenu} className="-my-3 -ml-1" /> : null}
          </div>
          <div
            data-testid="card-meta"
            className="mt-1 flex h-4 min-w-0 items-center gap-x-1.5 overflow-hidden pr-2 font-mono text-[11px] whitespace-nowrap text-tx3"
          >
            <span data-task-key className="shrink-0">
              {task.key}
            </span>
            <CostMark cost={cost} prefix="· " />
            {ms ? <span className="shrink-0">{`· ${ms}`}</span> : null}
            {task.type !== 'feature' ? <span className="shrink-0">{`· ${task.type}`}</span> : null}
            {flags.map((f) => (
              <span key={f.label} className="shrink-0" style={{ color: toneVar(f.tone) }}>
                {`· ${f.label}`}
              </span>
            ))}
            {attempts ? <span className="shrink-0">{`· attempt ${attempts}/${task.max_attempts}`}</span> : null}
            {lane ? (
              <span className="shrink-0 [&>span]:leading-4">
                <LaneBadge lane={lane} />
              </span>
            ) : null}
            {profile ? (
              <span className="flex min-w-0 shrink [&>span]:leading-4">
                <RunProfileBadge profile={profile} />
              </span>
            ) : null}
            {/* Phones: the card is the 44 px target (VM-2158), its meta line stays plain text. */}
            {live ? <LiveMark live={live} links={false} /> : null}
          </div>
          {wait ? <OwnerWaitNote wait={wait} compact /> : null}
          {followup ? <FollowupNote followup={followup} compact /> : null}
          {nowhere && task.status === 'ready' ? <ModeNowhereNote text={nowhere} compact /> : null}
        </>
      ) : (
        <>
          {/* Compact badges wrap in a narrow column (a swimlane's at 768 px) instead of leaving the card (VM-2750). */}
          <div className={`flex min-w-0 items-center gap-1.5 ${compact ? 'flex-wrap' : ''}`}>
            {/* The key never wraps or shrinks (VM-354). */}
            <span data-task-key className="shrink-0 font-mono text-[11px] whitespace-nowrap text-tx3">
              {task.key}
            </span>
            {priority}
            {lane ? <LaneBadge lane={lane} /> : null}
            {compact && live ? <LiveMark live={live} /> : null}
            {/* Compact cards keep only the costly mark (VM-1748). */}
            {compact && cost?.outlier ? <CostMark cost={cost} /> : null}
            {compact ? (
              flags.map((f) => (
                <Pill key={f.label} tone={f.tone}>
                  {f.label}
                </Pill>
              ))
            ) : (
              <span className="ml-auto" />
            )}
            {onMove ? <MoveMenu task={task} onMove={onMove} className={compact ? 'ml-auto' : ''} /> : null}
          </div>
          <p
            className={`text-[13px] leading-[18px] break-words ${compact ? 'mt-0.5 line-clamp-1' : 'mt-1 line-clamp-3'}`}
          >
            {task.title}
          </p>
          {!compact && flags.length ? (
            <div className="mt-1.5 flex flex-wrap gap-1">
              {flags.map((f) => (
                <Pill key={f.label} tone={f.tone}>
                  {f.label === 'waiting' ? <Clock size={10} aria-hidden="true" /> : null}
                  {f.label}
                </Pill>
              ))}
            </div>
          ) : null}
          {!compact ? (
            <div className="mt-1.5 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-[11px] text-tx3 empty:hidden">
              {live ? <LiveMark live={live} /> : null}
              {profile ? <RunProfileBadge profile={profile} /> : null}
              {/* Only when it is not the owner, always here (owner decision, VM-2751). */}
              {meta.source && task.source !== 'owner' ? (
                <span data-testid="card-source">
                  <SourceTag source={task.source} projectName={projectName} tag={false} />
                </span>
              ) : null}
              {ms ? (
                <EntityLink
                  to={slug && task.milestone_id ? { kind: 'milestone', project: slug, id: task.milestone_id } : null}
                >
                  {ms}
                </EntityLink>
              ) : null}
              {meta.mode && task.mode !== 'any' ? <GlossaryTerm term="run mode">{task.mode}</GlossaryTerm> : null}
              {task.type !== 'feature' ? <span>{task.type}</span> : null}
              {meta.deps ? <span>{meta.deps}</span> : null}
              {files ? (
                <span className="inline-flex items-center gap-0.5" aria-label={plural(files, 'attachment')}>
                  <Paperclip size={11} aria-hidden="true" />
                  {files}
                </span>
              ) : null}
              <CostMark cost={cost} />
              {attempts ? <span>{`attempt ${attempts}/${task.max_attempts}`}</span> : null}
              {task.labels.slice(0, 3).map((l) => (
                <span key={l} className="max-w-[120px] truncate">
                  {`#${l}`}
                </span>
              ))}
            </div>
          ) : null}
          {wait ? <OwnerWaitNote wait={wait} compact={compact} /> : null}
          {followup ? <FollowupNote followup={followup} compact={compact} /> : null}
          {nowhere && task.status === 'ready' ? <ModeNowhereNote text={nowhere} compact={compact} /> : null}
        </>
      )}
    </article>
  );
}

/** "● dev run 1a2b3c4d · pi5-master": the run working on a task and its node (VM-397, DESIGN §4 TaskCard meta). */
export function LiveMark({
  live,
  links = true,
}: {
  live: LiveRun;
  /** The run and node as links (VM-2158). */ links?: boolean;
}) {
  const { run, node, down } = live;
  const slug = useParams<{ slug: string }>().slug;
  // Simple mode (VM-2199): "working" links the run; no run mode, run id or node name.
  const simple = useSimple();
  const mode = simple ? 'simple' : 'expert';
  const runLink = (
    <EntityLink to={links && slug ? { kind: 'run', project: slug, id: run.id, mode: run.mode } : null}>
      {simple ? 'working' : `${run.mode} ${shortRun(run.id)}`}
    </EntityLink>
  );
  // Its node stopped reporting (VM-683): red text, a still grey dot and "offline", as the chat's 'node offline' pill.
  return (
    <span
      data-testid="live-run"
      data-node-down={down ? '' : undefined}
      className={`inline-flex min-w-0 items-center gap-1 font-mono text-[11px] ${down ? 'text-red' : 'text-ac'}`}
      title={
        down
          ? `${plainTerm(run.mode, mode)} ${shortRun(run.id)} is ${run.status}, but its ${nodeDownText(down, mode)}`
          : `${plainTerm(run.mode, mode)} ${shortRun(run.id)} is ${run.status} on ${node}`
      }
    >
      <span
        className={`size-1.5 shrink-0 rounded-full ${down ? 'bg-tx3' : 'animate-pulse bg-ac'}`}
        aria-hidden="true"
      />
      {/* The warning first (its node is named in the tooltip and the header): a narrow card cuts the end of the line. */}
      <span className="min-w-0 truncate">
        {down ? (
          <>
            {`${plainTerm('node offline', mode)} · `}
            {runLink}
          </>
        ) : simple ? (
          runLink
        ) : (
          <>
            {runLink}
            {' · '}
            <EntityLink to={links && run.node_id ? { kind: 'node', id: run.node_id } : null}>{node}</EntityLink>
          </>
        )}
      </span>
    </span>
  );
}

/** What the owner has to do for a waiting card (task VM-339): the item's kind and first step, the wait's age, a link. */
/** "⚠ no node runs design tasks" on a ready card (task VM-770): links to the nodes, where Placement allows modes. */
function ModeNowhereNote({ text, compact = false }: { text: string; compact?: boolean }) {
  return (
    <Link
      to="/nodes"
      onClick={(e) => e.stopPropagation()}
      onPointerDown={(e) => e.stopPropagation()}
      title={`${text} — allow the mode on a node: node page → Placement → Allowed modes`}
      data-testid="mode-nowhere"
      className={`flex min-w-0 items-start gap-1.5 rounded text-[12px] leading-4 text-yellow hover:underline ${compact ? 'mt-1' : 'mt-1.5'}`}
    >
      <TriangleAlert size={12} aria-hidden="true" className="mt-0.5 shrink-0" />
      <span className="min-w-0 flex-1 break-words">{text}</span>
    </Link>
  );
}

function OwnerWaitNote({ wait, compact = false }: { wait: OwnerWait; compact?: boolean }) {
  return (
    <Link
      to={`/inbox?item=${wait.item_id}`}
      onClick={(e) => e.stopPropagation()}
      onPointerDown={(e) => e.stopPropagation()}
      title={`${wait.note} — open the inbox item`}
      data-testid="owner-wait-note"
      className={`flex min-w-0 items-start gap-1.5 rounded text-[12px] leading-4 text-tx2 hover:text-tx hover:underline ${compact ? 'mt-1' : 'mt-1.5'}`}
    >
      <Inbox size={12} aria-hidden="true" className="mt-0.5 shrink-0 text-yellow" />
      <span className="min-w-0 flex-1">
        <span className={`break-words ${compact ? 'line-clamp-1' : 'line-clamp-2'}`}>{wait.note}</span>
        <span className="font-mono text-[11px] text-tx3">{waitingAge(wait.since)}</span>
      </span>
    </Link>
  );
}

/**
 * The ⋮ menu of a card or list row: "Move to…" every legal destination (the same status actions a drop runs; cards
 * only) and Start a run… / the run holding the task (task VM-499); keyboard and touch friendly.
 */
const MENU_ITEM =
  'flex h-8 w-full items-center gap-2 px-3 text-start text-[13px] hover:bg-s2 focus-visible:bg-s2 focus-visible:outline-none max-md:h-11';

function MoveMenu({
  task,
  onMove,
  onMenu,
  className,
}: {
  task: BoardTask;
  onMove?: ((to: TaskStatus) => void) | undefined;
  /** Phones (VM-1629): a 44 px ⋮ that opens the Move/Run sheet. */
  onMenu?: (() => void) | undefined;
  className: string;
}) {
  const [at, setAt] = useState<{ top: number; right: number; up: boolean } | null>(null);
  const run = useContext(StartRunContext);
  const offer = run ? startOffer(task, run.project, run.held.get(task.id)) : null;
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const targets = at ? moveTargets(task) : [];
  useEffect(() => {
    if (!at) return;
    menu.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
    const close = (e: Event) => {
      if (e.type === 'keydown' && (e as globalThis.KeyboardEvent).key !== 'Escape') return;
      if (e.type === 'pointerdown' && menu.current?.contains(e.target as Node)) return;
      if (e.type === 'pointerdown' && button.current?.contains(e.target as Node)) return;
      setAt(null);
      if (e.type === 'keydown') button.current?.focus();
    };
    window.addEventListener('pointerdown', close);
    window.addEventListener('keydown', close);
    window.addEventListener('scroll', close, true);
    window.addEventListener('resize', close);
    return () => {
      window.removeEventListener('pointerdown', close);
      window.removeEventListener('keydown', close);
      window.removeEventListener('scroll', close, true);
      window.removeEventListener('resize', close);
    };
  }, [at]);
  // Measured once shown: a menu that would run under the screen's bottom (the phone tab bar) opens upwards.
  useLayoutEffect(() => {
    if (!at || at.up) return;
    const m = menu.current?.getBoundingClientRect();
    const b = button.current?.getBoundingClientRect();
    if (!m || !b) return;
    const floor = window.innerHeight - (window.matchMedia?.(PHONE_QUERY).matches ? 72 : 8);
    if (m.bottom > floor && b.top - m.height > 8) setAt({ top: b.top - 4, right: at.right, up: true });
  }, [at]);
  const open = () => {
    const r = button.current?.getBoundingClientRect();
    if (!r) return;
    const up = r.bottom + 260 > window.innerHeight;
    setAt({ top: up ? r.top - 4 : r.bottom + 4, right: window.innerWidth - r.right, up });
  };
  if (onMenu) {
    return (
      <span className={`shrink-0 ${className}`}>
        <button
          type="button"
          aria-label={`Move ${task.key} to…`}
          aria-haspopup="dialog"
          title="Move to… / Start run"
          onClick={onMenu}
          className="inline-flex size-11 items-center justify-center rounded-md text-tx3 hover:bg-s3 hover:text-tx"
        >
          <EllipsisVertical size={16} aria-hidden="true" />
        </button>
      </span>
    );
  }
  // A list row without a run to offer has nothing in its menu.
  if (!onMove && !offer) return null;
  return (
    <span className={`shrink-0 ${className}`}>
      <button
        ref={button}
        type="button"
        aria-label={onMove ? `Move ${task.key} to…` : `Actions for ${task.key}`}
        aria-haspopup="menu"
        aria-expanded={at !== null}
        title={onMove ? 'Move to… / Start run' : 'Start run'}
        onClick={() => (at ? setAt(null) : open())}
        className="-my-1 -mr-1 inline-flex size-7 items-center justify-center rounded text-tx3 hover:bg-s3 hover:text-tx max-md:size-9"
      >
        <EllipsisVertical size={14} aria-hidden="true" />
      </button>
      {at ? (
        <div
          ref={menu}
          role="menu"
          aria-label={`${task.key} actions`}
          className="fixed z-50 w-48 rounded-lg border border-bd bg-s1 py-1 shadow-xl"
          style={{ right: at.right, ...(at.up ? { bottom: window.innerHeight - at.top } : { top: at.top }) }}
          onKeyDown={(e) => {
            if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
            e.preventDefault();
            const items = [...(menu.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])];
            const i = items.indexOf(document.activeElement as HTMLElement);
            items[(i + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length]?.focus();
          }}
        >
          {onMove ? (
            <>
              <p className="px-3 pt-1 pb-1.5 text-[11px] font-semibold tracking-wide text-tx3 uppercase">Move to</p>
              {targets.length === 0 ? (
                <p className="px-3 py-1.5 text-[12px] text-tx3">
                  No moves from {STATUS_LABEL[task.status].toLowerCase()}.
                </p>
              ) : (
                targets.map((s) => (
                  <button
                    key={s}
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setAt(null);
                      onMove(s);
                    }}
                    className={MENU_ITEM}
                  >
                    <span
                      className="size-2 shrink-0 rounded-[2px]"
                      style={{ background: toneVar(statusTone(s)) }}
                      aria-hidden="true"
                    />
                    {STATUS_LABEL[s]}
                  </button>
                ))
              )}
            </>
          ) : null}
          {offer ? (
            <>
              {onMove ? <div className="my-1 border-t border-bd" /> : null}
              <p className="px-3 pt-1 pb-1.5 text-[11px] font-semibold tracking-wide text-tx3 uppercase">Run</p>
              {offer.kind === 'held' ? (
                <Link
                  role="menuitem"
                  to={runPath(run!.project, offer.run.id)}
                  onClick={() => setAt(null)}
                  className={MENU_ITEM}
                >
                  <Play size={12} aria-hidden="true" className="shrink-0 text-blue" />
                  {`Open the ${offer.run.mode} run`}
                </Link>
              ) : (
                <button
                  type="button"
                  role="menuitem"
                  disabled={offer.kind === 'refused'}
                  title={offer.kind === 'refused' ? offer.reason : undefined}
                  onClick={() => {
                    setAt(null);
                    run!.start(task);
                  }}
                  className={`${MENU_ITEM} disabled:cursor-not-allowed disabled:opacity-50`}
                >
                  <Play size={12} aria-hidden="true" className="shrink-0 text-blue" />
                  {START_RUN_LABEL}
                </button>
              )}
              {offer.kind === 'refused' ? <p className="px-3 pb-1.5 text-[12px] text-tx3">{offer.reason}</p> : null}
            </>
          ) : null}
        </div>
      ) : null}
    </span>
  );
}

/**
 * Phones (VM-1629, design VM-1598 §2): a card's Move/Run sheet — every legal move, start a run (or open the one holding
 * the task) and open the task, as 48 px rows instead of the 28 px ⋮ menu.
 */
function MoveSheet({
  task,
  onMove,
  onOpen,
  onClose,
}: {
  task: BoardTask;
  onMove: (to: TaskStatus) => void;
  onOpen: () => void;
  onClose: () => void;
}) {
  const run = useContext(StartRunContext);
  const offer = run ? startOffer(task, run.project, run.held.get(task.id)) : null;
  const targets = moveTargets(task);
  return (
    <Sheet title={task.key} label={`${task.key} actions`} onClose={onClose}>
      <p className="line-clamp-2 px-4 pb-2 text-[13px] text-tx2">{task.title}</p>
      <p className={SHEET_LABEL}>Move to</p>
      {targets.length === 0 ? (
        <p className="px-4 py-2 text-[13px] text-tx3">No moves from {STATUS_LABEL[task.status].toLowerCase()}.</p>
      ) : (
        <div role="group" aria-label="Move to">
          {targets.map((s) => (
            <button key={s} type="button" onClick={() => onMove(s)} className={SHEET_ROW}>
              <span
                className="size-2.5 shrink-0 rounded-[2px]"
                style={{ background: toneVar(statusTone(s)) }}
                aria-hidden="true"
              />
              {STATUS_LABEL[s]}
            </button>
          ))}
        </div>
      )}
      {offer ? (
        <>
          <p className={SHEET_LABEL}>Run</p>
          {offer.kind === 'held' ? (
            <Link to={runPath(run!.project, offer.run.id)} onClick={onClose} className={SHEET_ROW}>
              <Play size={14} aria-hidden="true" className="shrink-0 text-blue" />
              {`Open the ${offer.run.mode} run`}
            </Link>
          ) : (
            <button
              type="button"
              disabled={offer.kind === 'refused'}
              onClick={() => {
                onClose();
                run!.start(task);
              }}
              className={`${SHEET_ROW} disabled:cursor-not-allowed disabled:opacity-50`}
            >
              <Play size={14} aria-hidden="true" className="shrink-0 text-blue" />
              {START_RUN_LABEL}
            </button>
          )}
          {offer.kind === 'refused' ? <p className="px-4 pb-1.5 text-[12px] text-tx3">{offer.reason}</p> : null}
        </>
      ) : null}
      <div className="mt-1 border-t border-bd" />
      <button type="button" onClick={onOpen} className={SHEET_ROW}>
        <PanelRight size={14} aria-hidden="true" className="shrink-0 text-tx3" />
        Open the task
      </button>
    </Sheet>
  );
}

/** `onNew` null: a project in the trash. `inMessage`: the toolbar has no + Task, so the message has it. */
function NoTasksYet({ onNew, inMessage }: { onNew: (() => void) | null; inMessage: boolean }) {
  if (!onNew) return <EmptyState title="No tasks" />;
  return (
    <EmptyState
      title="No tasks yet"
      action={
        inMessage ? (
          <Button kind="primary" onClick={onNew}>
            <Plus size={14} aria-hidden="true" /> Task
          </Button>
        ) : null
      }
    >
      Add the first one, or ask the project controller to plan the work.
    </EmptyState>
  );
}

/** Rows (or cards) rendered at once: a project has thousands of closed tasks. */
const ROWS = 200;
const MORE = 'h-9 w-full shrink-0 rounded-md text-[12px] text-blue hover:underline max-md:h-11';

function useRowLimit<T>(items: readonly T[]) {
  const [limit, setLimit] = useState(ROWS);
  const hidden = Math.max(0, items.length - limit);
  return { shown: hidden ? items.slice(0, limit) : [...items], hidden, onMore: () => setLimit(limit + ROWS) };
}

/** The next rows of a long list. */
function MoreRows({ hidden, onMore }: { hidden: number; onMore: () => void }) {
  if (!hidden) return null;
  return (
    <button type="button" onClick={onMore} className={MORE}>
      {`Show ${Math.min(hidden, ROWS)} more of ${hidden}`}
    </button>
  );
}

/** The selected rows of the list, what a changed filter took out of them, and the last step's result (VM-2825). */
function useTaskSelection(shown: readonly string[]) {
  const [state, setState] = useState<{ selected: ReadonlySet<string>; hidden: number; outcome: Outcome | null }>({
    selected: new Set(),
    hidden: 0,
    outcome: null,
  });
  /** The last ticked row: where a Shift range starts. */
  const anchor = useRef<string | null>(null);
  const key = shown.join(',');
  useEffect(() => {
    setState((s) => {
      const { kept, hidden } = stillShown(s.selected, shown);
      return hidden ? { ...s, selected: kept, hidden } : s;
    });
  }, [key]);
  const clear = () => {
    anchor.current = null;
    setState({ selected: new Set(), hidden: 0, outcome: null });
  };
  const live = useRef(clear);
  live.current = clear;
  const active = state.selected.size > 0;
  useEffect(() => {
    if (!active) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      // What is open on top closes first; Escape in the search field empties that.
      if (document.querySelector('[role="dialog"],[role="menu"],[aria-label="Task details"]')) return;
      if ((e.target as Element | null)?.matches?.('input:not([type="checkbox"]),textarea,select')) return;
      live.current();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [active]);
  return {
    ...state,
    clear,
    all: (on: boolean) => setState({ selected: new Set(on ? shown : []), hidden: 0, outcome: null }),
    toggle: (id: string, shift: boolean) => {
      const range = shift ? rangeIds(shown, anchor.current, id) : [id];
      anchor.current = id;
      setState((s) => {
        const selected = new Set(s.selected);
        const on = !selected.has(id);
        for (const x of range) {
          if (on) selected.add(x);
          else selected.delete(x);
        }
        return { selected, hidden: 0, outcome: null };
      });
    },
    /** A step ended: only what it refused stays selected. */
    done: (outcome: Outcome) => setState({ selected: new Set(outcome.refused.map((r) => r.id)), hidden: 0, outcome }),
  };
}

/** The list view: sortable rows, each with a check box for changing several tasks at once (VM-2825). */
function TaskList({
  project,
  tasks,
  milestones,
  labels,
  lanes,
  msKey,
  projectName,
  onOpen,
  older,
  onOlder,
  onSelecting,
  empty,
}: {
  project: Project;
  tasks: BoardTask[];
  milestones: MilestoneView[];
  labels: string[];
  lanes: LaneView[];
  msKey: Map<string, string>;
  projectName: (id: string) => string | undefined;
  onOpen: (t: BoardTask) => void;
  /** Older closed tasks left out of the rows; `onOlder` lists them. */
  older: number;
  onOlder: () => void;
  /** Rows are being selected: the bar's label choices need every task. */
  onSelecting: () => void;
  /** In place of the rows when there are none; the bar stays (the result of a delete). */
  empty: ReactNode;
}) {
  // The milestone column only when a listed task has one (VM-424: a column of '—' said nothing).
  const withMs = tasks.some((t) => t.milestone_id && msKey.has(t.milestone_id));
  const grid = withMs
    ? 'grid grid-cols-[72px_minmax(0,1fr)_96px_40px_76px_minmax(0,140px)_80px] items-center gap-3'
    : 'grid grid-cols-[72px_minmax(0,1fr)_96px_40px_minmax(0,140px)_80px] items-center gap-3';
  const slug = useParams<{ slug: string }>().slug;
  const laneOf = useContext(LaneContext);
  const waits = useContext(OwnerWaits);
  const followups = useContext(Followups);
  const lives = useContext(LiveRuns);
  // Sortable columns (VM-1015): default newest update first; status by its meaningful order.
  const table = useTableSort<BoardTask>({
    key: { value: (t) => t.key },
    title: { value: (t) => t.title.toLowerCase() },
    status: { value: (t) => statusRank(t.status) },
    prio: { value: (t) => t.priority },
    milestone: { value: (t) => (t.milestone_id ? (msKey.get(t.milestone_id) ?? null) : null) },
    source: { value: (t) => sourceLabel(t.source, projectName) },
    time: { value: (t) => t.updated_at, first: 'desc' },
  });
  const sortProps = { sort: table.sort, onSort: table.toggle };
  const rows = table.sorted(tasks);
  const limit = useRowLimit(rows);
  const ids = rows.map((t) => t.id);
  const pick = useTaskSelection(ids);
  const step = useBulkStep(project, pick.done);
  const refusal = bulkRefusal(useMe().data?.scope);
  const isPhone = useMediaQuery(PHONE_QUERY);
  const selecting = pick.selected.size > 0;
  useEffect(() => {
    if (selecting) onSelecting();
    // `onSelecting` is recreated every render.
  }, [selecting]);
  const press = useLongPress<string>((id) => {
    navigator.vibrate?.(20);
    // The click of this press goes to whatever is under the finger by then, also to the bar that just opened.
    const eat = (e: Event) => {
      e.preventDefault();
      e.stopPropagation();
    };
    window.addEventListener('click', eat, { capture: true, once: true });
    window.addEventListener('pointerdown', () => window.removeEventListener('click', eat, true), {
      capture: true,
      once: true,
    });
    pick.toggle(id, false);
  });
  /** Phones: a long press starts the selection; from then on a tap on a row ticks it instead of opening the task. */
  const onRowClick = (e: ReactMouseEvent<HTMLElement>, id: string) => {
    if (!isPhone || !selecting) return;
    if ((e.target as Element).closest('[data-testid="bulk-check"],[aria-haspopup],[role="menu"]')) return;
    e.preventDefault();
    e.stopPropagation();
    pick.toggle(id, false);
  };
  const bar = (
    <TaskBulkBar
      selected={rows.filter((t) => pick.selected.has(t.id))}
      shown={rows.length}
      hidden={pick.hidden}
      outcome={pick.outcome}
      busy={step.isPending}
      refusal={refusal}
      milestones={milestones}
      labels={labels}
      lanes={lanes}
      onStep={(s) => step.mutate({ step: s, tasks: rows.filter((t) => pick.selected.has(t.id)), lanes })}
      onUndo={() => pick.outcome?.undo && step.mutate({ undo: pick.outcome })}
      onAll={() => pick.all(true)}
      onClose={pick.clear}
    />
  );
  const more = older ? (
    <button type="button" onClick={onOlder} className={MORE}>
      {`Show ${plural(older, 'older closed task')}`}
    </button>
  ) : null;
  if (!rows.length) {
    return (
      <>
        {more ?? empty}
        {bar}
      </>
    );
  }
  return (
    <>
      <Card className={pick.outcome ? 'max-md:mb-64' : selecting ? 'max-md:mb-44' : ''}>
        <div className="flex items-center border-b border-bd pl-1 max-lg:hidden">
          <SelectBox
            state={checkState(ids, pick.selected)}
            label={`Select all ${rows.length} shown tasks`}
            onChange={(on) => pick.all(on)}
          />
          <div
            className={`${grid} min-w-0 flex-1 py-2 pr-12 pl-2 text-[11px] font-semibold tracking-wide text-tx3 uppercase`}
          >
            <SortCell label="Key" k="key" {...sortProps} />
            <SortCell label="Title" k="title" {...sortProps} />
            <SortCell label="Status" k="status" {...sortProps} />
            <SortCell label="Prio" k="prio" {...sortProps} />
            {withMs ? <SortCell label="Milestone" k="milestone" {...sortProps} /> : null}
            <SortCell label="Source" k="source" {...sortProps} />
            <SortCell className="text-right" label="Updated" k="time" right {...sortProps} />
          </div>
        </div>
        <ul className="divide-y divide-bd">
          {limit.shown.map((t) => {
            const flags = taskFlags(t).filter((f) => f.label !== t.status);
            const lane = laneOf.get(t.id);
            const wait = waits.get(t.id);
            const followup = followups.get(t.id);
            const live = lives.get(t.id);
            return (
              <li key={t.id} className={wait ? 'relative border-l-[3px] border-l-yellow bg-yellow/10' : 'relative'}>
                {/* The row pattern (task 534, VM-2158): the key opens the task, a click on the row's plain text forwards to
                  it, and the milestone, source and live run inside are links of their own. */}
                <div
                  {...rowProps()}
                  {...press.bind(t.id)}
                  onClickCapture={(e) => onRowClick(e, t.id)}
                  // The phone's own long-press menu would cover the selection.
                  onContextMenu={(e) => press.fired() && e.preventDefault()}
                  className={`${ROW} flex min-w-0 items-center max-md:select-none max-md:[-webkit-touch-callout:none] md:pl-1 ${
                    pick.selected.has(t.id) ? 'bg-s2' : ''
                  }`}
                >
                  <span className={selecting ? '' : 'max-md:hidden'}>
                    <SelectBox
                      state={pick.selected.has(t.id) ? 'all' : 'none'}
                      label={`Select ${t.key}`}
                      onChange={(_, shift) => pick.toggle(t.id, shift)}
                    />
                  </span>
                  <div
                    className={`${grid} min-w-0 flex-1 py-2.5 pl-2 ${selecting ? '' : 'max-md:pl-4'} text-start text-[13px] max-lg:grid-cols-[minmax(0,1fr)_auto] max-lg:gap-y-1`}
                  >
                    <RowButton
                      onClick={() => onOpen(t)}
                      aria-label={`${t.key} ${t.title}`}
                      className="justify-self-start text-start font-mono text-[12px] text-tx3 max-lg:order-1"
                    >
                      {t.key}
                    </RowButton>
                    <span className="min-w-0 max-lg:order-3 max-lg:col-span-2">
                      <span className="line-clamp-2 break-words">{t.title}</span>
                      {flags.length || lane || live ? (
                        <span className="mt-0.5 flex flex-wrap items-center gap-1">
                          {lane ? <LaneBadge lane={lane} /> : null}
                          {live ? <LiveMark live={live} /> : null}
                          {flags.map((f) => (
                            <Pill key={f.label} tone={f.tone}>
                              {f.label}
                            </Pill>
                          ))}
                        </span>
                      ) : null}
                    </span>
                    <span className="max-lg:order-2 max-lg:justify-self-end">
                      <StatusPill status={t.status} />
                    </span>
                    <span className="max-lg:order-4">
                      <Pill tone={priorityTone(t.priority)} mono>
                        {`P${t.priority}`}
                      </Pill>
                    </span>
                    {withMs ? (
                      <span className="truncate font-mono text-[12px] text-tx3 max-lg:hidden">
                        {t.milestone_id && msKey.get(t.milestone_id) ? (
                          <EntityLink to={slug ? { kind: 'milestone', project: slug, id: t.milestone_id } : null}>
                            {msKey.get(t.milestone_id)}
                          </EntityLink>
                        ) : (
                          '—'
                        )}
                      </span>
                    ) : null}
                    <span className="min-w-0 truncate max-lg:hidden">
                      <SourceTag source={t.source} projectName={projectName} />
                    </span>
                    <span className="text-right text-[12px] text-tx3 max-lg:order-5 max-lg:text-right">
                      {ago(t.updated_at)}
                    </span>
                  </div>
                  <span className="flex w-12 shrink-0 justify-center">
                    <MoveMenu task={t} className="" />
                  </span>
                </div>
                {wait ? (
                  <div className="px-4 pb-2.5 -mt-1">
                    <OwnerWaitNote wait={wait} />
                  </div>
                ) : null}
                {followup ? (
                  <div className="px-4 pb-2.5 -mt-1">
                    <FollowupNote followup={followup} />
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
        <MoreRows {...limit} />
        {limit.hidden ? null : more}
      </Card>
      {bar}
    </>
  );
}
