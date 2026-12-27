/**
 * The action bar of Board › List's selection (VM-2825): how many tasks are selected, what can be done with all of them
 * (Status, Priority, Milestone, Cancel; in expert mode also Lane, Labels and Delete), the result of the last step with
 * the refused tasks and Undo. At the bottom of the list on desktop, above the tab bar on phones.
 */
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { LaneView, MilestoneView, Project, Task } from '@vibem/shared';
import { ChevronDown, X } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { plural } from '../../ui/format.js';
import { statusTone, toneVar } from '../../ui/kit.js';
import { PHONE_QUERY, useMediaQuery } from '../../ui/media.js';
import { Sheet, SHEET_ROW } from '../../ui/Sheet.js';
import { useDismiss } from '../../ui/useDismiss.js';
import { useSimple } from '../../ui/uiMode.js';
import { Button, Dialog, INPUT } from '../controls.js';
import {
  hiddenText,
  labelCounts,
  outcomeText,
  planStep,
  refusalGroups,
  runLane,
  runStep,
  runUndo,
  statusChoices,
  type BulkStep,
  type Outcome,
} from './bulkTasks.js';
import { setBoardTasks, type BoardTask } from './boardData.js';
import { lanesKey, priorityOption, STATUS_LABEL, upsert } from './model.js';

/** Runs a step (or its undo) on the project's tasks and brings the board's cached list up to date. */
export function useBulkStep(project: Project, onDone: (o: Outcome) => void) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (v: { step: BulkStep; tasks: BoardTask[]; lanes: LaneView[] } | { undo: Outcome }) => {
      if ('undo' in v) return runUndo(v.undo.title, v.undo.undo!);
      return v.step.kind === 'lane' ? runLane(project.id, v.step.lane, v.tasks, v.lanes) : runStep(v.step, v.tasks);
    },
    onSuccess: (o, v) => {
      onDone(o);
      const deleted = 'step' in v && v.step.kind === 'delete' ? new Set(o.changed.map((c) => c.before.id)) : null;
      setBoardTasks(client, project.id, (list) =>
        deleted
          ? list.filter((t) => !deleted.has(t.id))
          : o.changed.reduce((l, c) => (c.after ? upsert(l, c.after) : l), list),
      );
    },
    onSettled: () => {
      void client.invalidateQueries({ queryKey: ['tasks'] });
      void client.invalidateQueries({ queryKey: ['milestones'] });
      void client.invalidateQueries({ queryKey: lanesKey(project.id) });
    },
  });
}

interface Choice {
  key: string;
  label: string;
  /** How many of the selected tasks it applies to, when not all. */
  count?: number;
  dot?: string;
  onPick: () => void;
}

const ITEM =
  'flex min-h-8 w-full items-center gap-2 px-3 text-start text-[13px] hover:bg-s2 focus-visible:bg-s2 focus-visible:outline-none';

