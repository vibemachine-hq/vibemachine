/**
 * The questions of the task's status actions (VM-2826), shared by the drawer, the phone bar and the task page: Cancel
 * (which task it duplicates), Verify (no browser check, with the reason) and Undo my last change (what it puts back,
 * or who wrote since).
 */
import { useQuery, useQueryClient, useMutation } from '@tanstack/react-query';
import type { MilestoneView, Task, TaskRevertPreview } from '@vibem/shared';
import { useId, useState } from 'react';
import { Link } from 'react-router';
import { api, ApiError, errorMessage } from '../../lib/api.js';
import { ago } from '../../ui/format.js';
import { ErrorLine, StatusPill } from '../../ui/kit.js';
import { Button, Dialog } from '../controls.js';
import { milestonesKey } from '../ProjectsPage.js';
import { boardKey, loadBoard, STATUS_LABEL } from './model.js';

const field =
  'w-full min-w-0 rounded-md border border-bd bg-bg px-2.5 text-[13px] text-tx placeholder:text-tx3 max-md:min-h-11';

/** How many matches the task search lists. */
const MATCHES = 6;

/** The tasks a cancelled one may double, by key or title: never itself nor a cancelled one; open ones first. */
export function duplicateChoices(all: readonly Task[], task: Pick<Task, 'id'>, query: string): Task[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const text = (t: Task) => `${t.key} ${t.title}`.toLowerCase();
  const rank = (t: Task) =>
    (t.key.toLowerCase() === query.trim().toLowerCase() ? -2 : 0) +
    (t.status === 'done' || t.status === 'verified' ? 1 : 0);
  return all
    .filter((t) => t.id !== task.id && t.status !== 'cancelled' && words.every((w) => text(t).includes(w)))
    .sort((a, b) => rank(a) - rank(b) || b.created_at.localeCompare(a.created_at));
}

