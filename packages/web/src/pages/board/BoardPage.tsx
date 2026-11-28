/**
 * Project · Board (task 63, DESIGN §5 `Board`): toolbar (Kanban / List, milestone, source, label, mode, search,
 * + Task), Kanban columns by status (horizontal scroll; blocked / waiting / rejected / owner review as card flags),
 * a list view, drag a card to another column to run the one status action that gets it there (illegal drops are
 * refused before any request), the task drawer (`?task=KEY`) and the create / edit dialog. Filters and the open
 * task live in the URL.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { MilestoneView, Project, Task, TaskAction, TaskStatus } from '@vibem/shared';
import { Clock, Plus, Search } from 'lucide-react';
import { useCallback, useContext, useEffect, useRef, useState, type DragEvent, type KeyboardEvent } from 'react';
import { useSearchParams } from 'react-router';
import { api, errorMessage } from '../../lib/api.js';
import { ago } from '../../ui/format.js';
import { Card, Chip, EmptyState, Note, Pill, StatusPill } from '../../ui/kit.js';
import { useProjectMap } from '../../ui/projects.js';
import { Segmented, Tag } from '../controls.js';
import { milestonesKey } from '../ProjectsPage.js';
import { NotePrompt, TaskDrawer } from './TaskDrawer.js';
import { TaskFormDialog } from './TaskForm.js';
import {
  LaneBadge,
  LaneContext,
  LanesPanel,
  laneIndex,
  RunsByLane,
  SwimlaneBoard,
  useLanes,
  useMaxLanes,
  useProjectRuns,
} from './Lanes.js';
import {
  allLabels,
  boardColumns,
  boardKey,
  byStatus,
  groupByStatus,
  clearedFilters,
  isFiltered,
  loadBoard,
  matchesFilter,
  moveFor,
  moveTask,
  parseFilter,
  priorityTone,
  SOURCE_KINDS,
  sourceLabel,
  STATUS_LABEL,
  TASK_MODES,
  taskFlags,
  upsert,
  type BoardFilter,
} from './model.js';

export type BoardView = 'kanban' | 'list' | 'lanes';

export function useBoardTasks(projectId: string) {
  return useQuery({ queryKey: boardKey(projectId), queryFn: () => loadBoard(projectId) });
}

export function useMilestones(projectId: string) {
  return useQuery({
    queryKey: milestonesKey(projectId),
    queryFn: async () =>
      (
        (await api.ops.listMilestones({ params: { id: projectId }, query: { limit: 100 } as never })) as {
          items: MilestoneView[];
        }
      ).items,
    staleTime: 60_000,
  });
}

/** Move a task with an optimistic update of the board cache (rolled back on error). */
export function useMoveTask(projectId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ task, to, note }: { task: Task; to: TaskStatus; note?: string }) => moveTask(task, to, note),
    onMutate: async ({ task, to }) => {
      await client.cancelQueries({ queryKey: boardKey(projectId) });
      const before = client.getQueryData<Task[]>(boardKey(projectId));
      client.setQueryData<Task[]>(boardKey(projectId), (l) => upsert(l, { ...task, status: to }));
      return { before };
    },
    onError: (_e, _v, ctx) => {
      if (ctx?.before) client.setQueryData(boardKey(projectId), ctx.before);
    },
    onSuccess: (t) => client.setQueryData<Task[]>(boardKey(projectId), (l) => upsert(l, t)),
    onSettled: () => void client.invalidateQueries({ queryKey: ['tasks'] }),
  });
}