/** A button of the bar with its choices: a menu that opens upwards, a sheet on phones. */
function ChoiceMenu({
  label,
  choices,
  empty,
  disabled,
  title,
}: {
  label: string;
  choices: Choice[];
  empty: string;
  disabled: boolean;
  title: string | undefined;
}) {
  const [open, setOpen] = useState(false);
  const isPhone = useMediaQuery(PHONE_QUERY);
  const root = useRef<HTMLDivElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const close = () => setOpen(false);
  // The sheet closes itself (Escape, Back, the scrim).
  useDismiss(open && !isPhone, close, root);
  useEffect(() => {
    if (open) menu.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
  }, [open]);
  const items = (className: string, role?: 'menuitem') =>
    choices.length ? (
      choices.map((c) => (
        <button
          key={c.key}
          type="button"
          role={role}
          className={className}
          onClick={() => {
            close();
            c.onPick();
          }}
        >
          {c.dot ? (
            <span className="size-2 shrink-0 rounded-[2px]" style={{ background: c.dot }} aria-hidden="true" />
          ) : null}
          <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{c.label}</span>
          {c.count === undefined ? null : (
            <span className="shrink-0 text-[12px] text-tx3">{plural(c.count, 'task')}</span>
          )}
        </button>
      ))
    ) : (
      <p className="px-4 py-2 text-[13px] text-tx3">{empty}</p>
    );
  return (
    <div ref={root} className="relative max-md:grow">
      <button
        type="button"
        aria-haspopup={isPhone ? 'dialog' : 'menu'}
        aria-expanded={open}
        disabled={disabled}
        title={title}
        onClick={() => setOpen(!open)}
        className="inline-flex h-8 w-full items-center justify-center gap-1 rounded-md border border-bd bg-s2 px-3 text-[12px] text-tx hover:bg-s3 disabled:cursor-not-allowed disabled:opacity-50 max-md:h-11 max-md:px-2"
      >
        {label}
        <ChevronDown size={13} aria-hidden="true" className="shrink-0 text-tx3" />
      </button>
      {!open ? null : isPhone ? (
        <Sheet title={label} label={label} onClose={close}>
          {items(SHEET_ROW)}
        </Sheet>
      ) : (
        <div
          ref={menu}
          role="menu"
          tabIndex={-1}
          aria-label={label}
          onKeyDown={(e) => {
            if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
            e.preventDefault();
            const all = [...(menu.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])];
            const i = all.indexOf(document.activeElement as HTMLElement);
            all[(i + (e.key === 'ArrowDown' ? 1 : all.length - 1)) % all.length]?.focus();
          }}
          className="absolute bottom-full left-0 z-10 mb-1 max-h-72 w-60 overflow-y-auto rounded-lg border border-bd bg-s1 py-1 shadow-xl"
        >
          {items(ITEM, 'menuitem')}
        </div>
      )}
    </div>
  );
}

const keysText = (tasks: readonly BoardTask[]) =>
  tasks.length > 8
    ? `${tasks
        .slice(0, 8)
        .map((t) => t.key)
        .join(', ')} and ${tasks.length - 8} more`
    : tasks.map((t) => t.key).join(', ');

/** The question before Cancel and Delete: names how many tasks it changes, and which stay as they are. */
export function BulkConfirm({
  kind,
  tasks,
  onClose,
  onConfirm,
}: {
  kind: 'cancel' | 'delete';
  tasks: readonly BoardTask[];
  onClose: () => void;
  onConfirm: () => void;
}) {
  const plan = planStep({ kind }, tasks);
  const changes = plan.units.map((u) => u.task);
  const stay = tasks.length - changes.length;
  const working = changes.filter((t) => t.status === 'in_progress').length;
  const verb = kind === 'cancel' ? 'Cancel' : 'Delete';
  const what = `${verb} ${plural(changes.length, 'task')}`;
  return (
    <Dialog
      title={`${what}?`}
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Keep</Button>
          <Button kind="danger" disabled={!changes.length} onClick={onConfirm}>
            {what}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-2 [overflow-wrap:anywhere]">
        {changes.length ? <p className="font-mono text-[12px] text-tx">{keysText(changes)}</p> : null}
        {working ? <p>{`${plural(working, 'task')} in progress: a run may be working on it.`}</p> : null}
        {stay ? <p>{`${plural(stay, 'selected task')} cannot be cancelled any more and will not change.`}</p> : null}
        <p>
          {kind === 'cancel'
            ? 'Cancelled tasks keep their history and can be reopened.'
            : "This cannot be undone. The tasks are removed from other tasks' dependencies and their subtasks are detached. Cancel them instead to keep their history."}
        </p>
      </div>
    </Dialog>
  );
}

