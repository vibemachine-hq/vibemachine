/**
 * Bulk actions in the inbox (task VM-933, design VM-928 artboards 09/10): the selection checkboxes, the sticky bar with
 * the Select ▾ menu and the actions with their counts, the confirmation with counts per type before anything is sent,
 * and the per-item result with Retry. Gated approvals and owner checks are never approved in bulk: *Accept
 * recommended* skips them, *Resolve…* takes them only with a reason (the master enforces the same rules).
 */
import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  bulkStep,
  bulkSummary,
  INBOX_BULK_LABELS,
  isProtected,
  REASON_MIN,
  type InboxBulkAction,
  type InboxBulkResult,
  type InboxItem,
  type InboxType,
} from '@vibem/shared';
import { ChevronDown, X } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { isTopModal, useModal } from '../../ui/useModal.js';
import { useDiscardGuard } from '../DiscardGuard.js';
import { errorMessage } from '../../lib/api.js';
import { toneVar } from '../../ui/kit.js';
import { Button } from '../controls.js';
import {
  actionCounts,
  bulkAnswers,
  checkState,
  resultText,
  selectChoices,
  selectionText,
  type SelectItem,
} from './bulk.js';
import { bulkItemLabel, sendInChunks, type BulkItemLabel, type HeldBulkActions } from './bulk-pending.js';
import { useBackCloses } from '../../ui/backClose.js';

/** A selection checkbox (20 px; the label names what it selects). `mixed` for a head with some cards selected. */
export function SelectBox({
  state,
  label,
  onChange,
}: {
  state: 'all' | 'some' | 'none';
  label: string;
  /** `shift`: Shift was held (a range, VM-2825). */
  onChange: (on: boolean, shift: boolean) => void;
}) {
  const ref = useRef<HTMLInputElement>(null);
  const shift = useRef(false);
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = state === 'some';
  }, [state]);
  return (
    <label
      className="grid size-8 shrink-0 cursor-pointer place-items-center max-md:size-11"
      data-testid="bulk-check"
      onMouseDown={(e) => {
        shift.current = e.shiftKey;
        // Shift-click would select the text between the two rows.
        if (e.shiftKey) e.preventDefault();
      }}
      onKeyDown={(e) => (shift.current = e.shiftKey)}
    >
      <input
        ref={ref}
        type="checkbox"
        aria-label={label}
        checked={state === 'all'}
        onChange={() => {
          onChange(state !== 'all', shift.current);
          shift.current = false;
        }}
        className="size-[18px] cursor-pointer accent-[var(--ac)]"
      />
    </label>
  );
}

/** A group head's checkbox: selects or clears its visible open cards. */
export function GroupSelectBox({
  ids,
  selected,
  label,
  onSelect,
}: {
  ids: readonly string[];
  selected: ReadonlySet<string>;
  label: string;
  onSelect: (ids: readonly string[], on: boolean) => void;
}) {
  if (!ids.length) return null;
  return <SelectBox state={checkState(ids, selected)} label={label} onChange={(on) => onSelect(ids, on)} />;
}

export interface Selection {
  selecting: boolean;
  selected: ReadonlySet<string>;
  start: () => void;
  stop: () => void;
  toggle: (id: string) => void;
  set: (ids: readonly string[], on: boolean) => void;
  only: (ids: readonly string[]) => void;
}