export function BoardPage({ project }: { project: Project }) {
  const [params, setParams] = useSearchParams();
  const lanes = useLanes(project.id);
  const maxLanes = useMaxLanes(project.id);
  const runs = useProjectRuns(project.id);
  const openLanes = lanes.data ?? [];
  const rawView = params.get('view');
  // The swimlane view (task 476) exists while lanes are open.
  const view: BoardView =
    rawView === 'list' ? 'list' : rawView === 'lanes' && openLanes.length > 0 ? 'lanes' : 'kanban';
  const filter = parseFilter(params);
  const openKey = params.get('task');
  const [form, setForm] = useState<{ task: Task | null } | null>(null);
  const [pending, setPending] = useState<{ task: Task; to: TaskStatus; action: TaskAction } | null>(null);
  const tasks = useBoardTasks(project.id);
  const milestones = useMilestones(project.id);
  const move = useMoveTask(project.id);
  const projects = useProjectMap();

  const set = (key: string, value: string | null) => {
    const next = new URLSearchParams(params);
    if (value === null || value === '') next.delete(key);
    else next.set(key, value);
    setParams(next, { replace: key !== 'task' });
  };
  // `?new=1` (command palette "Create task in …", task 385) opens the new-task form once.
  const wantsNew = params.get('new') === '1';
  useEffect(() => {
    if (!wantsNew) return;
    setForm({ task: null });
    set('new', null);
    // `set` is recreated every render; the effect only reacts to the flag.
  }, [wantsNew]);
  const all = tasks.data ?? [];
  const shown = all.filter((t) => matchesFilter(t, filter));
  const open = openKey ? all.find((t) => t.key === openKey || t.id === openKey) : undefined;
  const ms = [...(milestones.data ?? [])].sort((a, b) => a.order - b.order);
  const msKey = new Map(ms.map((m) => [m.id, m.key]));
  const projectName = (id: string) => projects.get(id)?.slug;

  const drop = (task: Task, to: TaskStatus) => {
    const m = moveFor(task, to);
    if (!m.ok) return;
    if (m.note) setPending({ task, to, action: m.action });
    else move.mutate({ task, to });
  };

  return (
    <LaneContext.Provider value={laneIndex(openLanes)}>
      <div className="flex flex-col gap-3">
        <LanesPanel
          project={project}
          lanes={openLanes}
          maxLanes={maxLanes}
          runs={runs.data ?? []}
          tasks={all}
          milestones={ms}
        />
        <Toolbar
          view={view}
          hasLanes={openLanes.length > 0}
          filter={filter}
          set={set}
          clear={() => setParams(clearedFilters(params), { replace: true })}
          milestones={ms}
          labels={allLabels(all)}
          count={shown.length}
          total={all.filter((t) => filter.showCancelled || t.status !== 'cancelled').length}
          onNew={() => setForm({ task: null })}
        />
        {move.error ? (
          <p role="alert" className="text-[13px] text-red">
            {errorMessage(move.error)}
          </p>
        ) : null}
        {tasks.error ? (
          <Note tone="red">{errorMessage(tasks.error)}</Note>
        ) : tasks.isPending ? (
          <Note>Loading tasks…</Note>
        ) : all.length === 0 ? (
          <EmptyState title="No tasks yet">
            Add one with <span className="font-semibold">+ Task</span>, or ask the project controller to plan the work.
          </EmptyState>
        ) : view === 'lanes' ? (
          <>
            <SwimlaneBoard lanes={openLanes} tasks={shown} runs={runs.data ?? []} onOpen={(t) => set('task', t.key)} />
            <RunsByLane lanes={openLanes} runs={runs.data ?? []} tasks={all} />
          </>
        ) : view === 'kanban' ? (
          <Kanban
            tasks={shown}
            showCancelled={filter.showCancelled}
            msKey={msKey}
            projectName={projectName}
            onOpen={(t) => set('task', t.key)}
            onDrop={drop}
          />
        ) : shown.length === 0 ? (
          <EmptyState title="No task matches">Try other filters.</EmptyState>
        ) : (
          <TaskList tasks={shown} msKey={msKey} projectName={projectName} onOpen={(t) => set('task', t.key)} />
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
        {pending ? (
          <NotePrompt
            task={pending.task}
            action={pending.action}
            onCancel={() => setPending(null)}
            onConfirm={(note) => {
              move.mutate({ task: pending.task, to: pending.to, note });
              setPending(null);
            }}
          />
        ) : null}
      </div>
    </LaneContext.Provider>
  );
}

function Toolbar({
  view,
  hasLanes,
  filter,
  set,
  clear,
  milestones,
  labels,
  count,
  total,
  onNew,
}: {
  view: BoardView;
  hasLanes: boolean;
  filter: BoardFilter;
  set: (key: string, value: string | null) => void;
  clear: () => void;
  milestones: MilestoneView[];
  labels: string[];
  count: number;
  total: number;
  onNew: () => void;
}) {
  const select = 'h-8 min-w-0 max-w-[180px] rounded-md border border-bd bg-s1 px-2 text-[12px] text-tx max-md:h-10';
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <Segmented<BoardView>
          label="View"
          value={view}
          options={hasLanes ? ['kanban', 'lanes', 'list'] : ['kanban', 'list']}
          labels={{ kanban: 'Kanban', lanes: 'Lanes', list: 'List' }}
          onChange={(v) => set('view', v === 'kanban' ? null : v)}
        />
        <label className="relative flex min-w-0 flex-1 items-center max-md:order-last max-md:basis-full sm:max-w-[280px]">
          <Search size={14} className="pointer-events-none absolute left-2.5 text-tx3" aria-hidden="true" />
          <input
            type="search"
            aria-label="Search tasks"
            placeholder="Search key, title, text"
            value={filter.q}
            onChange={(e) => set('q', e.target.value)}
            className="h-8 w-full rounded-md border border-bd bg-s1 pr-2 pl-8 text-[12px] text-tx placeholder:text-tx3 max-md:h-10"
          />
        </label>
        <span className="text-[12px] text-tx3">
          {count === total ? `${total} task${total === 1 ? '' : 's'}` : `${count} of ${total}`}
        </span>
        <button
          type="button"
          onClick={onNew}
          className="ml-auto inline-flex h-8 items-center gap-1.5 rounded-md bg-ac px-3 text-[13px] font-semibold text-ac-tx hover:bg-ac2 max-md:h-10"
        >
          <Plus size={14} aria-hidden="true" /> Task
        </button>
      </div>
      <div className="flex flex-wrap items-center gap-2">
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
        </select>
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
        </select>
        <select
          aria-label="Label"
          value={filter.label ?? ''}
          onChange={(e) => set('label', e.target.value)}
          className={select}
        >
          <option value="">All labels</option>
          {labels.map((l) => (
            <option key={l} value={l}>
              {l}
            </option>
          ))}
        </select>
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
        </select>
        <Chip active={filter.showCancelled} onClick={() => set('cancelled', filter.showCancelled ? null : '1')}>
          Cancelled
        </Chip>
        {isFiltered(filter) ? (
          <button
            type="button"
            onClick={clear}
            className="h-8 rounded-md px-2 text-[12px] text-blue hover:underline max-md:h-10"
          >
            Clear filters
          </button>
        ) : null}
      </div>
    </div>
  );
}

function Kanban({
  tasks,
  showCancelled,
  msKey,
  projectName,
  onOpen,
  onDrop,
}: {
  tasks: Task[];
  showCancelled: boolean;
  msKey: Map<string, string>;
  projectName: (id: string) => string | undefined;
  onOpen: (t: Task) => void;
  onDrop: (t: Task, to: TaskStatus) => void;
}) {
  const groups = groupByStatus(tasks);
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const [dragging, setDragging] = useState<Task | null>(null);
  const [over, setOver] = useState<TaskStatus | null>(null);
  const columns = boardColumns(showCancelled);
  const strip = useRef<HTMLDivElement>(null);
  const [moreRight, setMoreRight] = useState(false);
  const updateCue = useCallback(() => {
    const el = strip.current;
    if (el) setMoreRight(el.scrollLeft + el.clientWidth < el.scrollWidth - 4);
  }, []);
  useEffect(() => {
    const el = strip.current;
    if (!el) return;
    updateCue();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(updateCue);
    ro.observe(el);
    return () => ro.disconnect();
  }, [updateCue, columns.length]);
  // Bring the first non-empty column into view once (phones show ~1 column, so an empty backlog would make the board
  // look empty). Horizontal scroll of the strip only — the page itself never scrolls.
  const firstFilled = columns.find((s) => (groups.get(s)?.length ?? 0) > 0);
  const scrolled = useRef(false);
  useEffect(() => {
    if (scrolled.current || !firstFilled) return;
    scrolled.current = true;
    const el = strip.current;
    const col = el?.querySelector<HTMLElement>(`[data-status="${firstFilled}"]`);
    if (!el || !col) return;
    const box = el.getBoundingClientRect();
    const c = col.getBoundingClientRect();
    if (c.left >= box.left && c.right <= box.right) return;
    scrollToColumn(el, col);
  }, [firstFilled]);
  const jump = (status: TaskStatus) => {
    const el = strip.current;
    const col = el?.querySelector<HTMLElement>(`[data-status="${status}"]`);
    if (el && col) scrollToColumn(el, col);
  };
  return (
    <div className="flex flex-col gap-2">
      <nav aria-label="Board columns" className="-mx-3 flex gap-1.5 overflow-x-auto px-3 md:hidden">
        {columns.map((status) => {
          const n = groups.get(status)?.length ?? 0;
          return (
            <button
              key={status}
              type="button"
              onClick={() => jump(status)}
              className={`inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full border px-2.5 text-[12px] ${
                n ? 'border-bd bg-s1 text-tx' : 'border-transparent text-tx3'
              }`}
            >
              {STATUS_LABEL[status]}
              <span className="font-mono">{n}</span>
            </button>
          );
        })}
      </nav>
      <div className="relative">
        <div
          ref={strip}
          onScroll={updateCue}
          className="relative -mx-6 flex snap-x snap-mandatory scroll-px-6 items-start gap-3 overflow-x-auto px-6 pb-3 max-md:-mx-3 max-md:scroll-px-3 max-md:px-3"
          aria-label="Task board"
        >
          {columns.map((status) => {
            const list = groups.get(status) ?? [];
            const move = dragging ? moveFor(dragging, status) : null;
            const allowed = move?.ok === true;
            const onDragOver = (e: DragEvent) => {
              if (!allowed) return;
              e.preventDefault();
              e.dataTransfer.dropEffect = 'move';
              if (over !== status) setOver(status);
            };
            const onDropHere = (e: DragEvent) => {
              e.preventDefault();
              const t = byId.get(e.dataTransfer.getData('text/plain')) ?? dragging;
              setOver(null);
              setDragging(null);
              if (t) onDrop(t, status);
            };
            return (
              <section
                key={status}
                aria-label={`${STATUS_LABEL[status]} (${list.length})`}
                data-status={status}
                onDragOver={onDragOver}
                onDragLeave={() => over === status && setOver(null)}
                onDrop={onDropHere}
                className={`flex max-w-[320px] min-w-[216px] flex-[1_1_0] snap-start flex-col rounded-lg border bg-s2/60 max-md:w-[82vw] max-md:flex-none ${
                  over === status && allowed
                    ? 'border-ac'
                    : dragging && !allowed && dragging.status !== status
                      ? 'border-bd opacity-50'
                      : 'border-bd'
                }`}
                title={move && !move.ok && dragging?.status !== status ? move.reason : undefined}
              >
                <header className="flex h-10 items-center gap-2 px-3">
                  <StatusPill status={status} />
                  <span className="font-mono text-[12px] text-tx3">{list.length}</span>
                </header>
                <ul className="flex min-h-16 flex-col gap-2 px-2 pb-2">
                  {list.map((t) => (
                    <li key={t.id}>
                      <TaskCard
                        task={t}
                        msKey={msKey}
                        projectName={projectName}
                        onOpen={() => onOpen(t)}
                        onDragStart={(e) => {
                          e.dataTransfer.setData('text/plain', t.id);
                          e.dataTransfer.effectAllowed = 'move';
                          setDragging(t);
                        }}
                        onDragEnd={() => {
                          setDragging(null);
                          setOver(null);
                        }}
                        dragging={dragging?.id === t.id}
                      />
                    </li>
                  ))}
                  {list.length === 0 ? (
                    <li className="rounded-md border border-dashed border-bd px-3 py-4 text-center text-[12px] text-tx3">
                      {allowed ? 'Drop here' : 'Empty'}
                    </li>
                  ) : null}
                </ul>
              </section>
            );
          })}
        </div>
        {moreRight ? (
          <div
            aria-hidden="true"
            data-testid="board-scroll-cue"
            className="pointer-events-none absolute inset-y-0 -right-6 w-12 bg-linear-to-l from-bg to-transparent max-md:-right-3"
          />
        ) : null}
      </div>
    </div>
  );
}

/** Scroll the column strip horizontally so `col` is the first visible column (respects the strip's padding). */
function scrollToColumn(strip: HTMLElement, col: HTMLElement) {
  const pad = parseFloat(getComputedStyle(strip).paddingLeft) || 0;
  const left = strip.scrollLeft + col.getBoundingClientRect().left - strip.getBoundingClientRect().left - pad;
  strip.scrollLeft = Math.max(0, left);
}

/** DESIGN TaskCard: key, priority, source tag, title, flags, meta line. */
export function TaskCard({
  task,
  msKey,
  projectName,
  onOpen,
  onDragStart,
  onDragEnd,
  dragging = false,
}: {
  task: Task;
  msKey: Map<string, string>;
  projectName: (id: string) => string | undefined;
  onOpen: () => void;
  onDragStart?: (e: DragEvent) => void;
  onDragEnd?: () => void;
  dragging?: boolean;
}) {
  const flags = taskFlags(task);
  const ms = task.milestone_id ? msKey.get(task.milestone_id) : undefined;
  const lane = useContext(LaneContext).get(task.id);
  return (
    <article
      draggable
      tabIndex={0}
      role="button"
      aria-label={`${task.key} ${task.title}`}
      onClick={onOpen}
      onKeyDown={(e: KeyboardEvent) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onOpen();
        }
      }}
      onDragStart={onDragStart}
      onDragEnd={onDragEnd}
      className={`cursor-pointer rounded-md border border-bd bg-s1 px-3 py-2 text-left hover:border-tx3 focus-visible:border-ac focus-visible:outline-none ${
        dragging ? 'opacity-40' : ''
      }`}
    >
      <div className="flex min-w-0 items-center gap-1.5">
        <span className="font-mono text-[11px] text-tx3">{task.key}</span>
        <Pill tone={priorityTone(task.priority)} mono>
          {`P${task.priority}`}
        </Pill>
        {lane ? <LaneBadge lane={lane} /> : null}
        <span className="ml-auto min-w-0 truncate">
          <Tag>{sourceLabel(task.source, projectName)}</Tag>
        </span>
      </div>
      <p className="mt-1 line-clamp-3 text-[13px] leading-[18px] break-words">{task.title}</p>
      {flags.length ? (
        <div className="mt-1.5 flex flex-wrap gap-1">
          {flags.map((f) => (
            <Pill key={f.label} tone={f.tone}>
              {f.label === 'waiting' ? <Clock size={10} aria-hidden="true" /> : null}
              {f.label}
            </Pill>
          ))}
        </div>
      ) : null}
      <div className="mt-1.5 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-[11px] text-tx3">
        {ms ? <span>{ms}</span> : null}
        {task.mode !== 'any' ? <span>{task.mode}</span> : null}
        {task.type !== 'feature' ? <span>{task.type}</span> : null}
        {task.depends_on.length ? <span>{`deps ${task.depends_on.length}`}</span> : null}
        {task.attempts ? <span>{`attempt ${task.attempts}/${task.max_attempts}`}</span> : null}
        {task.labels.slice(0, 3).map((l) => (
          <span key={l} className="max-w-[120px] truncate">
            {`#${l}`}
          </span>
        ))}
      </div>
    </article>
  );
}