/** Labels: add one (typed or a known one) to every selected task, or remove one they carry. */
export function LabelDialog({
  tasks,
  labels,
  onClose,
  onPick,
}: {
  tasks: readonly BoardTask[];
  /** Every label of the project, offered while typing. */
  labels: readonly string[];
  onClose: () => void;
  onPick: (label: string, add: boolean) => void;
}) {
  const [text, setText] = useState('');
  const label = text.trim();
  const carried = labelCounts(tasks);
  return (
    <Dialog
      title={`Labels of ${plural(tasks.length, 'task')}`}
      onClose={onClose}
      actions={<Button onClick={onClose}>Close</Button>}
    >
      <form
        className="flex items-end gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (label) onPick(label, true);
        }}
      >
        <label className="flex min-w-0 flex-1 flex-col gap-1">
          <span className="text-[12px]">Add a label</span>
          <input
            className={INPUT}
            list="bulk-labels"
            maxLength={50}
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
        </label>
        <datalist id="bulk-labels">
          {labels.map((l) => (
            <option key={l} value={l} />
          ))}
        </datalist>
        <Button type="submit" kind="primary" disabled={!label} className="h-9!">
          Add
        </Button>
      </form>
      {carried.length ? (
        <div className="mt-3 flex flex-col gap-1.5">
          <span className="text-[12px]">Remove a label</span>
          <div className="flex flex-wrap gap-1.5">
            {carried.map((c) => (
              <Button
                key={c.label}
                className="max-w-full"
                label={`Remove label ${c.label} from ${plural(c.count, 'task')}`}
                onClick={() => onPick(c.label, false)}
              >
                <span className="min-w-0 truncate">{c.label}</span>
                <span className="text-tx3">{c.count}</span>
                <X size={12} aria-hidden="true" className="shrink-0" />
              </Button>
            ))}
          </div>
        </div>
      ) : null}
    </Dialog>
  );
}

