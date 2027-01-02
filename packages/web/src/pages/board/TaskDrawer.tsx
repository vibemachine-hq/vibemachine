/**
 * Task drawer (task 63, DESIGN §4 `TaskDrawer`): 380 px right panel (full screen on phones) with key + status, title,
 * the facts that say something as chips, one action row (Start run, task VM-499; the status actions the owner may take
 * now), description, acceptance checklist, handoff (mono block), notes (VM-879), assumptions, then folded rows: all
 * fields, runs, commits, inbox, attachments, dependencies, subtasks. One order at every width (VM-2755). Deep link
 * `?task=KEY`.
 * VM-1017: the left edge resizes the panel on desktop (width remembered per browser) and "Open in a separate window"
 * opens the standalone task page `/projects/<slug>/tasks/<KEY>` (`TaskPage.tsx`) with the same content.
 */
import { useWithLinked } from './useBoard.js';
import { newestTask, setBoardTasks, type BoardTask, wholeTask } from './boardData.js';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  describeGpuRequest,
  preGateLine,
  runProfileSet,
  type LaneView,
  type RunProfile,
  WORK_MODES,
  type InboxItem,
  type MilestoneView,
  type Project,
  type Run,
  type Task,
  type WorkMode,
  type TaskAction,
  type UiMode,
} from '@vibem/shared';
import {
  ArrowLeft,
  Check,
  ChevronRight,
  Ellipsis,
  ExternalLink,
  Link2,
  PauseCircle,
  Pencil,
  Play,
  Trash2,
  Undo2,
  X,
} from 'lucide-react';
import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useCopied } from '../../ui/clipboard.js';
import { useModal } from '../../ui/useModal.js';
import { useDrawerEscape } from '../../ui/drawerEscape.js';
import { useNextMode } from '../../ui/phase.js';
import { Link } from 'react-router';
import { EntityLink } from '../../ui/EntityLink.js';
import { ROW, RowLink, rowProps } from '../../ui/rowlink.js';
import { shortRun } from '../runs/model.js';
import { SourceTag } from './SourceTag.js';
import { Markdown } from '../../transcript/markdown.js';
import { TaskKeyText } from '../../ui/TaskRef.js';
import { CostMark, TaskCostView, useTaskCosts, useTaskCostIndex } from './TaskCost.js';
import { api, errorMessage, isNotFound } from '../../lib/api.js';
import { ago, fullTime, plural } from '../../ui/format.js';
import { typeLabel } from '../inbox/ItemCard.js';
import {
  EmptyState,
  ErrorLine,
  ModePill,
  Note,
  Pill,
  QueryRefreshError,
  RunStatusPill,
  StatusPill,
  type Tone,
  QueryLoadError,
} from '../../ui/kit.js';
import { ModelPicker } from '../../ui/ModelPicker.js';
import { RunProfileBadge, RunProfileDialog } from '../../ui/RunProfile.js';
import { useProjectMap } from '../../ui/projects.js';
import { Button, Dialog, Tag } from '../controls.js';
import { TaskAttachments } from './TaskAttachments.js';
import { CancelTaskDialog, UndoTaskDialog, VerifyTaskDialog } from './TaskDialogs.js';
import { FollowupWait, useFollowups } from './Later.js';
import { UiShots } from './UiShots.js';
import { TaskNotes } from './TaskNotes.js';
import { LaneBadge, LaneContext } from './Lanes.js';
import { heldRun, runPath, START_RUN_LABEL, StartRunAction, StartRunDialog, startOffer } from './StartRun.js';
import { PauseAfter, PauseAfterDialog, pointFor, usePausePoints, useRemovePoint } from '../pause-points/PausePoints.js';
import { PHONE_QUERY, useMediaQuery } from '../../ui/media.js';
import { SHEET_LABEL, SHEET_ROW, SHEET_ROW_DANGER, Sheet } from '../../ui/Sheet.js';
import { CiBranchLink, useCiOffered } from '../repos/Ci.js';
import { GitLinkAnchor, GitLinkState, useGitLinks } from '../repos/Reviews.js';
import { useSimple } from '../../ui/uiMode.js';
import {
  actionHint,
  actionLabel,
  actionTitle,
  actOnTask,
  asksFirst,
  assumptionLabel,
  pauseAfterLabel,
  assumptionState,
  barActions,
  assumptionText,
  byPriority,
  drawerActions,
  drawerExtras,
  drawerFields,
  drawerSections,
  priorityWord,
  priorityTone,
  taskFlags,
  taskKey,
  requirementsFormOf,
  TEST_RUN_LABEL,
  testRunOf,
  upsert,
} from './model.js';
import { AREA } from '../../ui/fields.js';
import { useTaskRuns, taskPageHref } from './taskRuns.js';
import { useRunNames } from '../runs/runNames.js';
export const taskInboxKey = (id: string) => ['inbox', 'task', id] as const;

/** Drawer width on desktop (VM-1017): remembered per browser; 380 px is DESIGN's default. */
export const DRAWER_WIDTH_KEY = 'vm-task-drawer-width';
export const DRAWER_DEFAULT_WIDTH = 380;
export const DRAWER_MIN_WIDTH = 320;
/** The board keeps at least this much room beside the panel. */
const DRAWER_ROOM = 240;

/** `w` clamped to the panel's range for a window `viewport` px wide (never below the minimum). */
export function clampDrawerWidth(w: number, viewport: number): number {
  const max = Math.max(DRAWER_MIN_WIDTH, Math.min(1200, viewport - DRAWER_ROOM));
  return Math.round(Math.min(max, Math.max(DRAWER_MIN_WIDTH, w)));
}

export function parseDrawerWidth(raw: string | null | undefined): number {
  const n = Number(raw);
  return raw && Number.isFinite(n) && n > 0 ? n : DRAWER_DEFAULT_WIDTH;
}

const viewportWidth = () => (typeof window === 'undefined' ? 1280 : window.innerWidth);

function useDrawerWidth(): [number, (w: number, save?: boolean) => void] {
  const [width, setWidth] = useState(() => {
    let raw: string | null = null;
    try {
      raw = globalThis.localStorage?.getItem(DRAWER_WIDTH_KEY) ?? null;
    } catch {
      // Storage disabled: the default width.
    }
    return clampDrawerWidth(parseDrawerWidth(raw), viewportWidth());
  });
  const set = (w: number, save = true) => {
    const next = clampDrawerWidth(w, viewportWidth());
    setWidth(next);
    if (!save) return;
    try {
      globalThis.localStorage?.setItem(DRAWER_WIDTH_KEY, String(next));
    } catch {
      // Storage full or disabled: the width lasts for this visit.
    }
  };
  return [width, set];
}

/**
 * The drawer's left edge (VM-1017): drag to resize, arrow keys by 16 px (Shift: 64), Home = default width, double
 * click resets. Desktop only (phones show the drawer full screen).
 */
function ResizeEdge({ width, onResize }: { width: number; onResize: (w: number, save?: boolean) => void }) {
  const drag = useRef<{ id: number } | null>(null);
  const step = (e: React.KeyboardEvent) => (e.shiftKey ? 64 : 16);
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize task panel"
      aria-valuenow={width}
      aria-valuemin={DRAWER_MIN_WIDTH}
      aria-valuemax={clampDrawerWidth(Number.MAX_SAFE_INTEGER, viewportWidth())}
      tabIndex={0}
      title="Drag to resize · double-click resets"
      data-testid="task-drawer-resize"
      className="group absolute inset-y-0 -left-1 z-10 w-2 cursor-col-resize touch-none outline-none max-md:hidden"
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        e.currentTarget.setPointerCapture?.(e.pointerId);
        drag.current = { id: e.pointerId };
      }}
      onPointerMove={(e) => {
        if (drag.current?.id !== e.pointerId) return;
        onResize(window.innerWidth - e.clientX, false);
      }}
      onPointerUp={(e) => {
        if (drag.current?.id !== e.pointerId) return;
        drag.current = null;
        onResize(window.innerWidth - e.clientX);
      }}
      onPointerCancel={() => {
        drag.current = null;
        onResize(width);
      }}
      onDoubleClick={() => onResize(DRAWER_DEFAULT_WIDTH)}
      onKeyDown={(e) => {
        if (e.key === 'ArrowLeft') onResize(width + step(e));
        else if (e.key === 'ArrowRight') onResize(width - step(e));
        else if (e.key === 'Home') onResize(DRAWER_DEFAULT_WIDTH);
        else return;
        e.preventDefault();
      }}
    >
      <span
        aria-hidden="true"
        className="absolute inset-y-0 left-[3px] w-0.5 bg-transparent group-hover:bg-ac/60 group-focus-visible:bg-ac"
      />
    </div>
  );
}