function TaskList({
  tasks,
  msKey,
  projectName,
  onOpen,
}: {
  tasks: Task[];
  msKey: Map<string, string>;
  projectName: (id: string) => string | undefined;
  onOpen: (t: Task) => void;
}) {
  const grid = 'grid grid-cols-[72px_minmax(0,1fr)_96px_40px_56px_minmax(0,140px)_80px] items-center gap-3';
  const laneOf = useContext(LaneContext);
  return (
    <Card>
      <div
        className={`${grid} border-b border-bd px-4 py-2 text-[11px] font-semibold tracking-wide text-tx3 uppercase max-lg:hidden`}
      >
        <span>Key</span>
        <span>Title</span>
        <span>Status</span>
        <span>Prio</span>
        <span>MS</span>
        <span>Source</span>
        <span className="text-right">Updated</span>
      </div>
      <ul className="divide-y divide-bd">
        {[...tasks].sort(byStatus).map((t) => {
          const flags = taskFlags(t).filter((f) => f.label !== t.status);
          const lane = laneOf.get(t.id);
          return (
            <li key={t.id}>
              <button
                type="button"
                onClick={() => onOpen(t)}
                className={`${grid} w-full px-4 py-2.5 text-left text-[13px] hover:bg-s2 max-lg:grid-cols-[minmax(0,1fr)_auto] max-lg:gap-y-1`}
              >
                <span className="font-mono text-[12px] text-tx3 max-lg:order-1">{t.key}</span>
                <span className="min-w-0 max-lg:order-3 max-lg:col-span-2">
                  <span className="line-clamp-2 break-words">{t.title}</span>
                  {flags.length || lane ? (
                    <span className="mt-0.5 flex flex-wrap gap-1">
                      {lane ? <LaneBadge lane={lane} /> : null}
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
                <span className="font-mono text-[12px] text-tx3 max-lg:hidden">
                  {(t.milestone_id && msKey.get(t.milestone_id)) || '—'}
                </span>
                <span className="min-w-0 truncate max-lg:hidden">
                  <Tag>{sourceLabel(t.source, projectName)}</Tag>
                </span>
                <span className="text-right text-[12px] text-tx3 max-lg:order-5 max-lg:text-right">
                  {ago(t.updated_at)}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </Card>
  );
}
