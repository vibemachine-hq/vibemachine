/**
 * Pause points in the UI (task VM-175, VM-95; SPEC §6.2): "Pause after this" in the task and milestone drawers, and
 * the pending points with Remove under the project header. A point pauses the project once its tasks reach review or
 * done (or every task of its milestone is done); with focus, runs get only those tasks until then. Queries are keyed
 * under `pause_point`, the event domain of `pause_point.created|deleted|fired`, so other tabs refresh live.
 *
 * Pause after cycle (task VM-945): a pending `cycle` point means the project drains — {@link DrainingLine} under the
 * header says so with what it still waits for and Cancel drain (resume); the pending-points list skips it. It is always
 * in sight (VM-3195): never only inside the status details, the phone's Status sheet or a menu.
 *
 * Expert mode (VM-2846): a point with focus takes tasks that may still run (`allow`), and Pause after cycle first asks
 * what happens to fixes the tests ask for (`fixups`); both lines under the header say what may still run.
 */
import { type BoardTask } from '../board/boardData.js';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { CycleFixups, PausePoint, PausePointCreate, Task } from '@vibem/shared';
import { Hourglass, PauseCircle, X } from 'lucide-react';
import { useId, useState } from 'react';
import { api, errorMessage } from '../../lib/api.js';
import { SCHEDULER_KEY } from '../../ui/scheduler.js';
import { useMe } from '../../auth/AuthGate.js';
import { ErrorLine } from '../../ui/kit.js';
import { ENTITY_HIT, EntityLink } from '../../ui/EntityLink.js';
import { ExpertOnly, useKitMode } from '../../ui/simple.js';
import { Button, Dialog, INPUT, Segmented } from '../controls.js';
import { useSimple } from '../../ui/uiMode.js';
import { useBoardTasks, useTasksNamed } from '../board/useBoard.js';
import { pauseAfterLabel } from '../board/model.js';
import { NOT_ALLOWED } from '../../ui/notAllowed.js';

export const pausePointsKey = (projectId: string) => ['pause_point', projectId] as const;

export function usePausePoints(projectId: string) {
  return useQuery({
    queryKey: pausePointsKey(projectId),
    queryFn: async () =>
      (await api.ops.listPausePoints({ params: { id: projectId }, query: { limit: 500 } as never }))
        .items as PausePoint[],
    // What a drain waits for (VM-945) changes with runs, merges and tests, not with pause point events.
    refetchInterval: (q) => (q.state.data?.some(isDraining) ? 15_000 : false),
  });
}

/** Still waiting to fire: one-shot points until they fired, recurring ones always (as the master's `pending`). */
export const isPending = (p: Pick<PausePoint, 'fired_at' | 'recurring'>) => p.recurring || p.fired_at === null;

/** A pending pause after cycle (VM-945): the project drains. */
export const isDraining = (p: PausePoint) => p.trigger.kind === 'cycle' && isPending(p);

/** The project's pending pause after cycle (VM-945), if it drains. */
export function useDraining(projectId: string): PausePoint | null {
  return usePausePoints(projectId).data?.find(isDraining) ?? null;
}

/** The button that ends a drain; simple mode has no "drain" (VM-2198). */
export const cancelDrainLabel = (simple: boolean) => (simple ? 'Cancel pause' : 'Cancel drain');

/**
 * The two pause choices of the header's Pause menu and the phone sheet. Simple mode (VM-2198) words them without the
 * work cycle: "Pause now" / "Pause when the current work is done". While the project drains the second one cancels the
 * drain (VM-3195).
 */
export function pauseChoices(simple: boolean, draining: boolean) {
  const now = {
    label: 'Pause now',
    hint: simple ? 'nothing new starts; work in progress goes on' : 'no automatic run starts; active runs go on',
  };
  if (draining) {
    return { now, after: { label: cancelDrainLabel(simple), hint: 'do not pause; take new tasks again' } };
  }
  return {
    now,
    after: simple
      ? { label: 'Pause when the current work is done', hint: 'finish the work in progress, then pause' }
      : { label: 'Pause after cycle', hint: 'no new tasks; let running work merge and get tested, then pause' },
  };
}

/** Cancels the drain: `POST /projects/:id/resume` on a draining project removes the point (VM-945). */
export function useCancelDrain(projectId: string) {
  const invalidate = useInvalidate(projectId);
  const client = useQueryClient();
  return useMutation({
    mutationFn: () => api.ops.resumeProject({ params: { id: projectId } }),
    onSuccess: () => {
      invalidate();
      void client.invalidateQueries({ queryKey: ['projects'] });
    },
  });
}