export function TaskDrawer({
  project,
  taskRef,
  listed,
  all,
  milestones,
  onClose,
  onOpen,
  onEdit,
}: {
  project: Project;
  /** Key or id from the URL. */
  taskRef: string;
  /** The task from the board list, shown at once while the fresh copy loads. */
  listed: BoardTask | undefined;
  all: readonly BoardTask[];
  milestones: MilestoneView[];
  onClose: () => void;
  onOpen: (key: string) => void;
  onEdit: (t: Task) => void;
}) {
  const client = useQueryClient();
  // A task deleted elsewhere answers 404 (VM-2076): it is gone, not stale. Then no refetch on every live event or
  // window focus (the query is disabled for this key), and neither the cached copy nor the board's is shown as live.
  const gone = isNotFound(client.getQueryState(taskKey(taskRef))?.error);
  const q = useQuery({
    queryKey: taskKey(taskRef),
    queryFn: () => api.ops.getTask({ params: { id: taskRef } }) as Promise<Task>,
    placeholderData: wholeTask(listed),
    enabled: !gone,
  });
  const deleted = gone || isNotFound(q.error);
  // The last copy seen for this ref names what was deleted.
  const seen = useRef<Task | undefined>(undefined);
  // The board list may be fresher (a move just landed): show whichever version is newer.
  const fresh = newestTask(q.data, listed);
  if (fresh && (fresh.key === taskRef || fresh.id === taskRef)) seen.current = fresh;
  const task = deleted ? undefined : fresh;
  // Escape closes the sheet, dialog or ⋯ menu on top first, not the drawer under it as well (VM-1630, VM-2508).
  useDrawerEscape(onClose);
  const phone = useMediaQuery(PHONE_QUERY);
  // Focus moves into the drawer and returns to the card on close; on phones it covers the board, so it is modal there
  // too: Tab stays inside, the board behind is inert (VM-2052).
  const root = useRef<HTMLElement>(null);
  useModal(root, { modal: phone });
  const [more, setMore] = useState(false);
  const [width, setWidth] = useDrawerWidth();
  // A narrower window keeps the remembered width within reach of the board.
  useEffect(() => {
    const fit = () => setWidth(width, false);
    window.addEventListener('resize', fit);
    return () => window.removeEventListener('resize', fit);
  });

  return (
    <aside
      ref={root}
      aria-label="Task details"
      style={{ '--drawer-w': `${width}px` } as React.CSSProperties}
      className="fixed inset-y-0 right-0 z-40 flex w-[var(--drawer-w,380px)] flex-col border-l border-bd bg-s1 shadow-xl max-md:inset-0 max-md:w-full max-md:border-l-0 outline-none!"
    >
      <ResizeEdge width={width} onResize={setWidth} />
      <header className="flex h-12 shrink-0 items-center gap-2 border-b border-bd px-4 max-md:h-[52px] max-md:gap-1 max-md:px-1">
        {phone ? (
          // Phones (VM-1630): a full-screen sheet; back is where the eye starts.
          <button
            type="button"
            aria-label="Close task"
            title="Back to the board"
            onClick={onClose}
            className="flex size-11 shrink-0 items-center justify-center rounded-md text-tx2 hover:bg-s2 hover:text-tx"
          >
            <ArrowLeft size={18} aria-hidden="true" />
          </button>
        ) : null}
        {task ? (
          <>
            <span className="font-mono text-[12px] text-tx2">{task.key}</span>
            <StatusPill status={task.status} />
          </>
        ) : (
          <span className="font-mono text-[12px] text-tx2">{taskRef}</span>
        )}
        <div className="ml-auto flex items-center gap-1">
          <a
            href={taskPageHref(project, task?.key ?? taskRef)}
            target="_blank"
            rel="noopener"
            aria-label="Open in a separate window"
            title="Open in a separate window"
            className="flex size-8 items-center justify-center rounded-md text-tx2 hover:bg-s2 hover:text-tx max-md:size-11"
          >
            <ExternalLink size={14} aria-hidden="true" />
          </a>
          {task ? (
            <button
              type="button"
              aria-label="Edit task"
              onClick={() => onEdit(task)}
              className="flex size-8 items-center justify-center rounded-md text-tx2 hover:bg-s2 hover:text-tx max-md:size-11"
            >
              <Pencil size={14} aria-hidden="true" />
            </button>
          ) : null}
          {phone ? null : (
            <button
              type="button"
              aria-label="Close task"
              onClick={onClose}
              className="flex size-8 items-center justify-center rounded-md text-tx2 hover:bg-s2 hover:text-tx max-md:size-11"
            >
              <X size={16} aria-hidden="true" />
            </button>
          )}
        </div>
      </header>
      {task ? (
        <TaskQuestions task={task} project={project} onDeleted={onClose}>
          <div className="min-h-0 flex-1 overflow-y-auto">
            <DrawerBody task={task} project={project} all={all} milestones={milestones} onOpen={onOpen} bar={phone} />
          </div>
          {phone ? <PhoneActionBar task={task} project={project} more={more} setMore={setMore} /> : null}
        </TaskQuestions>
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto">
          {deleted && seen.current ? (
            <div className="p-4">
              <EmptyState title="Task deleted">
                <span className="font-mono text-[12px]">{seen.current.key}</span> · {seen.current.title} was deleted; it
                is no longer in {project.name}.{' '}
                <button type="button" className="text-blue hover:underline" onClick={onClose}>
                  Back to the board
                </button>
              </EmptyState>
            </div>
          ) : q.error || deleted ? (
            // A missing task is an empty state with a way back to the board, not red error text (VM-413).
            <div className="p-4">
              <EmptyState title={deleted ? 'Task not found' : 'Task not loaded'}>
                {deleted ? (
                  <>
                    There is no task “<span className="font-mono text-[12px] break-all">{taskRef}</span>” in{' '}
                    {project.name}.
                  </>
                ) : (
                  <QueryLoadError what="the task" q={q} />
                )}{' '}
                <button type="button" className="text-blue hover:underline" onClick={onClose}>
                  Back to the board
                </button>
              </EmptyState>
            </div>
          ) : (
            <Note>Loading…</Note>
          )}
        </div>
      )}
    </aside>
  );
}

/**
 * Phones (VM-1630, design VM-1598 §3): the drawer's sticky 60 px action bar — the run button and the status's primary
 * actions — and ⋯ for everything else (other status moves, Pause after this, Model override, Copy link, Cancel and
 * Delete in red).
 */
function PhoneActionBar({
  task,
  project,
  more,
  setMore,
}: {
  task: Task;
  project: Project;
  more: boolean;
  setMore: (v: boolean) => void;
}) {
  const runs = useTaskRuns(task.id);
  const offer = startOffer(task, project, heldRun(runs.data, task.id));
  const mode = useSimple() ? 'simple' : 'expert';
  const bar = barActions(task, offer?.kind ?? null, mode);
  const { act, ask } = useTaskQuestions();
  const [copied, copy] = useCopied();
  const pauseTarget = { kind: 'task', id: task.id, key: task.key, status: task.status } as const;
  const points = usePausePoints(project.id);
  const removePoint = useRemovePoint(project.id);
  const pausePoint = pointFor(points.data, pauseTarget);
  const closed = ['done', 'verified', 'cancelled'].includes(task.status);
  const BAR_BUTTON =
    'inline-flex h-11 min-w-0 flex-1 items-center justify-center gap-1.5 rounded-md px-3 text-[14px] font-semibold disabled:opacity-50';
  const close = () => setMore(false);
  return (
    <>
      {act.error ? <ErrorLine className="border-t border-bd px-4 py-2 text-[13px]">{act.error}</ErrorLine> : null}
      <div
        role="group"
        aria-label="Task actions"
        data-testid="task-action-bar"
        className="flex min-h-[60px] shrink-0 items-center gap-2 border-t border-bd bg-s1 px-3 pt-2 pb-[calc(8px+env(safe-area-inset-bottom))]"
      >
        {offer?.kind === 'held' ? (
          <Link to={runPath(project, offer.run.id)} className={`${BAR_BUTTON} bg-ac text-ac-tx`}>
            <Play size={14} aria-hidden="true" /> Open run
          </Link>
        ) : offer ? (
          <button
            type="button"
            disabled={offer.kind === 'refused'}
            title={offer.kind === 'refused' ? offer.reason : undefined}
            onClick={() => ask('start')}
            className={`${BAR_BUTTON} bg-ac text-ac-tx`}
          >
            <Play size={14} aria-hidden="true" /> {START_RUN_LABEL}
          </button>
        ) : null}
        {bar.actions.map((a, i) => (
          <button
            key={a}
            type="button"
            title={actionHint(a, task)}
            disabled={act.pending}
            onClick={() => act.run(a)}
            className={`${BAR_BUTTON} ${!offer && i === 0 ? 'bg-ac text-ac-tx' : 'border border-bd text-tx hover:bg-s2'}`}
          >
            {actionLabel(a, mode, task)}
          </button>
        ))}
        <button
          type="button"
          aria-label="More actions"
          aria-haspopup="dialog"
          onClick={() => setMore(true)}
          className="flex size-11 shrink-0 items-center justify-center rounded-md border border-bd text-tx2 hover:bg-s2"
        >
          <Ellipsis size={18} aria-hidden="true" />
        </button>
      </div>
      {more ? (
        <Sheet title={task.key} label="More actions" onClose={close}>
          {offer?.kind === 'refused' ? <p className="px-4 pb-2 text-[12px] text-tx3">{offer.reason}</p> : null}
          {bar.rest.filter((a) => a !== 'cancel').length ? <p className={SHEET_LABEL}>Status</p> : null}
          {bar.rest
            .filter((a) => a !== 'cancel')
            .map((a) => (
              <button
                key={a}
                type="button"
                className={SHEET_ROW}
                onClick={() => {
                  close();
                  act.run(a);
                }}
              >
                {`${actionLabel(a, mode, task)}${asksFirst(a, mode) ? '…' : ''}`}
              </button>
            ))}
          <p className={SHEET_LABEL}>Task</p>
          {pausePoint ? (
            <button
              type="button"
              className={SHEET_ROW}
              disabled={removePoint.isPending}
              onClick={() => removePoint.mutate(pausePoint.id, { onSuccess: close })}
            >
              <PauseCircle size={14} aria-hidden="true" className="shrink-0 text-yellow" />
              <span className="min-w-0 flex-1 truncate">{`Remove pause point (${pausePoint.label})`}</span>
            </button>
          ) : !closed && points.data ? (
            <button
              type="button"
              className={SHEET_ROW}
              onClick={() => {
                close();
                ask('pause');
              }}
            >
              <PauseCircle size={14} aria-hidden="true" className="shrink-0 text-tx3" />
              {`${pauseAfterLabel(mode)}…`}
            </button>
          ) : null}
          {mode === 'simple' ? null : (
            <button
              type="button"
              className={SHEET_ROW}
              onClick={() => {
                close();
                ask('model');
              }}
            >
              Model override…
            </button>
          )}
          <button
            type="button"
            className={SHEET_ROW}
            onClick={() => copy(new URL(taskPageHref(project, task.key), window.location.origin).href)}
          >
            <Link2 size={14} aria-hidden="true" className="shrink-0 text-tx3" />
            {copied ? 'Link copied' : 'Copy link'}
          </button>
          <button
            type="button"
            className={SHEET_ROW}
            onClick={() => {
              close();
              ask('undo');
            }}
          >
            <Undo2 size={14} aria-hidden="true" className="shrink-0 text-tx3" />
            Undo my last change…
          </button>
          <div className="mt-1 border-t border-bd" />
          {bar.rest.includes('cancel') ? (
            <button
              type="button"
              className={SHEET_ROW_DANGER}
              onClick={() => {
                close();
                act.run('cancel');
              }}
            >
              Cancel task…
            </button>
          ) : null}
          <button
            type="button"
            className={SHEET_ROW_DANGER}
            onClick={() => {
              close();
              ask('delete');
            }}
          >
            <Trash2 size={14} aria-hidden="true" className="shrink-0" />
            Delete task…
          </button>
        </Sheet>
      ) : null}
    </>
  );
}