/** Selection mode and the selected ids; ids that leave the list (answered, filtered out) drop out of the selection. */
export function useSelection(visible: readonly string[]): Selection {
  const [selecting, setSelecting] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const key = visible.join(',');
  useEffect(() => {
    setSelected((prev) => {
      const keep = new Set(visible);
      const next = new Set([...prev].filter((id) => keep.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [key]);
  return {
    selecting,
    selected,
    start: () => setSelecting(true),
    stop: () => {
      setSelecting(false);
      setSelected(new Set());
    },
    toggle: (id) => {
      setSelecting(true);
      setSelected((prev) => {
        const next = new Set(prev);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return next;
      });
    },
    set: (ids, on) =>
      setSelected((prev) => {
        const next = new Set(prev);
        for (const id of ids) {
          if (on) next.add(id);
          else next.delete(id);
        }
        return next;
      }),
    only: (ids) => setSelected(new Set(ids)),
  };
}

/** `POST /inbox/bulk`; every outcome refreshes the list. */
export function useBulkApply() {
  const qc = useQueryClient();
  return useMutation({
    // In pieces of at most INBOX_BULK_MAX ids (VM-2068).
    mutationFn: (v: { action: InboxBulkAction; ids: string[]; reason?: string }) => sendInChunks(v),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ['inbox'] });
      void qc.invalidateQueries({ queryKey: ['tasks'] });
    },
  });
}

const ACTIONS: { action: InboxBulkAction; label: string; kind: 'primary' | 'secondary' }[] = [
  { action: 'accept_recommended', label: 'Accept recommended', kind: 'primary' },
  { action: 'acknowledge', label: 'Acknowledge', kind: 'secondary' },
  { action: 'resolve', label: 'Resolve…', kind: 'secondary' },
  { action: 'discuss', label: 'Discuss together', kind: 'secondary' },
];

/**
 * The sticky bar of selection mode: how many are selected (per type), the Select ▾ menu, the actions with the number
 * of selected items each applies to, the result of the last action and Done.
 */
export function BulkBar({
  visible,
  selection,
  typeLabel,
  onClose,
  bulk,
  result,
  setResult,
}: {
  /** The open cards on screen, in order. */
  visible: readonly InboxItem[];
  selection: Selection;
  typeLabel: (t: InboxType) => string;
  onClose: () => void;
  /** The held batch (VM-1055): a confirmed action waits the bulk undo window before it is sent. */
  bulk: Pick<HeldBulkActions, 'hold' | 'held'>;
  /** The last sent batch's per-item result (kept by the inbox: it arrives after the undo window). */
  result: InboxBulkResult | null;
  setResult: (r: InboxBulkResult | null) => void;
}) {
  const [menu, setMenu] = useState(false);
  const [confirm, setConfirm] = useState<InboxBulkAction | null>(null);
  // Retry of failed items goes out at once (they were already confirmed and held once).
  const apply = useBulkApply();
  const items = visible.filter((i) => selection.selected.has(i.id));
  const counts = actionCounts(items);
  const choices = selectChoices(visible, typeLabel).filter((c) => c.ids.length > 0);
  const menuRef = useRef<HTMLDivElement>(null);
  useBackCloses(menu, () => setMenu(false));
  useEffect(() => {
    if (!menu) return;
    const close = (e: MouseEvent) => {
      if (!menuRef.current?.contains(e.target as Node)) setMenu(false);
    };
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && setMenu(false);
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', esc);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', esc);
    };
  }, [menu]);

  /** Confirmed: the cards show as answered with Undo; the call goes out after the bulk undo window (VM-1055). */
  const holdBulk = (action: InboxBulkAction, picked: readonly InboxItem[], reason?: string) => {
    const labels: Record<string, BulkItemLabel> = {};
    for (const i of picked)
      if (bulkStep(i, action, reason).outcome === 'apply') labels[i.id] = bulkItemLabel(i, action, reason);
    bulk.hold({ action, ids: picked.map((i) => i.id), ...(reason ? { reason } : {}), labels });
    setConfirm(null);
    setResult(null);
    selection.only([]);
  };

  const run = (action: InboxBulkAction, ids: string[], reason?: string) =>
    apply.mutate(
      { action, ids, ...(reason ? { reason } : {}) },
      {
        onSuccess: (r) => {
          setResult(r);
          setConfirm(null);
          // What failed stays selected for Retry; the rest leaves the selection.
          selection.only(r.results.filter((x) => x.outcome === 'failed').map((x) => x.id));
        },
      },
    );

  return (
    <div
      role="region"
      aria-label="Bulk actions"
      data-testid="bulk-bar"
      // Phones (VM-935): the action bar sits in place of the bottom tab bar.
      className="sticky top-0 z-30 flex min-w-0 flex-col gap-2 rounded-lg border bg-s1 px-3 py-2 shadow-md max-md:fixed max-md:inset-x-0 max-md:top-auto max-md:bottom-0 max-md:rounded-none max-md:border-x-0 max-md:border-b-0 max-md:pb-[calc(0.5rem+env(safe-area-inset-bottom))]"
      style={{ borderColor: toneVar('ac') }}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
        <span className="text-[13px] font-semibold" data-testid="bulk-count" aria-live="polite">
          {`${items.length} selected`}
        </span>
        {items.length ? (
          <span className="min-w-0 text-[12px] break-words text-tx3">{selectionText(items, typeLabel)}</span>
        ) : (
          <span className="text-[12px] text-tx3">Tick cards or group heads, or use Select.</span>
        )}
        <div className="relative ml-auto flex items-center gap-2" ref={menuRef}>
          <Button onClick={() => setMenu((m) => !m)}>
            Select <ChevronDown size={13} aria-hidden />
          </Button>
          {menu ? (
            <div
              role="menu"
              aria-label="Select"
              className="absolute top-full right-0 z-40 mt-1 flex w-64 max-md:top-auto max-md:bottom-full max-md:mt-0 max-md:mb-1 max-w-[calc(100vw-2rem)] flex-col rounded-md border border-bd bg-s1 py-1 shadow-lg"
            >
              {choices.map((c) => (
                <button
                  key={c.key}
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    selection.only(c.ids);
                    setMenu(false);
                    setResult(null);
                  }}
                  className="flex min-h-9 items-center justify-between gap-2 px-3 text-start text-[13px] hover:bg-s2 max-md:min-h-11"
                >
                  <span className="min-w-0 truncate">{c.label}</span>
                  <span className="shrink-0 font-mono text-[12px] text-tx3">{c.ids.length}</span>
                </button>
              ))}
              {items.length ? (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    selection.only([]);
                    setMenu(false);
                  }}
                  className="flex min-h-9 items-center border-t border-bd px-3 text-start text-[13px] text-tx2 hover:bg-s2 max-md:min-h-11"
                >
                  Clear selection
                </button>
              ) : null}
            </div>
          ) : null}
          <Button label="Leave selection" onClick={onClose}>
            <X size={14} aria-hidden /> Done
          </Button>
        </div>
      </div>
      {items.length ? (
        <div className="flex min-w-0 flex-wrap items-center gap-2 max-md:grid max-md:grid-cols-2">
          {ACTIONS.map((a) => (
            <Button
              key={a.action}
              kind={a.kind}
              disabled={counts[a.action] === 0 || apply.isPending || bulk.held?.state === 'sending'}
              onClick={() => {
                setResult(null);
                apply.reset();
                setConfirm(a.action);
              }}
            >
              {`${a.label} · ${counts[a.action]}`}
            </Button>
          ))}
        </div>
      ) : null}
      {result ? (
        <p
          role="status"
          data-testid="bulk-result"
          className="flex min-w-0 flex-wrap items-center gap-x-2 text-[12px] break-words"
          style={{ color: result.failed ? toneVar('red') : toneVar('green') }}
        >
          <span>{`${INBOX_BULK_LABELS[result.action]}: ${resultText(result)}`}</span>
          {result.failed ? (
            <>
              <span className="text-tx3">{result.results.find((r) => r.outcome === 'failed')?.message ?? ''}</span>
              <button
                type="button"
                className="font-semibold text-ac hover:underline max-md:min-h-11"
                onClick={() =>
                  run(
                    result.action,
                    result.results.filter((r) => r.outcome === 'failed').map((r) => r.id),
                  )
                }
              >
                Retry
              </button>
            </>
          ) : null}
        </p>
      ) : null}
      {confirm ? (
        <BulkConfirmDialog
          action={confirm}
          items={items}
          typeLabel={typeLabel}
          busy={apply.isPending}
          error={apply.isError ? errorMessage(apply.error) : null}
          onCancel={() => setConfirm(null)}
          onApply={(reason) => holdBulk(confirm, items, reason)}
        />
      ) : null}
    </div>
  );
}