/** Pause after cycle (VM-945): starts the drain (the master pauses at once when nothing is in flight). */
export function usePauseAfterCycle(projectId: string, onDone?: () => void) {
  const invalidate = useInvalidate(projectId);
  const client = useQueryClient();
  return useMutation({
    mutationFn: (fixups?: CycleFixups) =>
      api.ops.createPausePoint({
        params: { id: projectId },
        body: { after_cycle: true, ...(fixups ? { fixups } : {}) },
      }),
    onSuccess: () => {
      invalidate();
      void client.invalidateQueries({ queryKey: ['projects'] });
      onDone?.();
    },
  });
}

/** Expert mode's question before Pause after cycle (VM-2846): what happens to tasks a test run sends back. */
export function PauseAfterCycleDialog({
  pending,
  error,
  onPause,
  onClose,
}: {
  pending: boolean;
  error: unknown;
  onPause: (fixups: CycleFixups) => void;
  onClose: () => void;
}) {
  const refused = usePauseRefusal();
  const [fixups, setFixups] = useState<CycleFixups>('leave');
  const choice = (value: CycleFixups, label: string, hint: string) => (
    <label className="flex items-start gap-2 max-md:min-h-11">
      <input
        type="radio"
        name="cycle-fixups"
        className="mt-1"
        checked={fixups === value}
        disabled={refused !== null}
        onChange={() => setFixups(value)}
      />
      <span className="min-w-0">
        <span className="block text-tx">{label}</span>
        <span className="block text-[12px] text-tx3">{hint}</span>
      </span>
    </label>
  );
  return (
    <Dialog
      title="Pause after cycle"
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button kind="primary" disabled={pending || refused !== null} onClick={() => onPause(fixups)}>
            Pause after cycle
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <p>No new tasks start. The project pauses when the work in flight is merged and tested.</p>
        <fieldset className="flex min-w-0 flex-col gap-2">
          <legend className="mb-1.5 text-[12px] text-tx3">When a test run sends a task back for fixes</legend>
          {choice('leave', 'Leave it for after the pause', 'The task waits in ready; the pause comes sooner.')}
          {choice('include', 'Fix it before the pause', 'Dev runs may still take the tasks of this cycle.')}
        </fieldset>
        {refused ? <p className="text-[12px] text-tx2">{refused}</p> : null}
        {error ? <ErrorLine>{errorMessage(error)}</ErrorLine> : null}
      </div>
    </Dialog>
  );
}

/** Why the reader may not set a pause point; null when they may (the master has the last word). */
function usePauseRefusal(): string | null {
  const me = useMe().data;
  return me && me.scope !== 'owner' ? NOT_ALLOWED : null;
}

/** `PausePointCreate.allow` takes at most this many. */
const ALLOW_MAX = 50;

/** Tasks a focus may let through besides its own: open ones, not the target nor the milestone's, not chosen yet. */
export function allowable(tasks: readonly BoardTask[], target: PauseTarget, chosen: readonly string[]): BoardTask[] {
  return tasks.filter(
    (t) =>
      !['done', 'verified', 'cancelled'].includes(t.status) &&
      !chosen.includes(t.key) &&
      (target.kind === 'task' ? t.id !== target.id : t.milestone_id !== target.id),
  );
}

/** "VM-1, VM-2 and 3 more": the tasks a point lets through, by key; ids of deleted or unknown tasks only count. */
export function allowText(allow: readonly string[], tasks: readonly Pick<Task, 'id' | 'key'>[]): string {
  const keys = allow.flatMap((id) => tasks.find((t) => t.id === id)?.key ?? []);
  const shown = keys.slice(0, 6);
  const rest = allow.length - shown.length;
  if (shown.length === 0) return rest === 1 ? '1 other task' : `${rest} other tasks`;
  return `${shown.join(', ')}${rest ? ` and ${rest} more` : ''}`;
}