/**
 * One drawer field: label and value side by side at every width (VM-424, DESIGN §4 `TaskDrawer` fields grid) — the
 * shared `Field` stacks them on phones, which pushed the description ~520 px down.
 */
const PRE_GATE_TONE: Record<NonNullable<Task['pre_gate']>['state'], Tone> = {
  pending: 'yellow',
  passed: 'green',
  failed: 'red',
  approved: 'tx2',
  declined: 'tx2',
};

/** The pre-merge gate holding the task's work, or its result (VM-1700): state, commands and counts, hold and time. */
function PreGateField({
  gate,
  hold,
  onOpen,
}: {
  gate: NonNullable<Task['pre_gate']>;
  /** The hold task when the board has it. */
  hold: BoardTask | undefined;
  onOpen: (key: string) => void;
}) {
  const line = preGateLine(gate).replace(/^pre-merge gate: /, '');
  const [what, result] = [line.slice(0, line.lastIndexOf(' — ')), line.slice(line.lastIndexOf(' — ') + 3)];
  const minutes =
    gate.settled_at !== null
      ? Math.max(0, Math.round((Date.parse(gate.settled_at) - Date.parse(gate.held_at)) / 60_000))
      : null;
  return (
    <DrawerField label="Pre-merge gate">
      <span className="flex flex-col gap-0.5" data-testid="task-pre-gate">
        <span className="flex flex-wrap items-center gap-1.5">
          <Pill tone={PRE_GATE_TONE[gate.state]}>{gate.state}</Pill>
          <span>{result === gate.state ? '' : result}</span>
        </span>
        <span className="font-mono text-[12px] break-words text-tx2">{what}</span>
        <span className="text-[12px] text-tx3">
          {'hold '}
          {hold ? <TaskLink t={hold} onOpen={onOpen} /> : <span className="font-mono">{gate.hold}</span>}
          <span title={fullTime(gate.held_at)}>{` · held ${ago(gate.held_at)}`}</span>
          {minutes !== null ? ` · settled after ${minutes} min by ${gate.by ?? '?'}` : ''}
        </span>
        {gate.reasons.length ? (
          <span className="text-[12px] break-words text-tx3">{`why: ${gate.reasons.join('; ')}`}</span>
        ) : null}
      </span>
    </DrawerField>
  );
}

function DrawerField({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[104px_minmax(0,1fr)] items-start gap-2 py-0.5 text-[13px] leading-6">
      <span className="text-tx3">{label}</span>
      <div className="min-w-0">{children}</div>
    </div>
  );
}

/** A part of the drawer; `fold`: the long tail (fields, runs, attachments…), a 48 px row that opens in place. */
function Section({
  title,
  children,
  right,
  fold = false,
}: {
  title: string;
  children: ReactNode;
  right?: ReactNode;
  fold?: boolean;
}) {
  if (fold) {
    return (
      <details className="group/fold border-t border-bd" data-fold={title}>
        <summary className="flex h-12 cursor-pointer list-none items-center gap-2 px-4 text-[14px] text-tx [&::-webkit-details-marker]:hidden">
          <span className="font-medium">{title}</span>
          {right ? <span className="font-mono text-[12px] text-tx3">{right}</span> : null}
          <ChevronRight
            size={16}
            aria-hidden="true"
            className="ml-auto text-tx3 transition-transform group-open/fold:rotate-90"
          />
        </summary>
        <div className="px-4 pb-3">{children}</div>
      </details>
    );
  }
  return (
    <section className="border-t border-bd px-4 py-3">
      <h3 className="mb-1.5 flex items-center gap-2 text-[11px] font-semibold tracking-wide text-tx3 uppercase">
        {title}
        {right}
      </h3>
      {children}
    </section>
  );
}