/** What each action does to an item, for the confirmation. */
const DOES: Record<InboxBulkAction, string> = {
  acknowledge: 'acknowledged',
  accept_recommended: 'answered with',
  resolve: 'resolved without an answer',
  discuss: 'sent to their controller in one message',
};

/**
 * The confirmation (design VM-928 artboard 10): "Apply 'Accept recommended' to 11 of 12 items?", one row per type
 * with what happens (the answer, or each item's own when they differ) and the skipped rows with why. *Resolve…* asks for one reason here.
 */
export function BulkConfirmDialog({
  action,
  items,
  typeLabel,
  busy,
  error,
  onCancel,
  onApply,
}: {
  action: InboxBulkAction;
  items: readonly SelectItem[];
  typeLabel: (t: InboxType) => string;
  busy: boolean;
  error: string | null;
  onCancel: () => void;
  onApply: (reason: string | undefined) => void;
}) {
  const id = useId();
  const [reason, setReason] = useState('');
  const modalRoot = useRef<HTMLDivElement>(null);
  // Focus in, Tab kept inside, the page behind inert, focus back on close (VM-2052).
  useModal(modalRoot, { onBack: () => requestClose() });
  const { requestClose, question } = useDiscardGuard({ dirty: !!reason.trim(), what: 'the reason', onClose: onCancel });
  const summary = bulkSummary(items, action, action === 'resolve' ? reason : null);
  const protectedCount = action === 'resolve' ? items.filter((i) => isProtected(i)).length : 0;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && isTopModal(modalRoot.current)) {
        e.preventDefault();
        requestClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [requestClose]);
  const short = protectedCount > 0 && reason.trim().length > 0 && reason.trim().length < REASON_MIN;

  return (
    <div
      ref={modalRoot}
      className="fixed inset-0 z-50 flex items-center justify-center p-4 max-md:items-end max-md:p-0"
      style={{ background: 'var(--scrim)' }}
    >
      <button
        type="button"
        aria-label="Close"
        tabIndex={-1}
        className="absolute inset-0 cursor-default"
        onClick={requestClose}
      />
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={id}
        data-testid="bulk-confirm"
        className="relative flex max-h-full w-full max-w-[560px] flex-col rounded-lg border border-bd bg-s1 text-tx shadow-lg max-md:max-h-[92dvh] max-md:max-w-none max-md:rounded-t-[14px] max-md:rounded-b-none max-md:border-x-0 max-md:border-b-0"
      >
        <div className="mx-auto mt-2 hidden h-1 w-10 shrink-0 rounded-full bg-s3 max-md:block" aria-hidden />
        <header className="flex shrink-0 items-start gap-3 border-b border-bd px-4 py-3">
          <h2 id={id} className="min-w-0 flex-1 text-[15px] leading-snug font-[650] break-words">
            {`Apply “${INBOX_BULK_LABELS[action]}” to ${summary.apply} of ${items.length} ${items.length === 1 ? 'item' : 'items'}?`}
          </h2>
          <button
            type="button"
            aria-label="Cancel"
            onClick={requestClose}
            className="grid size-8 shrink-0 place-items-center rounded-md text-tx3 hover:bg-s2 hover:text-tx max-md:size-11"
          >
            <X size={16} aria-hidden />
          </button>
        </header>
        <div className="flex min-h-0 flex-col gap-3 overflow-y-auto px-4 py-3 text-[13px]">
          <table className="w-full table-fixed border-collapse text-[13px]" data-testid="bulk-summary">
            <thead className="sr-only">
              <tr>
                <th>Type</th>
                <th>Count</th>
                <th>What happens</th>
              </tr>
            </thead>
            <tbody>
              {summary.rows.flatMap((r) => {
                const rows = [];
                if (r.apply) {
                  const answers = bulkAnswers(items, action, r.type);
                  // One answer for all is said once; different ones are listed with their item (VM-2656).
                  const differ = new Set(answers.map((a) => a.answer)).size > 1;
                  rows.push(
                    <tr key={`${r.type}-apply`} className={`align-top ${differ ? '' : 'border-b border-bd'}`}>
                      <td className="w-[38%] py-1.5 pr-2 break-words">{typeLabel(r.type)}</td>
                      <td className="w-10 py-1.5 pr-2 font-mono font-semibold">{r.apply}</td>
                      <td className="py-1.5 break-words text-tx2">
                        {differ
                          ? 'each answered with:'
                          : answers.length
                            ? `${DOES.accept_recommended} ${answers[0]!.answer}`
                            : DOES[action]}
                      </td>
                    </tr>,
                  );
                  if (differ) {
                    rows.push(
                      <tr key={`${r.type}-answers`} className="border-b border-bd">
                        <td colSpan={3} className="pb-2">
                          <ul data-testid="bulk-answers" className="flex flex-col gap-1.5 border-l-2 border-bd pl-2.5">
                            {answers.map((a) => (
                              <li key={a.id} className="min-w-0 [overflow-wrap:anywhere]">
                                <span className="text-tx3">{`${a.title} → `}</span>
                                <span className="font-semibold">{a.answer}</span>
                              </li>
                            ))}
                          </ul>
                        </td>
                      </tr>,
                    );
                  }
                }
                if (r.skip) {
                  rows.push(
                    <tr key={`${r.type}-skip`} className="border-b border-bd bg-s2 align-top text-tx3">
                      <td className="py-1.5 pr-2 pl-1 break-words">{typeLabel(r.type)}</td>
                      <td className="py-1.5 pr-2 font-mono">{r.skip}</td>
                      <td className="py-1.5 break-words">{`skipped: ${r.why.join('; ')}`}</td>
                    </tr>,
                  );
                }
                return rows;
              })}
            </tbody>
          </table>
          {action === 'resolve' ? (
            <label className="flex flex-col gap-1">
              <span className="text-[12px] text-tx2">
                {protectedCount
                  ? `Reason (needed for ${protectedCount} gated ${protectedCount === 1 ? 'approval or owner check' : 'approvals and owner checks'}, at least ${REASON_MIN} characters)`
                  : 'Reason (optional, noted on each item)'}
              </span>
              <textarea
                value={reason}
                rows={3}
                aria-invalid={short || undefined}
                onChange={(e) => setReason(e.target.value)}
                placeholder="Why these items are not needed any more"
                className={`w-full min-w-0 resize-y rounded-md border bg-s1 px-3 py-2 text-[13px] text-tx max-md:text-[16px] ${
                  short ? 'border-red' : 'border-bd focus:border-ac'
                }`}
              />
            </label>
          ) : null}
          {action === 'accept_recommended' || action === 'resolve' ? (
            <p className="text-[12px] text-tx3">Gated approvals and owner checks are never approved in bulk.</p>
          ) : null}
        </div>
        {error ? (
          <p role="alert" className="shrink-0 px-4 pb-2 text-[12px] break-words text-red">
            {error}
          </p>
        ) : null}
        <footer className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-bd px-4 py-3 max-md:pb-[max(12px,env(safe-area-inset-bottom))]">
          <Button onClick={requestClose}>Cancel</Button>
          <Button
            kind="primary"
            disabled={busy || summary.apply === 0}
            onClick={() => onApply(reason.trim() ? reason.trim() : undefined)}
          >
            {busy ? 'Applying…' : `${INBOX_BULK_LABELS[action]} · ${summary.apply}`}
          </Button>
        </footer>
      </div>
      {question}
    </div>
  );
}