export function AllowPicker({
  projectId,
  target,
  value,
  onChange,
}: {
  projectId: string;
  target: PauseTarget;
  value: string[];
  onChange: (keys: string[]) => void;
}) {
  const id = useId();
  const tasks = useBoardTasks(projectId);
  const offered = allowable(tasks.data ?? [], target, value);
  const full = value.length >= ALLOW_MAX;
  return (
    <div className="flex min-w-0 flex-col gap-1.5 pl-6 max-md:pl-0">
      <label htmlFor={id} className="text-[12px] text-tx3">
        May also run
      </label>
      {value.length ? (
        <ul aria-label="Tasks that may still run" className="flex min-w-0 flex-wrap gap-1.5">
          {value.map((key) => (
            <li key={key} className="max-w-full">
              <Button label={`Remove ${key}`} onClick={() => onChange(value.filter((k) => k !== key))}>
                <span className="font-mono">{key}</span>
                <X size={12} aria-hidden="true" />
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
      <select
        id={id}
        className={INPUT}
        value=""
        disabled={full || offered.length === 0}
        onChange={(e) => e.target.value && onChange([...value, e.target.value])}
      >
        <option value="">
          {full
            ? `At most ${ALLOW_MAX} tasks`
            : offered.length
              ? 'Add a task…'
              : tasks.isPending
                ? 'Loading tasks…'
                : tasks.error
                  ? 'The tasks could not be loaded'
                  : 'No other open task'}
        </option>
        {offered.map((t) => (
          <option key={t.id} value={t.key}>
            {`${t.key} · ${t.title}`}
          </option>
        ))}
      </select>
      {tasks.error && !tasks.data ? <ErrorLine>{errorMessage(tasks.error)}</ErrorLine> : null}
    </div>
  );
}

export type PauseTarget =
  | { kind: 'task'; id: string; key: string; status: Task['status'] }
  | { kind: 'milestone'; id: string; key: string; done: boolean };

/** The pending point whose trigger is this task (among others) or this milestone, if any. */
export function pointFor(points: readonly PausePoint[] | undefined, target: PauseTarget): PausePoint | undefined {
  return (points ?? [])
    .filter(isPending)
    .find((p) =>
      target.kind === 'task'
        ? p.trigger.kind === 'tasks' && p.trigger.task_ids.includes(target.id)
        : p.trigger.kind === 'milestone' && p.trigger.milestone_id === target.id,
    );
}

function useInvalidate(projectId: string) {
  const client = useQueryClient();
  return () => {
    void client.invalidateQueries({ queryKey: pausePointsKey(projectId) });
    void client.invalidateQueries({ queryKey: SCHEDULER_KEY });
  };
}

export function useRemovePoint(projectId: string) {
  const invalidate = useInvalidate(projectId);
  return useMutation({
    mutationFn: (pid: string) => api.ops.deletePausePoint({ params: { id: projectId, pid } }),
    onSuccess: invalidate,
  });
}

/**
 * "Pause after this" for a task or milestone drawer: opens the dialog; when a pending point already names it, says so
 * with Remove instead. Nothing for closed tasks and done milestones (the point would fire at once).
 */
export function PauseAfter({ projectId, target }: { projectId: string; target: PauseTarget }) {
  const q = usePausePoints(projectId);
  const remove = useRemovePoint(projectId);
  const [open, setOpen] = useState(false);
  const closed =
    target.kind === 'task' ? ['done', 'verified', 'cancelled'].includes(target.status) : target.done === true;
  const existing = pointFor(q.data, target);
  if (!q.data || (closed && !existing)) return null;
  return (
    <div data-testid="pause-after">
      {existing ? (
        <div className="flex min-w-0 flex-col items-start gap-2 text-[12px] text-tx2">
          <p className="flex min-w-0 items-start gap-1.5">
            <PauseCircle size={14} className="mt-px shrink-0 text-yellow" aria-hidden="true" />
            <span className="min-w-0 break-words">
              The project pauses {existing.label}
              {existing.focus ? ' · focus' : ''}
              {existing.recurring ? ' · every time' : ''}
            </span>
          </p>
          <Button
            disabled={remove.isPending}
            label={`Remove pause point ${existing.label}`}
            onClick={() => remove.mutate(existing.id)}
          >
            <X size={13} aria-hidden="true" /> Remove
          </Button>
          {remove.error ? <ErrorLine>{errorMessage(remove.error)}</ErrorLine> : null}
        </div>
      ) : (
        <Button onClick={() => setOpen(true)}>
          <PauseCircle size={13} aria-hidden="true" /> Pause after this
        </Button>
      )}
      {open ? <PauseAfterDialog projectId={projectId} target={target} onClose={() => setOpen(false)} /> : null}
    </div>
  );
}

/** `target` = a task: simple mode repeats the words of its menu entry, Stop after this task (VM-2509). */
export function PauseAfterDialog({
  projectId,
  target,
  onClose,
}: {
  projectId: string;
  target: PauseTarget;
  onClose: () => void;
}) {
  const invalidate = useInvalidate(projectId);
  const [on, setOn] = useState<'done' | 'review'>('done');
  const [focus, setFocus] = useState(false);
  const [allow, setAllow] = useState<string[]>([]);
  const [recurring, setRecurring] = useState(false);
  const expert = useKitMode() !== 'simple';
  const refused = usePauseRefusal();
  const add = useMutation({
    mutationFn: () => {
      // Without focus everything may run: chosen tasks are kept in the form, not sent.
      const rest = { focus, recurring, ...(focus && allow.length ? { allow } : {}) };
      const body: PausePointCreate =
        target.kind === 'task' ? { after_tasks: [target.key], on, ...rest } : { after_milestone: target.key, ...rest };
      return api.ops.createPausePoint({ params: { id: projectId }, body });
    },
    onSuccess: () => {
      invalidate();
      onClose();
    },
  });
  const stop = useSimple() && target.kind === 'task';
  const what = target.kind === 'task' ? target.key : `milestone ${target.key}`;
  return (
    <Dialog
      title={`${stop ? 'Stop' : 'Pause'} after ${what}`}
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button kind="primary" disabled={add.isPending || refused !== null} onClick={() => add.mutate()}>
            {stop ? pauseAfterLabel('simple') : 'Add pause point'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <p>
          {target.kind === 'task'
            ? `The project pauses when ${target.key} reaches ${on}.`
            : `The project pauses when every task of ${target.key} is done.`}{' '}
          A running run finishes its own tasks but takes no new one, and {expert ? 'the inbox' : 'Needs me'} asks you to
          check and resume.
        </p>
        {target.kind === 'task' ? (
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[12px] text-tx3">When it reaches</span>
            <Segmented label="When it reaches" value={on} options={['done', 'review'] as const} onChange={setOn} />
          </div>
        ) : null}
        <label className="flex items-start gap-2 max-md:min-h-11 max-md:items-center">
          <input
            type="checkbox"
            className="mt-0.5 max-md:mt-0"
            checked={focus}
            onChange={(e) => setFocus(e.target.checked)}
          />
          <span>Focus: until then runs get only {target.kind === 'task' ? 'this task' : "this milestone's tasks"}</span>
        </label>
        {focus && expert ? (
          <AllowPicker projectId={projectId} target={target} value={allow} onChange={setAllow} />
        ) : null}
        <label className="flex items-start gap-2 max-md:min-h-11 max-md:items-center">
          <input
            type="checkbox"
            className="mt-0.5 max-md:mt-0"
            checked={recurring}
            onChange={(e) => setRecurring(e.target.checked)}
          />
          <span>Every time it happens, not just once</span>
        </label>
        {refused ? <p className="text-[12px] text-tx2">{refused}</p> : null}
        {add.error ? <ErrorLine>{errorMessage(add.error)}</ErrorLine> : null}
      </div>
    </Dialog>
  );
}

/** The pending pause points under the project header, each with Remove; nothing when there are none. */
export function PendingPausePoints({ projectId }: { projectId: string }) {
  const q = usePausePoints(projectId);
  const remove = useRemovePoint(projectId);
  const pending = (q.data ?? []).filter((p) => isPending(p) && !isDraining(p));
  const expert = useKitMode() !== 'simple';
  const lets = (p: PausePoint) => expert && p.focus && p.allow.length > 0;
  const allowed = pending.filter(lets).flatMap((p) => p.allow);
  const tasks = useTasksNamed(projectId, allowed);
  if (pending.length === 0) return null;
  return (
    <div
      data-testid="pause-points"
      className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-[12px] text-tx3"
    >
      <PauseCircle size={13} className="shrink-0" aria-hidden="true" />
      <span className="font-semibold text-tx2">Pause points:</span>
      <ul className="contents" aria-label="Pending pause points">
        {pending.map((p) => (
          <li
            key={p.id}
            className="inline-flex max-w-full min-w-0 items-center gap-1 rounded-full border border-bd py-0.5 pr-0.5 pl-2 text-tx2"
          >
            <span className="min-w-0 break-words">{p.label}</span>
            {p.focus ? <span className="shrink-0 text-[11px] font-semibold text-yellow">focus</span> : null}
            {lets(p) ? (
              <span className="min-w-0 text-[11px] break-words text-tx3">
                {`may still run: ${allowText(p.allow, tasks.data ?? [])}`}
              </span>
            ) : null}
            {p.recurring ? <span className="shrink-0 text-[11px] text-tx3">every time</span> : null}
            <button
              type="button"
              aria-label={`Remove pause point ${p.label}`}
              title="Remove"
              disabled={remove.isPending}
              onClick={() => remove.mutate(p.id)}
              className="flex size-5 shrink-0 items-center justify-center rounded-full text-tx3 hover:bg-s2 hover:text-tx disabled:opacity-50 max-md:size-8"
            >
              <X size={12} aria-hidden="true" />
            </button>
          </li>
        ))}
      </ul>
      {remove.error ? (
        <span role="alert" className="w-full text-red">
          {errorMessage(remove.error)}
        </span>
      ) : null}
    </div>
  );
}

/**
 * "Draining" under the project header (VM-945): no new tasks; the project pauses when what it lists has ended. Cancel
 * drain resumes normal operation.
 */
export function DrainingLine({ projectId }: { projectId: string }) {
  const point = useDraining(projectId);
  if (!point) return null;
  return (
    <DrainNotice
      projectId={projectId}
      waiting={point.waiting ?? []}
      fixups={point.trigger.kind === 'cycle' ? point.trigger.fixups : undefined}
    />
  );
}

/** What a drain means, what it waits for and Cancel drain; `compact` (project list, Dashboard): without the rest. */
export function DrainNotice({
  projectId,
  projectName,
  waiting,
  fixups,
  compact = false,
  slug,
}: {
  projectId: string;
  /** Names the project in the button's label where several are listed. */
  projectName?: string;
  waiting: readonly string[];
  fixups?: CycleFixups | undefined;
  compact?: boolean;
  /** Starts with the project's name, linked to its page (the Dashboard). */
  slug?: string;
}) {
  const simple = useKitMode() === 'simple';
  const cancel = useCancelDrain(projectId);
  const label = cancelDrainLabel(simple);
  const shown = compact ? 3 : 8;
  return (
    <div
      data-testid="draining"
      role="status"
      className="flex min-w-0 items-start gap-x-2 rounded-md border border-yellow/40 bg-yellow/10 px-2.5 py-1.5 text-[12px] text-tx2"
    >
      <Hourglass size={13} className="mt-1 shrink-0 text-yellow" aria-hidden="true" />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5 py-0.5 [overflow-wrap:anywhere]">
        <span>
          {slug ? (
            <>
              <EntityLink to={{ kind: 'project', slug }} className={`font-semibold text-tx ${ENTITY_HIT}`}>
                {projectName}
              </EntityLink>
              {' · '}
            </>
          ) : null}
          <span className="font-semibold text-yellow">
            {simple ? 'Pausing when the current work is done' : 'Draining: pauses after this cycle'}
          </span>
          {compact ? null : ' — no new tasks until then.'}
        </span>
        {waiting.length > 0 ? (
          <span className="text-tx3">
            <span className="font-semibold text-tx2">Waits for: </span>
            {waiting.slice(0, shown).join(' · ')}
            {waiting.length > shown ? ` · ${waiting.length - shown} more` : ''}
          </span>
        ) : (
          <span className="text-tx3">Nothing left in flight: pausing.</span>
        )}
        {fixups && !compact ? (
          <ExpertOnly>
            <span className="text-tx3">
              <span className="font-semibold text-tx2">May still start: </span>
              {fixups === 'include'
                ? 'merges, tests and fixes of this cycle’s tasks'
                : 'merges and tests; fixes wait until after the pause'}
            </span>
          </ExpertOnly>
        ) : null}
        {cancel.error ? (
          <span role="alert" className="text-red">
            {errorMessage(cancel.error)}
          </span>
        ) : null}
      </div>
      <button
        type="button"
        className="inline-flex h-7 shrink-0 items-center rounded-md border border-bd bg-bg px-2.5 text-[12px] font-semibold text-tx hover:bg-s2 disabled:opacity-50 max-md:h-11"
        aria-label={projectName ? `${label} of ${projectName}` : undefined}
        disabled={cancel.isPending}
        onClick={() => cancel.mutate()}
        title="Cancel the pause and take new tasks again"
      >
        {label}
      </button>
    </div>
  );
}