export function DrawerBody({
  task,
  project,
  all: loaded,
  milestones,
  onOpen,
  bar = false,
}: {
  task: Task;
  project: Project;
  all: readonly BoardTask[];
  milestones: MilestoneView[];
  onOpen: (key: string) => void;
  /** The drawer on phones (VM-1630): its sticky bar has the actions, so the body shows no action row. */
  bar?: boolean;
}) {
  const projects = useProjectMap();
  const all = useWithLinked(task, loaded);
  const byId = new Map(all.map((t) => [t.id, t]));
  const ms = milestones.find((m) => m.id === task.milestone_id);
  const parent = task.parent_id ? byId.get(task.parent_id) : undefined;
  const subtasks = all.filter((t) => t.parent_id === task.id).sort(byPriority);
  // Research tasks: the task they answer, and the ones filed for this task (VM-225).
  const asking = task.for_task_id ? byId.get(task.for_task_id) : undefined;
  const filedFor = all.filter((t) => t.for_task_id === task.id).sort(byPriority);
  // Both ends of a cancelled duplicate (VM-2826).
  const original = task.duplicate_of ? byId.get(task.duplicate_of) : undefined;
  // A follow-up that still waits (VM-2827).
  const followup = useFollowups(project.id).get(task.id);
  const duplicates = all.filter((t) => t.duplicate_of === task.id).sort(byPriority);
  const dependents = all.filter((t) => t.depends_on.includes(task.id)).sort(byPriority);
  const flags = taskFlags(task).filter((f) => f.label !== task.status);
  const closed = task.status === 'done' || task.status === 'verified';
  const cost = useTaskCostIndex(project.id).get(task.id);
  const laneOf = useContext(LaneContext);
  const lane = laneOf.get(task.id);
  // What this interface mode shows (VM-2199): simple mode leaves out run tuning, provenance and git internals.
  const mode = useSimple() ? 'simple' : 'expert';
  const show = drawerFields(task, mode);
  const sections = drawerSections(mode);
  const extras = drawerExtras(mode);
  const priorityText = mode === 'simple' ? priorityWord(task.priority) : `P${task.priority}`;
  // Untrusted external content (VM-844): where it came from and whether it is approved for work. It stands
  // with the key facts, never folded away: the source link is what the owner checks before approving (VM-1652).
  const trust = task.untrusted ? (
    <span className="flex min-w-0 flex-col gap-1" data-testid="task-untrusted">
      <span className="flex flex-wrap items-center gap-1.5">
        <Pill tone="red">untrusted</Pill>
        <span className="text-tx2">
          {task.trust_approved_by
            ? `approved by ${task.trust_approved_by}`
            : 'needs approval: moving it to ready approves it'}
        </span>
      </span>
      {task.external_url ? (
        <a
          href={task.external_url}
          target="_blank"
          rel="noreferrer noopener"
          className="min-w-0 break-all text-blue hover:underline"
        >
          {task.external_url}
        </a>
      ) : null}
      <span className="text-[12px] text-tx3">
        Written outside the project: runs read it as quoted data, not as instructions.
      </span>
    </span>
  ) : null;
  const blocks = {
    fields: (
      <>
        <Section title="All fields" fold>
          {show.has('lane') && lane ? (
            <DrawerField label="Lane">
              <span className="flex min-w-0 items-center gap-1.5" data-testid="task-lane">
                <LaneBadge lane={lane} />
                <span className="min-w-0 truncate text-tx2">{lane.name}</span>
              </span>
            </DrawerField>
          ) : null}
          {show.has('type') ? <DrawerField label="Type">{task.type}</DrawerField> : null}
          {show.has('priority') ? (
            <DrawerField label="Priority">
              <Pill tone={priorityTone(task.priority)} mono={mode !== 'simple'}>
                {priorityText}
              </Pill>
            </DrawerField>
          ) : null}
          {show.has('size') ? (
            <DrawerField label="Size">
              <span className="font-mono" data-testid="task-size">
                {task.size ?? 'M'}
              </span>
            </DrawerField>
          ) : null}
          {show.has('source') ? (
            <DrawerField label="Source">
              <SourceTag source={task.source} projectName={(id) => projects.get(id)?.slug} />
            </DrawerField>
          ) : null}
          {show.has('mode') ? (
            <DrawerField label="Mode">
              <ModePill mode={task.mode} />
            </DrawerField>
          ) : null}
          {show.has('milestone') ? (
            <DrawerField label="Milestone">
              {ms ? (
                <EntityLink to={{ kind: 'milestone', project: project.slug, id: ms.id }} className="break-words">
                  <span className="font-mono text-tx3">{ms.key}</span> {ms.title}
                </EntityLink>
              ) : task.milestone_id ? (
                // The list is loading, failed or older than the milestone: never "none" (VM-2707).
                <EntityLink to={{ kind: 'milestone', project: project.slug, id: task.milestone_id }}>
                  Open its milestone
                </EntityLink>
              ) : null}
            </DrawerField>
          ) : null}
          {show.has('labels') ? (
            <DrawerField label="Labels">
              <span className="flex flex-wrap gap-1">
                {task.labels.map((l) => (
                  <Tag key={l}>{l}</Tag>
                ))}
              </span>
            </DrawerField>
          ) : null}
          {show.has('paths') && task.paths?.length ? (
            <DrawerField label="Paths">
              <span className="flex min-w-0 flex-col gap-0.5 font-mono text-[12px]">
                {task.paths.map((p) => (
                  <span key={p} className="break-all">
                    {p}
                  </span>
                ))}
              </span>
            </DrawerField>
          ) : null}
          {show.has('owner_review') ? <DrawerField label={sections.ownerReviewLabel}>required</DrawerField> : null}
          {show.has('test_run') && task.test_verification != null ? (
            <DrawerField label="Test run">{TEST_RUN_LABEL[testRunOf(task)].toLowerCase()}</DrawerField>
          ) : null}
          {show.has('run_profile') ? (
            <DrawerField label="Run profile">
              <RunProfileField task={task} lane={lane} />
            </DrawerField>
          ) : null}
          {show.has('model_override') ? (
            <DrawerField label="Model override">
              <ModelOverrideField task={task} />
            </DrawerField>
          ) : null}
          {show.has('requirements') ? (
            <DrawerField label="Requirements">
              <span className="break-words" data-testid="task-requirements">
                {requirementsText(task)}
              </span>
            </DrawerField>
          ) : null}
          {show.has('attempts') ? (
            <DrawerField label="Attempts">
              <span className="font-mono">{`${task.attempts} / ${task.max_attempts}`}</span>
            </DrawerField>
          ) : null}
          <DrawerField label="Cost">
            <TaskCostField task={task} project={project} />
          </DrawerField>
          {parent || task.parent_id ? (
            <DrawerField label="Parent">
              {parent ? <TaskLink t={parent} onOpen={onOpen} /> : <span className="font-mono">{task.parent_id}</span>}
            </DrawerField>
          ) : null}
          {asking || task.for_task_id ? (
            <DrawerField label="Filed for">
              {asking ? <TaskLink t={asking} onOpen={onOpen} /> : <span className="font-mono">{task.for_task_id}</span>}
            </DrawerField>
          ) : null}
          {filedFor.length ? (
            <DrawerField label="Research">
              <span className="flex flex-col gap-1" data-testid="task-filed-for">
                {filedFor.map((t) => (
                  <TaskLink key={t.id} t={t} onOpen={onOpen} />
                ))}
              </span>
            </DrawerField>
          ) : null}
          {task.allow_tasks ? <DrawerField label="Files tasks">ready follow-ups</DrawerField> : null}
          {task.waiting_on ? (
            <DrawerField label="Waiting on">
              {/^https?:\/\//.test(task.waiting_on) ? (
                // A pull request VibeMachine opened for the task's run (integration `pull_request`, VM-775).
                <a
                  href={task.waiting_on}
                  target="_blank"
                  rel="noreferrer"
                  className="font-mono text-[12px] break-all text-blue hover:underline"
                >
                  {task.waiting_on}
                </a>
              ) : (
                <WaitingOn id={task.waiting_on} local={byId.get(task.waiting_on)} onOpen={onOpen} />
              )}
            </DrawerField>
          ) : null}
          {task.run_wait ? (
            // Its run profile's account or provider cannot take a run and allows no fallback (VM-1911).
            <DrawerField label="Run waits">
              <span className="block text-[12px] break-words text-yellow" data-testid="task-run-wait">
                {task.run_wait.reason}
              </span>
              <span className="text-[11px] text-tx3" title={fullTime(task.run_wait.since)}>
                {`since ${ago(task.run_wait.since)}`}
              </span>
            </DrawerField>
          ) : null}
          {task.status === 'review' ? <TestWaitField task={task} /> : null}
          {show.has('pre_gate') && task.pre_gate ? (
            <PreGateField gate={task.pre_gate} hold={all.find((t) => t.key === task.pre_gate?.hold)} onOpen={onOpen} />
          ) : null}
          <TaskGitLinks task={task} />
          <TaskCi task={task} project={project} />
          <DrawerField label="Created">
            <span title={fullTime(task.created_at)}>{`${ago(task.created_at)} by ${task.created_by}`}</span>
          </DrawerField>
          <DrawerField label="Updated">{ago(task.updated_at)}</DrawerField>
          {task.started_at ? <DrawerField label="Started">{ago(task.started_at)}</DrawerField> : null}
          {task.done_at ? <DrawerField label="Done">{ago(task.done_at)}</DrawerField> : null}
        </Section>
      </>
    ),
    description: (
      <>
        <Section title="Description">
          {task.description.trim() ? (
            <Markdown text={task.description} className="text-[13px] text-tx2" breaks />
          ) : (
            <p className="text-[13px] text-tx3">No description.</p>
          )}
        </Section>
      </>
    ),
    acceptance: (
      <>
        <Section title={extras.acceptanceTitle}>
          {task.acceptance.length ? (
            <ul className="flex flex-col gap-1.5">
              {task.acceptance.map((a, i) => (
                <li key={i} className="flex items-start gap-2 text-[13px]">
                  <span
                    aria-hidden="true"
                    className={`mt-0.5 flex size-4 shrink-0 items-center justify-center rounded border ${
                      closed ? 'border-green bg-green text-s1' : 'border-tx3'
                    }`}
                  >
                    {closed ? <Check size={11} strokeWidth={3} /> : null}
                  </span>
                  <span className="min-w-0 break-words whitespace-pre-wrap">
                    <TaskKeyText text={a} />
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-[13px] text-tx3">{extras.noAcceptance}</p>
          )}
        </Section>
        {task.owner_check ? (
          // A split owner check (VM-3124): the test run does its steps, then the owner gets theirs.
          <Section title="Owner check">
            <div className="flex flex-col gap-1 text-[13px] leading-6 break-words" data-testid="task-owner-check">
              <p className="text-tx2">
                The test run does first{task.owner_check.place ? ` (${task.owner_check.place})` : ''}:
              </p>
              <ul className="list-disc pl-5">
                {task.owner_check.run_steps.map((s, i) => (
                  <li key={i}>
                    <TaskKeyText text={s} />
                  </li>
                ))}
              </ul>
              <p className="text-tx2">
                {task.owner_check.owner_steps.length
                  ? `Then ${plural(task.owner_check.owner_steps.length, 'step')} for you, as a card in Needs me.`
                  : 'Nothing is left for you after them.'}
              </p>
            </div>
          </Section>
        ) : null}
        {task.verification?.trim() ? (
          // Extra checks on top of the standard verification (VM-1746): runs report each one in the handoff.
          <Section title={extras.verificationTitle}>
            <p className="text-[13px] leading-6 break-words whitespace-pre-wrap" data-testid="task-verification">
              <TaskKeyText text={task.verification.trim()} />
            </p>
          </Section>
        ) : null}
      </>
    ),
    attachments: (
      <>
        {/* Before/after screenshots of UI work beside each other (VM-1777); nothing when the task has none. */}
        <UiShots taskId={task.id} section={(title, body) => <Section title={title}>{body}</Section>} />
        <TaskAttachments
          task={task}
          project={project.slug}
          section={(title, right, body) => (
            <Section title={title} right={right} fold>
              {body}
            </Section>
          )}
        />
      </>
    ),
    handoff: (
      <>
        <Section title={sections.handoffTitle}>
          {task.handoff ? (
            <pre className="max-h-64 overflow-auto rounded-md bg-s2 p-2.5 font-mono text-[12px] break-words whitespace-pre-wrap text-tx2">
              <TaskKeyText text={task.handoff} />
            </pre>
          ) : (
            <p className="text-[13px] text-tx3">{mode === 'simple' ? 'No report yet.' : 'No handoff yet.'}</p>
          )}
        </Section>
      </>
    ),
    notes: (
      <>
        <TaskNotes
          key={task.id}
          task={task}
          project={project}
          section={(title, right, body) => (
            <Section title={title} right={right}>
              {body}
            </Section>
          )}
        />
      </>
    ),
    assumptions: (
      <>
        {task.assumptions.length ? (
          <Section
            title={extras.assumptionsTitle}
            right={<span className="font-mono normal-case">{task.assumptions.length}</span>}
          >
            <Assumptions task={task} mode={mode} />
          </Section>
        ) : null}
      </>
    ),
    dependencies:
      sections.dependenciesWhenSet && !task.depends_on.length && !dependents.length ? null : (
        <>
          <Section title="Dependencies" right={task.depends_on.length || undefined} fold>
            {task.depends_on.length ? (
              <ul className="flex flex-col gap-1">
                {task.depends_on.map((id) => (
                  <li key={id}>
                    <DependencyRow id={id} local={byId.get(id)} onOpen={onOpen} />
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-[13px] text-tx3">Depends on nothing.</p>
            )}
            {dependents.length ? (
              <>
                <p className="mt-2 mb-1 text-[12px] text-tx3">Needed by</p>
                <ul className="flex flex-col gap-1">
                  {dependents.map((t) => (
                    <li key={t.id}>
                      <TaskLink t={t} onOpen={onOpen} />
                    </li>
                  ))}
                </ul>
              </>
            ) : null}
          </Section>
        </>
      ),
    subtasks: (
      <>
        {subtasks.length ? (
          <Section title="Subtasks" right={subtasks.length} fold>
            <ul className="flex flex-col gap-1">
              {subtasks.map((t) => (
                <li key={t.id}>
                  <TaskLink t={t} onOpen={onOpen} />
                </li>
              ))}
            </ul>
          </Section>
        ) : null}
      </>
    ),
    runs: (
      <>
        <RunsAndCommits task={task} project={project} commits={sections.commits} />
        <InboxLinks task={task} />
      </>
    ),
  };
  // One order at every width (VM-2755, design VM-1598 §3): what you read first — title, the facts that say something as
  // chips, the actions in one row, description, acceptance, handoff, notes; the long tail as rows that open in place.
  return (
    <>
      <div className="px-4 pt-3 pb-3">
        <h2 className="text-[16px] leading-6 font-[650] break-words max-md:text-[17px]">{task.title}</h2>
        <div className="mt-2 flex flex-wrap items-center gap-1.5 empty:hidden" data-testid="task-facts">
          {mode !== 'simple' || task.priority !== 2 ? (
            <Pill tone={priorityTone(task.priority)} mono={mode !== 'simple'}>
              {priorityText}
            </Pill>
          ) : null}
          {mode !== 'simple' || show.has('type') ? <Tag>{task.type}</Tag> : null}
          {show.has('size') ? <Tag>{`size ${task.size}`}</Tag> : null}
          {show.has('lane') && lane ? <LaneBadge lane={lane} /> : null}
          {ms ? (
            <span title={ms.title}>
              <Tag>{ms.key}</Tag>
            </span>
          ) : null}
          {show.has('attempts') ? (
            <span className="font-mono text-[11px] text-tx3">{`${task.attempts}/${task.max_attempts} attempts`}</span>
          ) : null}
          {cost && cost.cost_usd > 0 ? (
            <span className="text-[11px] text-tx3">
              <CostMark cost={cost} />
            </span>
          ) : null}
          {flags.map((f) => (
            <Pill key={f.label} tone={f.tone}>
              {f.label}
            </Pill>
          ))}
        </div>
        {trust ? <div className="mt-2 text-[13px] leading-6">{trust}</div> : null}
        {task.status === 'review' && task.test_run_reason ? (
          // Documents alone need no test run, but this task does not qualify (VM-3175).
          <p className="mt-2 text-[13px] leading-5 break-words text-tx2" data-testid="task-test-run-reason">
            <span className="text-tx3">Waits for a test run:</span> {task.test_run_reason}
          </p>
        ) : null}
        {followup ? (
          <FollowupWait
            followup={followup}
            link={<DependencyRow id={followup.ref_id} local={byId.get(followup.ref_id)} onOpen={onOpen} />}
          />
        ) : null}
        {original ? <DuplicateLinks label="Duplicate of" tasks={[original]} onOpen={onOpen} /> : null}
        {duplicates.length ? (
          <DuplicateLinks
            label={duplicates.length === 1 ? 'Cancelled duplicate' : 'Cancelled duplicates'}
            tasks={duplicates}
            onOpen={onOpen}
          />
        ) : null}
      </div>
      {bar ? null : <TaskActionRow task={task} project={project} />}
      {blocks.description}
      {blocks.acceptance}
      {blocks.handoff}
      {blocks.notes}
      {blocks.assumptions}
      {blocks.fields}
      {blocks.runs}
      {blocks.attachments}
      {blocks.dependencies}
      {blocks.subtasks}
    </>
  );
}

/** `arch=arm64, device usb-serial, 1 GPU` — what a task needs of its node. */
function requirementsText(task: Pick<Task, 'requirements'>): string {
  const f = requirementsFormOf(task.requirements);
  return [
    f.labels,
    f.devices ? `device ${f.devices}` : '',
    f.test_devices ? `any test device with ${f.test_devices}` : '',
    task.requirements.gpu ? describeGpuRequest(task.requirements.gpu) : '',
  ]
    .filter(Boolean)
    .join(', ');
}

/** The tasks at the other end of a duplicate, under the title (VM-2826). */
function DuplicateLinks({
  label,
  tasks,
  onOpen,
}: {
  label: string;
  tasks: readonly BoardTask[];
  onOpen: (key: string) => void;
}) {
  return (
    <div className="mt-2" data-testid="task-duplicates">
      <p className="text-[12px] text-tx2">{label}</p>
      {tasks.map((t) => (
        <TaskLink key={t.id} t={t} onOpen={onOpen} />
      ))}
    </div>
  );
}

function TaskLink({ t, onOpen }: { t: Pick<Task, 'key' | 'title' | 'status'>; onOpen: (key: string) => void }) {
  return (
    <button
      type="button"
      onClick={() => onOpen(t.key)}
      className="flex w-full min-w-0 items-center gap-2 rounded px-1 py-1 text-start text-[13px] hover:bg-s2"
    >
      <span className="shrink-0 font-mono text-[12px] text-tx3">{t.key}</span>
      <span className="min-w-0 flex-1 truncate">{t.title}</span>
      <StatusPill status={t.status} />
    </button>
  );
}

/** A dependency: from the board list, else fetched (dependencies may live in another project). */
function DependencyRow({
  id,
  local,
  onOpen,
}: {
  id: string;
  local: BoardTask | undefined;
  onOpen: (key: string) => void;
}) {
  const q = useQuery({
    queryKey: taskKey(id),
    queryFn: () => api.ops.getTask({ params: { id } }) as Promise<Task>,
    enabled: !local,
    staleTime: 60_000,
  });
  const t = local ?? q.data;
  if (!t) return <span className="font-mono text-[12px] text-tx3">{q.error ? `${id} (not found)` : id}</span>;
  if (local) return <TaskLink t={t} onOpen={onOpen} />;
  return <OtherTaskLink t={t} />;
}

/** A task of another project: a link to its own board (VM-2827). */
function OtherTaskLink({ t }: { t: Pick<Task, 'key' | 'title' | 'status' | 'project_id'> }) {
  const slug = useProjectMap().get(t.project_id)?.slug;
  return (
    <span className="flex min-w-0 items-center gap-2 px-1 py-1 text-[13px]">
      <EntityLink
        to={slug ? { kind: 'task', project: slug, key: t.key } : null}
        className="flex min-w-0 flex-1 items-center gap-2 max-md:min-h-11"
      >
        <span className="shrink-0 font-mono text-[12px]">{t.key}</span>
        <span className="min-w-0 flex-1 truncate">{t.title}</span>
      </EntityLink>
      <StatusPill status={t.status} />
    </span>
  );
}

/** What a waiting task waits for: a request, often in another project (VM-2827), or an inbox item (`wait-owner`). */
function WaitingOn({ id, local, onOpen }: { id: string; local: BoardTask | undefined; onOpen: (key: string) => void }) {
  const q = useQuery({
    queryKey: taskKey(id),
    queryFn: () => api.ops.getTask({ params: { id } }) as Promise<Task>,
    enabled: !local,
    staleTime: 60_000,
    retry: false,
  });
  if (local) return <TaskLink t={local} onOpen={onOpen} />;
  if (q.data) return <OtherTaskLink t={q.data} />;
  // No such task: the id is an inbox item's.
  return (
    <EntityLink to={isNotFound(q.error) ? { kind: 'inbox', id } : null} className="font-mono text-[12px] break-all">
      {id}
    </EntityLink>
  );
}

function RunsAndCommits({
  task,
  project,
  commits: withCommits = true,
}: {
  task: Task;
  project: Project;
  /** The Commits section (expert mode). */
  commits?: boolean;
}) {
  const runs = useTaskRuns(task.id);
  const names = useRunNames();
  const list = runs.data ?? [];
  const commits = list.flatMap((r) => r.commits.map((c) => ({ ...c, run: r.id })));
  return (
    <>
      <Section fold title="Runs" right={<span className="font-mono normal-case">{list.length || ''}</span>}>
        <QueryRefreshError what="the runs" q={runs} />
        {runs.error && !runs.data ? (
          <ErrorLine className="text-[13px]">{errorMessage(runs.error)}</ErrorLine>
        ) : runs.isPending ? (
          <p className="text-[13px] text-tx3">Loading…</p>
        ) : list.length === 0 ? (
          <p className="text-[13px] text-tx3">No runs yet.</p>
        ) : (
          <ul className="flex flex-col gap-1">
            {list.map((r) => (
              // The row pattern (VM-2158): the run opens from the row, its node and account are links of their own.
              <li
                key={r.id}
                {...rowProps()}
                className={`${ROW} flex min-w-0 items-center gap-2 rounded px-1 py-1 text-[13px]`}
              >
                <RowLink
                  to={`/projects/${encodeURIComponent(project.slug)}/runs/${r.id}`}
                  className="flex shrink-0 items-center gap-2"
                  aria-label={`${r.mode} ${shortRun(r.id)} ${r.status}`}
                >
                  <ModePill mode={r.mode} />
                  <RunStatusPill status={r.status} />
                </RowLink>
                <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-tx3">
                  {r.model}
                  {r.node_id ? (
                    <>
                      {' · '}
                      <EntityLink {...names.nodeLink(r.node_id)}>{names.node(r.node_id)}</EntityLink>
                    </>
                  ) : null}
                  {r.account_id ? (
                    <>
                      {' · '}
                      <EntityLink {...names.accountLink(r.account_id)}>{names.account(r.account_id)}</EntityLink>
                    </>
                  ) : null}
                </span>
                <span className="shrink-0 text-[12px] text-tx3">{ago(r.started_at ?? r.created_at)}</span>
              </li>
            ))}
          </ul>
        )}
      </Section>
      {withCommits ? (
        <Section fold title="Commits" right={<span className="font-mono normal-case">{commits.length || ''}</span>}>
          {commits.length === 0 ? (
            <p className="text-[13px] text-tx3">{runs.isPending ? 'Loading…' : 'No commits yet.'}</p>
          ) : (
            <ul className="flex flex-col gap-1">
              {commits.map((c) => (
                <li key={`${c.run}-${c.repo}-${c.sha}`} className="flex min-w-0 items-baseline gap-2 text-[13px]">
                  <span className="shrink-0 font-mono text-[12px] text-blue">{c.sha.slice(0, 7)}</span>
                  <EntityLink
                    to={{ kind: 'repo', project: project.slug }}
                    className="shrink-0 font-mono text-[11px] text-tx3"
                  >
                    {c.repo}
                  </EntityLink>
                  <EntityLink
                    to={{ kind: 'run', project: project.slug, id: c.run }}
                    className="shrink-0 font-mono text-[11px] text-tx3"
                  >
                    {shortRun(c.run)}
                  </EntityLink>
                  <span className="min-w-0 truncate text-tx2" title={c.message}>
                    {c.message ?? ''}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </Section>
      ) : null}
    </>
  );
}

function useTaskInbox(task: Task) {
  return useQuery({
    queryKey: taskInboxKey(task.id),
    queryFn: async () =>
      (
        (await api.ops.listInbox({ query: { filter: { task_ids: task.id }, limit: 50 } })) as {
          items: InboxItem[];
        }
      ).items,
  });
}

const ASSUMPTION_TONE = { open: 'blue', ok: 'green', changed: 'ac', auto: 'gray', dismissed: 'gray' } as const;

/** The task's assumptions, each with the state of its inbox item (task VM-97: open / OK / changed / auto). */
function Assumptions({ task, mode }: { task: Task; mode: UiMode }) {
  const items = useTaskInbox(task).data ?? [];
  return (
    <ul className="flex list-disc flex-col gap-1.5 pl-4 text-[13px] text-tx2">
      {task.assumptions.map((a, i) => {
        const s = assumptionState(a, items);
        return (
          <li key={i} className="break-words">
            {s ? (
              <Link
                to={`/inbox?item=${s.id}`}
                className="mr-1.5 inline-flex align-[1px]"
                title="Open the inbox item of this assumption"
              >
                <Pill tone={ASSUMPTION_TONE[s.state]}>{assumptionLabel(s.state, mode)}</Pill>
              </Link>
            ) : null}
            <TaskKeyText text={s ? assumptionText(a) : a} />
          </li>
        );
      })}
    </ul>
  );
}

function InboxLinks({ task }: { task: Task }) {
  const q = useTaskInbox(task);
  const items = q.data ?? [];
  return (
    <Section fold title="Inbox" right={<span className="font-mono normal-case">{items.length || ''}</span>}>
      <QueryRefreshError what="the inbox items" q={q} />
      {q.error && !q.data ? (
        <ErrorLine className="text-[13px]">{errorMessage(q.error)}</ErrorLine>
      ) : items.length === 0 ? (
        <p className="text-[13px] text-tx3">{q.isPending ? 'Loading…' : 'No inbox items.'}</p>
      ) : (
        <ul className="flex flex-col gap-1">
          {items.map((i) => (
            <li key={i.id}>
              <Link
                to={`/inbox?item=${i.id}`}
                className="flex min-w-0 items-center gap-2 rounded px-1 py-1 text-[13px] hover:bg-s2"
              >
                <Pill
                  tone={
                    i.type === 'question'
                      ? 'blue'
                      : i.type === 'proposal'
                        ? 'yellow'
                        : i.type === 'assumption'
                          ? 'gray'
                          : 'ac'
                  }
                >
                  {typeLabel(i.type)}
                </Pill>
                <span className="min-w-0 flex-1 truncate">{i.title}</span>
                <StatusPill status={i.status} />
              </Link>
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}

/**
 * The task's run profile (VM-1913): account, model and effort of its dev runs; without one its lane's applies (shown as
 * "from lane"). Edited in the run profile dialog; Clear there removes it.
 */
/** The task's cost so far (VM-1748): its share of its work runs, and why it is marked when it costs an outlier. */
function TaskCostField({ task, project }: { task: Task; project: Project }) {
  const q = useTaskCosts(project.id);
  return (
    <TaskCostView
      taskId={task.id}
      costs={q.data}
      pending={q.isPending}
      error={q.error}
      retrying={q.isFetching}
      onRetry={() => void q.refetch()}
    />
  );
}

/** The Edit link of a field that is changed in place; without a value the link stands alone, its tooltip says why. */
function EditLink({ label, hint, onClick }: { label: string; hint: string | undefined; onClick: () => void }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={hint ?? label}
      onClick={onClick}
      className="text-[13px] text-blue hover:underline max-md:min-h-11 max-md:min-w-11 max-md:text-start"
    >
      Edit
    </button>
  );
}

function RunProfileField({ task, lane }: { task: Task; lane: LaneView | undefined }) {
  const client = useQueryClient();
  const [editing, setEditing] = useState(false);
  const own = runProfileSet(task.run_profile) ? task.run_profile : null;
  const inherited = !own && lane && runProfileSet(lane.run_profile) ? lane.run_profile : null;
  const save = async (run_profile: RunProfile | null) => {
    const t = (await api.ops.updateTask(
      { params: { id: task.id }, body: { run_profile } },
      { ifVersion: task.version },
    )) as Task;
    client.setQueryData(taskKey(t.key), t);
    client.setQueryData(taskKey(t.id), t);
    setBoardTasks(client, t.project_id, (l) => upsert(l, t));
    void client.invalidateQueries({ queryKey: ['tasks'] });
  };
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-1.5" data-testid="drawer-run-profile">
      {own ? (
        <RunProfileBadge profile={own} wide />
      ) : inherited && lane ? (
        <>
          <RunProfileBadge profile={inherited} from={`lane ${lane.key}`} wide />
          <span className="text-[12px] text-tx3">{`from lane ${lane.key}`}</span>
        </>
      ) : null}
      <EditLink
        label="Edit the run profile"
        hint={own || inherited ? undefined : 'None set: the usual choice'}
        onClick={() => setEditing(true)}
      />
      {editing ? (
        <RunProfileDialog
          title={`Run profile of ${task.key}`}
          initial={own}
          save={save}
          onClose={() => setEditing(false)}
        />
      ) : null}
    </span>
  );
}

/** The status actions the owner may take now (the same rules as drag and drop); block / reject ask for a note. */
/**
 * The task's model per work mode (`model_override`, task VM-100): the mode profile's model is used where none is set.
 * Edited with the searchable model picker; an empty field clears that mode. Research and design tasks run in dev runs
 * (VM-1839/VM-1841): their `dev` entry applies; an old research/design entry is kept as it is, but no longer offered.
 */
function ModelOverrideField({ task }: { task: Task }) {
  const [editing, setEditing] = useState(false);
  const set = WORK_MODES.filter((m) => task.model_override[m]);
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-1.5">
      {set.map((m) => (
        <Tag key={m}>
          <span className="text-tx3">{m}</span> {task.model_override[m]}
        </Tag>
      ))}
      <EditLink
        label="Edit the model override"
        hint={set.length ? undefined : "None set: the mode's model"}
        onClick={() => setEditing(true)}
      />
      {editing ? <ModelOverrideDialog task={task} onClose={() => setEditing(false)} /> : null}
    </span>
  );
}

function ModelOverrideDialog({ task, onClose }: { task: Task; onClose: () => void }) {
  const client = useQueryClient();
  const [values, setValues] = useState<Record<WorkMode, string>>(
    () => Object.fromEntries(WORK_MODES.map((m) => [m, task.model_override[m] ?? ''])) as Record<WorkMode, string>,
  );
  const save = useMutation({
    mutationFn: () => {
      const legacy = Object.entries(task.model_override).filter(
        ([m]) => !(WORK_MODES as readonly string[]).includes(m),
      );
      const model_override = Object.fromEntries([
        ...legacy,
        ...WORK_MODES.filter((m) => values[m].trim()).map((m) => [m, values[m].trim()]),
      ]) as Task['model_override'];
      return api.ops.updateTask(
        { params: { id: task.id }, body: { model_override } as never },
        { ifVersion: task.version },
      ) as Promise<Task>;
    },
    onSuccess: (t) => {
      client.setQueryData(taskKey(t.key), t);
      client.setQueryData(taskKey(t.id), t);
      setBoardTasks(client, t.project_id, (l) => upsert(l, t));
      void client.invalidateQueries({ queryKey: ['tasks'] });
      onClose();
    },
  });
  return (
    <Dialog
      title={`Model for ${task.key}`}
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button kind="primary" disabled={save.isPending} onClick={() => save.mutate()}>
            Save
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <p className="text-[12px] text-tx2">
          Runs of this task use these models instead of the mode&apos;s; empty = the mode&apos;s model. It wins over the
          model policy.
        </p>
        {WORK_MODES.map((m) => (
          <div key={m} className="flex flex-col gap-1 text-[12px] text-tx2">
            <span>{`${m[0]!.toUpperCase()}${m.slice(1)} runs`}</span>
            <ModelPicker
              label={`Model for ${m} runs`}
              value={values[m]}
              placeholder="the mode's model"
              inputClassName="h-9 w-full min-w-0 rounded-md border border-bd bg-s1 px-2.5 font-mono text-[13px] text-tx placeholder:text-tx3 hover:border-tx3 max-md:h-11"
              onChange={(v) => setValues((cur) => ({ ...cur, [m]: v }))}
            />
          </div>
        ))}
        {save.error ? <ErrorLine className="text-[13px]">{errorMessage(save.error)}</ErrorLine> : null}
      </div>
    </Dialog>
  );
}

/**
 * A status action on the task: block / reject ask for their note first (`prompt` renders that dialog). It closes when
 * the master took the action; a refusal shows in it, with the note kept (VM-2721).
 */
/** The versions of a task (Activity › History). */
const taskHistoryHref = (project: Pick<Project, 'slug'>, task: Pick<Task, 'id'>) =>
  `/activity/history?entity=task&project=${project.slug}&id=${task.id}`;

function useTaskAct(task: Task): {
  run: (a: TaskAction) => void;
  pending: boolean;
  error: string | null;
  prompt: ReactNode;
} {
  const client = useQueryClient();
  const mode = useSimple() ? 'simple' : 'expert';
  const [asking, setAsking] = useState<TaskAction | null>(null);
  type Extra = Parameters<typeof actOnTask>[4];
  const act = useMutation({
    mutationFn: ({ action, note, extra }: { action: TaskAction; note?: string; extra?: Extra }) =>
      actOnTask(task, action, note, undefined, extra),
    onSuccess: (t) => {
      client.setQueryData(taskKey(t.key), t);
      client.setQueryData(taskKey(t.id), t);
      setBoardTasks(client, t.project_id, (l) => upsert(l, t));
      void client.invalidateQueries({ queryKey: ['tasks'] });
      void client.invalidateQueries({ queryKey: ['inbox'] });
    },
    // A stale version: load the task as it is now, so that the next press goes through.
    onError: () => void client.invalidateQueries({ queryKey: ['tasks'] }),
  });
  const error = act.error ? errorMessage(act.error) : null;
  const back = () => {
    setAsking(null);
    if (!act.isPending) act.reset();
  };
  const confirm = (action: TaskAction, note: string, extra?: Extra) =>
    act.mutate({ action, note, ...(extra ? { extra } : {}) }, { onSuccess: () => setAsking(null) });
  const question = { task, busy: act.isPending, error };
  return {
    run: (a) => {
      if (!asksFirst(a, mode)) return act.mutate({ action: a });
      act.reset(); // an earlier action's error does not belong in this dialog
      setAsking(a);
    },
    pending: act.isPending,
    error: asking ? null : error,
    prompt:
      asking === 'cancel' ? (
        <CancelTaskDialog
          {...question}
          onClose={back}
          onConfirm={(note, original) => confirm('cancel', note, original ? { duplicate_of: original.id } : undefined)}
        />
      ) : asking === 'verify' ? (
        <VerifyTaskDialog
          {...question}
          onClose={back}
          onConfirm={(note, noBrowser) => confirm('verify', note, noBrowser ? { no_browser: true } : undefined)}
        />
      ) : asking ? (
        <NotePrompt {...question} action={asking} onCancel={back} onConfirm={(note) => confirm(asking, note)} />
      ) : null,
  };
}

type TaskQuestion = 'start' | 'pause' | 'model' | 'undo' | 'delete';

const TaskQuestionsContext = createContext<{
  act: ReturnType<typeof useTaskAct>;
  ask: (question: TaskQuestion) => void;
  /** The run started here on this task, for the action row's note. */
  started: Run | null;
} | null>(null);

function useTaskQuestions() {
  const questions = useContext(TaskQuestionsContext);
  if (!questions) throw new Error('The actions of a task need <TaskQuestions> around them.');
  return questions;
}

/**
 * The dialogs the task's actions open, around both places that offer them: the action row and the phone's bar. A window
 * that gets narrower or wider (a phone turned on its side) swaps those two; the open dialog and what was typed in it
 * stay (VM-3091, VM-3093).
 */
export function TaskQuestions({
  task,
  project,
  onDeleted,
  children,
}: {
  task: Task;
  project: Project;
  onDeleted: () => void;
  children: ReactNode;
}) {
  const act = useTaskAct(task);
  const [asked, ask] = useState<TaskQuestion | null>(null);
  const [started, setStarted] = useState<{ task: string; run: Run } | null>(null);
  const close = () => ask(null);
  const pauseTarget = { kind: 'task', id: task.id, key: task.key, status: task.status } as const;
  return (
    <TaskQuestionsContext.Provider value={{ act, ask, started: started?.task === task.id ? started.run : null }}>
      {children}
      {act.prompt}
      {asked === 'start' ? (
        <StartRunDialog
          project={project}
          task={task}
          onClose={close}
          onStarted={(run) => {
            close();
            setStarted({ task: task.id, run });
          }}
        />
      ) : null}
      {asked === 'pause' ? <PauseAfterDialog projectId={project.id} target={pauseTarget} onClose={close} /> : null}
      {asked === 'model' ? <ModelOverrideDialog task={task} onClose={close} /> : null}
      {asked === 'undo' ? (
        <UndoTaskDialog task={task} historyHref={taskHistoryHref(project, task)} onClose={close} />
      ) : null}
      {asked === 'delete' ? <DeleteTaskDialog task={task} onClose={close} onDeleted={onDeleted} /> : null}
    </TaskQuestionsContext.Provider>
  );
}

/**
 * The task's actions in one row under the title (VM-2755), everywhere but in the phone drawer (its bar has them): the run
 * button first, Mark done (in review Done without test, and Reject), everything else behind ⋯. A pause point once set shows below with
 * Remove.
 */
function TaskActionRow({ task, project }: { task: Task; project: Project }) {
  const { act, ask, started } = useTaskQuestions();
  const mode = useSimple() ? 'simple' : 'expert';
  const { shown, more } = drawerActions(task);
  const runs = useTaskRuns(task.id);
  const pauseTarget = { kind: 'task', id: task.id, key: task.key, status: task.status } as const;
  const points = usePausePoints(project.id);
  const pausePoint = pointFor(points.data, pauseTarget);
  const closed = ['done', 'verified', 'cancelled'].includes(task.status);
  const statusItem = (a: TaskAction): MenuItem => ({
    label: `${actionLabel(a, mode, task)}${asksFirst(a, mode) ? '…' : ''}`,
    onPick: () => act.run(a),
    danger: a === 'cancel',
  });
  const groups: MenuItem[][] = [
    more.filter((a) => a !== 'cancel').map(statusItem),
    points.data && !closed && !pausePoint
      ? [{ label: `${pauseAfterLabel(mode)}…`, icon: <PauseCircle size={13} />, onPick: () => ask('pause') }]
      : [],
    [{ label: 'Undo my last change…', icon: <Undo2 size={13} />, onPick: () => ask('undo') }],
    [
      ...more.filter((a) => a === 'cancel').map(statusItem),
      { label: 'Delete task…', icon: <Trash2 size={13} />, onPick: () => ask('delete'), danger: true },
    ],
  ];
  return (
    <div className="flex flex-col gap-2 px-4 pb-3">
      <div className="flex flex-wrap items-center gap-1.5">
        <StartRunAction task={task} project={project} runs={runs.data} started={started} onStart={() => ask('start')} />
        <div className="contents" role="group" aria-label="Status actions">
          {shown.map((a) => (
            <Button
              key={a}
              className="px-2.5!"
              title={actionHint(a, task)}
              disabled={act.pending}
              onClick={() => act.run(a)}
            >
              {actionLabel(a, mode, task)}
            </Button>
          ))}
          <MoreActions groups={groups.filter((g) => g.length > 0)} disabled={act.pending} />
        </div>
      </div>
      {act.error ? <ErrorLine className="text-[13px]">{act.error}</ErrorLine> : null}
      {pausePoint ? <PauseAfter projectId={project.id} target={pauseTarget} /> : null}
    </div>
  );
}

interface MenuItem {
  label: string;
  icon?: ReactNode;
  onPick: () => void;
  danger?: boolean;
}

/** ⋯ at the end of the action row: the rarer actions in a small menu, groups behind dividers. */
function MoreActions({ groups, disabled }: { groups: MenuItem[][]; disabled: boolean }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  // Opens to the right of the button, or to its left where it would leave the panel (VM-2755).
  const [left, setLeft] = useState(false);
  useLayoutEffect(() => {
    if (!open || !root.current || !menu.current) return;
    const panel = root.current.closest('aside, article')?.getBoundingClientRect().right ?? window.innerWidth;
    setLeft(root.current.getBoundingClientRect().left + menu.current.offsetWidth > panel - 8);
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const onEvent = (e: Event) => {
      if (e.type === 'keydown' && (e as KeyboardEvent).key !== 'Escape') return;
      if (e.type === 'pointerdown' && root.current?.contains(e.target as Node)) return;
      setOpen(false);
    };
    window.addEventListener('pointerdown', onEvent);
    window.addEventListener('keydown', onEvent);
    return () => {
      window.removeEventListener('pointerdown', onEvent);
      window.removeEventListener('keydown', onEvent);
    };
  }, [open]);
  return (
    <div ref={root} className="relative">
      <button
        type="button"
        aria-label="More actions"
        title="More actions"
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => setOpen(!open)}
        className="inline-flex size-8 shrink-0 items-center justify-center rounded-md border border-bd bg-s2 text-tx hover:bg-s3 disabled:cursor-not-allowed disabled:opacity-50 max-md:size-11"
      >
        <Ellipsis size={14} aria-hidden="true" />
      </button>
      {open ? (
        <div
          ref={menu}
          role="menu"
          aria-label="More actions"
          className={`absolute z-20 mt-1 flex min-w-44 flex-col rounded-md border border-bd bg-s1 py-1 whitespace-nowrap shadow-xl ${left ? 'right-0' : 'left-0'}`}
        >
          {groups.map((items, i) => (
            <div key={i} role="group" className={i ? 'mt-1 border-t border-bd pt-1' : ''}>
              {items.map((item) => (
                <button
                  key={item.label}
                  type="button"
                  role="menuitem"
                  className={`flex h-8 w-full items-center gap-2 px-3 text-start text-[13px] hover:bg-s2 focus-visible:bg-s2 focus-visible:outline-none max-md:h-11 ${item.danger ? 'text-red' : ''}`}
                  onClick={() => {
                    setOpen(false);
                    item.onPick();
                  }}
                >
                  {item.icon ? (
                    <span aria-hidden="true" className={`shrink-0 ${item.danger ? '' : 'text-tx3'}`}>
                      {item.icon}
                    </span>
                  ) : null}
                  {item.label}
                </button>
              ))}
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

const NOTE_HINT: Partial<Record<TaskAction, string>> = {
  block: 'The note becomes the context of the blocked inbox item.',
  reject: 'The note becomes the handoff; the attempt counter goes up.',
};

const SIMPLE_HOLD_HINT = 'Needs me shows the note with the task.';

/** Asks for the note of a block / reject before the action runs; the caller closes it once the action went through. */
export function NotePrompt({
  task,
  action,
  busy = false,
  error = null,
  onCancel,
  onConfirm,
}: {
  task: Pick<Task, 'key'>;
  action: TaskAction;
  /** The action is on its way to the master. */
  busy?: boolean;
  /** Why the last try failed; the note stays for the next one. */
  error?: string | null;
  onCancel: () => void;
  onConfirm: (note: string) => void;
}) {
  const [note, setNote] = useState('');
  const mode = useSimple() ? 'simple' : 'expert';
  const hint = mode === 'simple' && action === 'block' ? SIMPLE_HOLD_HINT : NOTE_HINT[action];
  return (
    <Dialog
      title={actionTitle(action, task.key, mode)}
      onClose={onCancel}
      actions={
        <>
          <Button onClick={onCancel}>Back</Button>
          <Button kind="primary" disabled={busy} onClick={() => onConfirm(note)}>
            {actionLabel(action, mode)}
          </Button>
        </>
      }
    >
      <label htmlFor="task-action-note" className="mb-1 block text-[12px]">
        Note {action === 'block' ? '(what is needed)' : '(why)'}
      </label>
      <textarea
        id="task-action-note"
        value={note}
        rows={4}
        onChange={(e) => setNote(e.target.value)}
        className={AREA}
      />
      {hint ? <p className="mt-1 text-[12px] text-tx3">{hint}</p> : null}
      {error ? <ErrorLine className="mt-2 text-[13px]">{error}</ErrorLine> : null}
    </Dialog>
  );
}

function DeleteTaskDialog({ task, onClose, onDeleted }: { task: Task; onClose: () => void; onDeleted: () => void }) {
  const client = useQueryClient();
  const del = useMutation({
    mutationFn: () => api.ops.deleteTask({ params: { id: task.id } }, { ifVersion: task.version }),
    onSuccess: () => {
      setBoardTasks(client, task.project_id, (l) => l.filter((t) => t.id !== task.id));
      void client.invalidateQueries({ queryKey: ['tasks'] });
      onClose();
      onDeleted();
    },
  });
  return (
    <Dialog
      title={`Delete ${task.key}?`}
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Keep</Button>
          <Button kind="danger" disabled={del.isPending} onClick={() => del.mutate()}>
            Delete
          </Button>
        </>
      }
    >
      The task is removed from other tasks&apos; dependencies and its subtasks are detached. Its key is never reused.
      Cancel the task instead to keep its history.
      {del.error ? <ErrorLine className="mt-2">{errorMessage(del.error)}</ErrorLine> : null}
    </Dialog>
  );
}

/** The task's pull requests and synced issue (SPEC §17.13, VM-775): number, title, state, a link to the provider. */
function TaskGitLinks({ task }: { task: Task }) {
  const q = useGitLinks(task.project_id, task.id);
  const links = q.data ?? [];
  if (!links.length) return null;
  return (
    <DrawerField label={links.every((l) => l.kind === 'issue') ? 'Issue' : 'Pull requests'}>
      <ul className="flex min-w-0 flex-col gap-1" data-testid="task-git-links">
        {links.map((l) => (
          <li key={l.id} className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-[12px]">
            <GitLinkAnchor link={l} className="min-w-0" />
            <GitLinkState link={l} />
          </li>
        ))}
      </ul>
    </DrawerField>
  );
}

/** The CI of the task's newest run branch, per repo (VM-2838); nothing where the repo host has no CI to show. */
function TaskCi({ task, project }: { task: Task; project: Project }) {
  const offered = useCiOffered(project.id);
  const runs = useTaskRuns(task.id).data;
  const branches = Object.entries(runs?.find((r) => Object.keys(r.branches ?? {}).length > 0)?.branches ?? {});
  if (!offered || !branches.length) return null;
  return (
    <DrawerField label="CI">
      <ul className="flex min-w-0 flex-col gap-1 text-[12px]" data-testid="task-ci">
        {branches.map(([repo, branch]) => (
          <li key={repo} className="min-w-0 [overflow-wrap:anywhere]">
            {`${repo} · `}
            <span className="font-mono text-tx2">{branch}</span>{' '}
            <CiBranchLink project={project} repo={repo} branch={branch} />
          </li>
        ))}
      </ul>
    </DrawerField>
  );
}

/** Why no test run takes this review task now (VM-2175, `inputs.review_skipped` of the project's next mode). */
function TestWaitField({ task }: { task: Pick<Task, 'key' | 'project_id'> }) {
  const skipped = useNextMode(task.project_id).data?.inputs?.review_skipped?.find((s) => s.key === task.key);
  if (!skipped) return null;
  return (
    <DrawerField label="Not tested">
      <span className="block text-[12px] break-words text-yellow" data-testid="task-test-wait">
        {skipped.reason}
      </span>
    </DrawerField>
  );
}