/** The result of the last step: how many worked, the refused tasks by reason, Undo. */
export function BulkOutcome({ outcome, busy, onUndo }: { outcome: Outcome; busy: boolean; onUndo: () => void }) {
  const { undo, refused } = outcome;
  return (
    <div className="flex min-w-0 flex-col gap-1 text-[12px]" data-testid="task-bulk-outcome">
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
        <span
          role="status"
          className="font-semibold [overflow-wrap:anywhere]"
          style={{ color: toneVar(refused.length ? 'red' : 'green') }}
        >
          {outcomeText(outcome)}
        </span>
        {undo ? (
          <Button disabled={busy} onClick={onUndo}>
            {undo.left ? `Undo ${undo.units.length} of ${outcome.changed.length}` : 'Undo'}
          </Button>
        ) : null}
        {undo?.left ? (
          <span className="text-tx3">The status of the others came from a run and cannot be set back.</span>
        ) : null}
      </div>
      {refused.length ? (
        <ul className="flex max-h-28 flex-col gap-1 overflow-y-auto" aria-label="Refused tasks">
          {refusalGroups(refused).map((g) => (
            <li key={g.reason} className="[overflow-wrap:anywhere]">
              <span className="font-mono">{g.keys.join(', ')}</span>
              <span className="text-tx2">{` ${g.reason}`}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

export function TaskBulkBar({
  selected,
  shown,
  hidden,
  outcome,
  busy,
  refusal,
  milestones,
  labels,
  lanes,
  onStep,
  onUndo,
  onAll,
  onClose,
}: {
  selected: BoardTask[];
  /** How many tasks the list shows (Select all N shown). */
  shown: number;
  /** Tasks a changed filter took out of the selection. */
  hidden: number;
  outcome: Outcome | null;
  busy: boolean;
  /** Why the caller may not change tasks: the actions are off and say so. */
  refusal: string | null;
  milestones: MilestoneView[];
  labels: string[];
  lanes: LaneView[];
  onStep: (step: BulkStep) => void;
  onUndo: () => void;
  onAll: () => void;
  onClose: () => void;
}) {
  const simple = useSimple();
  const [dialog, setDialog] = useState<'cancel' | 'delete' | 'labels' | null>(null);
  if (!selected.length && !hidden && !outcome) return null;
  const off = busy || refusal !== null;
  const menu = (label: string, choices: Choice[], empty = 'Nothing to choose.'): ReactNode => (
    <ChoiceMenu label={label} choices={choices} empty={empty} disabled={off} title={refusal ?? undefined} />
  );
  return (
    <div
      role="region"
      aria-label="Selected tasks"
      data-testid="task-bulk-bar"
      className="sticky bottom-0 z-30 flex min-w-0 flex-col gap-2 rounded-lg border border-ac bg-s1 px-3 py-2 shadow-lg max-md:fixed max-md:inset-x-0 max-md:bottom-[calc(53px+env(safe-area-inset-bottom))] max-md:rounded-none max-md:border-x-0 max-md:border-b-0"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
        <span className="text-[13px] font-semibold" aria-live="polite" data-testid="task-bulk-count">
          {`${selected.length} selected`}
        </span>
        {selected.length < shown ? (
          <button
            type="button"
            onClick={onAll}
            className="text-[12px] text-blue hover:underline max-md:min-h-11"
          >{`Select all ${shown} shown`}</button>
        ) : null}
        {busy ? <span className="text-[12px] text-tx3">Working…</span> : null}
        <span className="flex-1" />
        <Button square label="Clear the selection" title="Clear the selection" onClick={onClose}>
          <X size={14} aria-hidden="true" />
        </Button>
      </div>
      {hidden ? (
        <p role="status" className="text-[12px] text-tx2" data-testid="task-bulk-hidden">
          {hiddenText(hidden)}
        </p>
      ) : null}
      {selected.length ? (
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          {menu(
            'Status',
            statusChoices(selected).map((c) => ({
              key: c.status,
              label: STATUS_LABEL[c.status],
              dot: toneVar(statusTone(c.status)),
              ...(c.count < selected.length ? { count: c.count } : {}),
              onPick: () => onStep({ kind: 'status', to: c.status }),
            })),
            'These tasks have no status to move to.',
          )}
          {menu(
            'Priority',
            [0, 1, 2, 3].map((p) => ({
              key: String(p),
              label: priorityOption(p, simple ? 'simple' : 'expert'),
              onPick: () => onStep({ kind: 'priority', priority: p }),
            })),
          )}
          {milestones.length
            ? menu('Milestone', [
                ...milestones.map((m) => ({
                  key: m.id,
                  label: `${m.key} ${m.title}`,
                  onPick: () => onStep({ kind: 'milestone', id: m.id, name: m.key }),
                })),
                {
                  key: '',
                  label: 'No milestone',
                  onPick: () => onStep({ kind: 'milestone', id: null, name: '' }),
                },
              ])
            : null}
          {!simple && lanes.length
            ? menu('Lane', [
                ...lanes.map((l) => ({
                  key: l.id,
                  label: `Lane ${l.key}: ${l.name}`,
                  onPick: () => onStep({ kind: 'lane', lane: l }),
                })),
                { key: '', label: 'No lane', onPick: () => onStep({ kind: 'lane', lane: null }) },
              ])
            : null}
          {simple ? null : (
            <Button
              className="max-md:grow"
              disabled={off}
              {...(refusal ? { title: refusal } : {})}
              onClick={() => setDialog('labels')}
            >
              Labels…
            </Button>
          )}
          <span className="flex-1 max-md:hidden" />
          <Button
            kind="danger"
            className="max-md:grow"
            disabled={off}
            {...(refusal ? { title: refusal } : {})}
            onClick={() => setDialog('cancel')}
          >
            Cancel tasks…
          </Button>
          {simple ? null : (
            <Button
              kind="danger"
              className="max-md:grow"
              disabled={off}
              {...(refusal ? { title: refusal } : {})}
              onClick={() => setDialog('delete')}
            >
              Delete…
            </Button>
          )}
        </div>
      ) : null}
      {refusal && selected.length ? <p className="text-[12px] text-tx3">{refusal}</p> : null}
      {outcome ? <BulkOutcome outcome={outcome} busy={off} onUndo={onUndo} /> : null}
      {dialog === 'labels' ? (
        <LabelDialog
          tasks={selected}
          labels={labels}
          onClose={() => setDialog(null)}
          onPick={(label, add) => {
            setDialog(null);
            onStep({ kind: 'label', add, label });
          }}
        />
      ) : dialog ? (
        <BulkConfirm
          kind={dialog}
          tasks={selected}
          onClose={() => setDialog(null)}
          onConfirm={() => {
            setDialog(null);
            onStep({ kind: dialog });
          }}
        />
      ) : null}
    </div>
  );
}