/** Cancel: optionally the task it duplicates and a note. */
export function CancelTaskDialog({
  task,
  busy = false,
  error = null,
  initialQuery = '',
  initialPick = null,
  onClose,
  onConfirm,
}: {
  task: Task;
  busy?: boolean;
  error?: string | null;
  initialQuery?: string;
  initialPick?: Task | null;
  onClose: () => void;
  onConfirm: (note: string, duplicateOf: Task | null) => void;
}) {
  const id = useId();
  const [note, setNote] = useState('');
  const [query, setQuery] = useState(initialQuery);
  const [pick, setPick] = useState<Task | null>(initialPick);
  const board = useQuery({
    queryKey: boardKey(task.project_id),
    queryFn: ({ signal }) => loadBoard(task.project_id, undefined, signal),
  });
  const found = duplicateChoices(board.data ?? [], task, query);
  return (
    <Dialog
      title={`Cancel ${task.key}?`}
      anchor="top"
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Back</Button>
          <Button kind="danger" disabled={busy} onClick={() => onConfirm(note, pick)}>
            {pick ? 'Cancel as duplicate' : 'Cancel task'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3 text-tx">
        <div className="flex min-w-0 flex-col gap-1">
          <label htmlFor={`${id}-dup`} className="text-[12px] text-tx2">
            Duplicate of (optional)
          </label>
          {pick ? (
            <div
              className="flex min-w-0 items-center gap-2 rounded-md border border-bd bg-bg px-2.5 py-1.5 text-[13px]"
              data-testid="duplicate-pick"
            >
              <span className="shrink-0 font-mono text-[12px] text-tx3">{pick.key}</span>
              <span className="min-w-0 flex-1 truncate" title={pick.title}>
                {pick.title}
              </span>
              <button
                type="button"
                id={`${id}-dup`}
                aria-label={`Not a duplicate of ${pick.key}`}
                className="shrink-0 text-blue hover:underline max-md:min-h-11 max-md:px-2"
                onClick={() => setPick(null)}
              >
                Change
              </button>
            </div>
          ) : (
            <>
              <input
                id={`${id}-dup`}
                type="search"
                autoComplete="off"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Task key or words of its title"
                className={`${field} h-9`}
              />
              {board.error && !board.data ? (
                <ErrorLine className="text-[12px]">{`Could not load the tasks: ${errorMessage(board.error)}`}</ErrorLine>
              ) : !query.trim() ? null : !board.data ? (
                <p className="text-[12px] text-tx3">Loading the tasks…</p>
              ) : found.length ? (
                <ul aria-label="Matching tasks" className="flex flex-col">
                  {found.slice(0, MATCHES).map((t) => (
                    <li key={t.id}>
                      <button
                        type="button"
                        onClick={() => setPick(t)}
                        className="flex min-h-8 w-full min-w-0 items-center gap-2 rounded px-1.5 text-start text-[13px] hover:bg-s2 max-md:min-h-11"
                      >
                        <span className="shrink-0 font-mono text-[12px] text-tx3">{t.key}</span>
                        <span className="min-w-0 flex-1 truncate" title={t.title}>
                          {t.title}
                        </span>
                        <StatusPill status={t.status} />
                      </button>
                    </li>
                  ))}
                  {found.length > MATCHES ? (
                    <li className="px-1.5 text-[12px] text-tx3">{`${found.length - MATCHES} more: type more of the title`}</li>
                  ) : null}
                </ul>
              ) : (
                <p className="text-[12px] text-tx3">No open or done task matches.</p>
              )}
            </>
          )}
        </div>
        <div className="flex flex-col gap-1">
          <label htmlFor={`${id}-note`} className="text-[12px] text-tx2">
            Note (optional)
          </label>
          <textarea
            id={`${id}-note`}
            value={note}
            rows={2}
            onChange={(e) => setNote(e.target.value)}
            className={`${field} py-1.5`}
          />
        </div>
        {error ? <ErrorLine className="text-[13px]">{error}</ErrorLine> : null}
      </div>
    </Dialog>
  );
}

/** Verify: "No browser check needed" asks for the reason, which the task history keeps. */
export function VerifyTaskDialog({
  task,
  busy = false,
  error = null,
  initialNoBrowser = false,
  onClose,
  onConfirm,
}: {
  task: Task;
  busy?: boolean;
  error?: string | null;
  initialNoBrowser?: boolean;
  onClose: () => void;
  onConfirm: (note: string, noBrowser: boolean) => void;
}) {
  const id = useId();
  const [note, setNote] = useState('');
  const [noBrowser, setNoBrowser] = useState(initialNoBrowser);
  return (
    <Dialog
      title={`Verify ${task.key}?`}
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Back</Button>
          <Button
            kind="primary"
            disabled={busy || (noBrowser && !note.trim())}
            onClick={() => onConfirm(note, noBrowser)}
          >
            Verify
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-2 text-tx">
        <label className="flex min-h-9 items-center gap-2 text-[13px] max-md:min-h-11">
          <input
            type="checkbox"
            checked={noBrowser}
            onChange={(e) => setNoBrowser(e.target.checked)}
            className="size-4 accent-[var(--ac)]"
          />
          No browser check needed
        </label>
        <div className="flex flex-col gap-1">
          <label htmlFor={`${id}-note`} className="text-[12px] text-tx2">
            {noBrowser ? 'Reason' : 'Note (optional)'}
          </label>
          <textarea
            id={`${id}-note`}
            value={note}
            rows={3}
            required={noBrowser}
            aria-describedby={noBrowser ? `${id}-hint` : undefined}
            onChange={(e) => setNote(e.target.value)}
            className={`${field} py-1.5`}
          />
          {noBrowser ? (
            <p id={`${id}-hint`} className="text-[12px] text-tx3">
              The task history shows the reason.
            </p>
          ) : null}
        </div>
        {error ? <ErrorLine className="text-[13px]">{error}</ErrorLine> : null}
      </div>
    </Dialog>
  );
}

const FIELD_LABEL: Record<string, string> = {
  milestone_id: 'Milestone',
  parent_id: 'Parent',
  for_task_id: 'Filed for',
  duplicate_of: 'Duplicate of',
  depends_on: 'Depends on',
  allow_tasks: 'May file ready tasks',
  owner_review: 'Owner review',
  test_verification: 'Test run',
  run_profile: 'Run profile',
  model_override: 'Model override',
  max_attempts: 'Max attempts',
};
const fieldLabel = (f: string) => FIELD_LABEL[f] ?? `${f.charAt(0).toUpperCase()}${f.slice(1)}`.replaceAll('_', ' ');

/** A value of a task field in words: ids as task and milestone keys, lists by comma. */
function valueText(name: string, v: unknown, keyOf: (id: string) => string): string {
  if (v === null || v === undefined || v === '' || (Array.isArray(v) && !v.length)) return 'none';
  if (name === 'status' && typeof v === 'string') return STATUS_LABEL[v as Task['status']] ?? v;
  if (typeof v === 'boolean') return v ? 'yes' : 'no';
  if (name === 'priority') return `P${String(v)}`;
  if (Array.isArray(v)) return v.map((x) => (typeof x === 'string' ? keyOf(x) : JSON.stringify(x))).join(', ');
  if (typeof v === 'object') return Object.keys(v).length ? JSON.stringify(v) : 'none';
  return typeof v === 'string' ? keyOf(v) : String(v);
}

/** Fields read line by line: only the lines that differ show. */
const LINE_FIELDS = new Set(['description', 'handoff', 'acceptance', 'assumptions', 'verification']);
const LINES_SHOWN = 8;

function linesOf(v: unknown): string[] {
  return (Array.isArray(v) ? v.map(String) : typeof v === 'string' ? v.split('\n') : []).filter((l) => l.trim());
}

/** What an undo takes out and puts back in one field. */
export function changeLines(
  c: TaskRevertPreview['changes'][number],
  keyOf: (id: string) => string,
): { out: string[]; back: string[] } {
  if (!LINE_FIELDS.has(c.field))
    return { out: [valueText(c.field, c.from, keyOf)], back: [valueText(c.field, c.to, keyOf)] };
  const now = linesOf(c.from);
  const then = linesOf(c.to);
  return { out: now.filter((l) => !then.includes(l)), back: then.filter((l) => !now.includes(l)) };
}

/** Why there is nothing to undo, in the owner's words; null for any other error. */
export function undoRefusal(error: unknown, key: string): { reason: string; text: string } | null {
  const d =
    error instanceof ApiError ? (error.details as { reason?: string; actor?: string } | null | undefined) : null;
  if (d?.reason === 'changed_since')
    return {
      reason: d.reason,
      text: `${d.actor ?? 'Somebody else'} changed ${key} after your last change, so it cannot be undone here.`,
    };
  if (d?.reason === 'created')
    return { reason: d.reason, text: `Your last change created ${key}. Cancel or delete it instead.` };
  if (d?.reason === 'none') return { reason: d.reason, text: `You have not changed ${key} yet.` };
  if (error instanceof ApiError && error.code === 'version_conflict')
    return { reason: 'version_conflict', text: `${key} was changed while this was open. Nothing was undone.` };
  return null;
}

/** What "Undo my last change" shows: the changes, or why it cannot be undone. */
export function UndoPreview({
  task,
  preview,
  error,
  historyHref,
  keyOf = (id) => id,
}: {
  task: Pick<Task, 'key'>;
  preview: TaskRevertPreview | undefined;
  error: unknown;
  /** Null on the history page itself. */
  historyHref: string | null;
  keyOf?: (id: string) => string;
}) {
  if (error) {
    const refusal = undoRefusal(error, task.key);
    return (
      <div className="flex flex-col gap-1.5">
        {refusal ? (
          <p role="alert" className="text-tx">
            {refusal.text}
          </p>
        ) : (
          <ErrorLine>{errorMessage(error)}</ErrorLine>
        )}
        {historyHref && refusal ? (
          <Link to={historyHref} className="self-start text-blue hover:underline max-md:py-3">
            Open the task history
          </Link>
        ) : null}
      </div>
    );
  }
  if (!preview) return <p>Reading your last change…</p>;
  return (
    <div className="flex min-w-0 flex-col gap-2" data-testid="undo-preview">
      <p>
        {preview.changes.length
          ? `Your change from ${ago(preview.at)} is taken back:`
          : `Nothing of your change from ${ago(preview.at)} can be taken back.`}
      </p>
      <dl className="flex min-w-0 flex-col gap-2 text-tx">
        {preview.changes.map((c) => {
          const { out, back } = changeLines(c, keyOf);
          const part = (lines: string[], back: boolean) => (
            <>
              {lines.slice(0, LINES_SHOWN).map((l, i) => (
                <span key={i} className={`block break-words ${back ? 'text-green' : 'text-red'}`}>
                  {`${back ? '+' : '−'} ${l}`}
                </span>
              ))}
              {lines.length > LINES_SHOWN ? (
                <span className="block text-tx3">{`and ${lines.length - LINES_SHOWN} more lines`}</span>
              ) : null}
            </>
          );
          return (
            <div key={c.field} className="min-w-0">
              <dt className="text-[12px] text-tx2">{fieldLabel(c.field)}</dt>
              <dd className="min-w-0 text-[13px]">
                {part(out, false)}
                {part(back, true)}
                {!out.length && !back.length ? <span className="text-tx3">Order or spacing only</span> : null}
              </dd>
            </div>
          );
        })}
      </dl>
      {preview.kept.length ? (
        <p className="text-[12px] text-yellow">{`Stays as it is: ${preview.kept.map(fieldLabel).join(', ').toLowerCase()}.`}</p>
      ) : null}
    </div>
  );
}

/** "Undo my last change" (`vibem task revert`): the preview first, then only that change (If-Match). */
export function UndoTaskDialog({
  task,
  historyHref,
  onClose,
}: {
  task: Pick<Task, 'id' | 'key' | 'project_id'>;
  historyHref: string | null;
  onClose: () => void;
}) {
  const client = useQueryClient();
  const preview = useQuery({
    queryKey: ['tasks', 'undo', task.id],
    queryFn: () => api.ops.previewTaskRevert({ params: { id: task.id } }),
    retry: false,
    staleTime: 0,
    gcTime: 0,
    // What the dialog shows is what Undo does; it changes only by opening it again.
    refetchOnWindowFocus: false,
  });
  const undo = useMutation({
    mutationFn: (version: number) => api.ops.revertTask({ params: { id: task.id } }, { ifVersion: version }),
    onSuccess: () => {
      onClose();
      void client.invalidateQueries({ queryKey: ['tasks'] });
      void client.invalidateQueries({ queryKey: ['history'] });
      void client.invalidateQueries({ queryKey: ['inbox'] });
      void client.invalidateQueries({ queryKey: ['milestones'] });
    },
  });
  const keys = new Map<string, string>([
    ...(client.getQueryData<Task[]>(boardKey(task.project_id)) ?? []).map((t) => [t.id, t.key] as const),
    ...(client.getQueryData<MilestoneView[]>(milestonesKey(task.project_id)) ?? []).map(
      (m) => [m.id, `${m.key} ${m.title}`] as const,
    ),
  ]);
  const error = undo.error ?? preview.error;
  const ready = !error && !preview.isFetching ? preview.data : undefined;
  return (
    <Dialog
      title={`Undo my last change to ${task.key}`}
      anchor="top"
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>{error ? 'Close' : 'Back'}</Button>
          {error ? null : (
            <Button
              kind="primary"
              disabled={!ready?.changes.length || undo.isPending}
              onClick={() => ready && undo.mutate(ready.version)}
            >
              Undo change
            </Button>
          )}
        </>
      }
    >
      <UndoPreview
        task={task}
        preview={ready}
        error={error}
        historyHref={historyHref}
        keyOf={(id) => keys.get(id) ?? id}
      />
    </Dialog>
  );
}
