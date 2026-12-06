/**
 * Answer controls on an inbox card (task VM-930, design VM-928 `OptionButton`, `AutoAnswerHint`, `AnsweredRow`,
 * `UndoToast`): one click answers, the answer is held for the undo window, the recommended option is marked and the
 * foot line says what applies on its own and when.
 */
import type { InboxItem } from '@vibem/shared';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Clock,
  Loader2,
  PencilLine,
  RotateCcw,
  Star,
  Undo2,
  X,
} from 'lucide-react';
import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { toneVar } from '../../ui/kit.js';
import {
  answerLabel,
  autoAnswerHint,
  cardControls,
  needsDoubleKey,
  UNDO_MS,
  type AnswerControl,
  type CardControls,
} from './answers.js';
import type { HeldAnswer } from './pending.js';

export function AutoAnswerHint({ item }: { item: InboxItem }) {
  // Re-render each minute so "in 38 min" counts down.
  const [, tick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 60_000);
    return () => clearInterval(t);
  }, []);
  const hint = autoAnswerHint(item);
  if (!hint) return null;
  return (
    <span
      data-testid="auto-answer"
      className={`inline-flex min-w-0 items-center gap-1 ${hint.soon ? 'font-semibold' : ''}`}
      style={hint.soon ? { color: toneVar('yellow') } : undefined}
    >
      <Clock size={12} aria-hidden className="shrink-0" />
      <span className="min-w-0 break-words">{hint.text}</span>
    </span>
  );
}

function KeyBox({ control, focused }: { control: AnswerControl; focused: boolean; index: number }) {
  const base = 'grid size-5 shrink-0 place-items-center rounded font-mono text-[11px] font-semibold';
  if (control.tone === 'positive') {
    return (
      <span
        className={base}
        style={{ color: toneVar('green'), background: 'color-mix(in srgb, var(--green) 16%, transparent)' }}
      >
        <Check size={12} aria-hidden />
      </span>
    );
  }
  if (control.tone === 'negative') {
    return (
      <span className={`${base} bg-s3 text-tx2`}>
        <X size={12} aria-hidden />
      </span>
    );
  }
  return (
    <span className={`${base} ${control.recommended ? 'bg-ac text-ac-tx' : 'bg-s3 text-tx2'}`} data-testid="option-key">
      <span className={focused ? 'max-md:inline md:hidden' : undefined}>{control.letter}</span>
      {focused ? <span className="max-md:hidden">{control.letter.charCodeAt(0) - 64}</span> : null}
    </span>
  );
}

export function OptionButton({
  control,
  index,
  focused,
  sending,
  disabled,
  onClick,
}: {
  control: AnswerControl;
  index: number;
  focused: boolean;
  sending: boolean;
  disabled: boolean;
  onClick: () => void;
}) {
  const rec = control.recommended;
  return (
    <button
      type="button"
      data-answer-key={control.key}
      data-answer-index={index + 1}
      {...(rec ? { 'data-recommended': '' } : {})}
      {...(control.tone === 'positive' ? { 'data-positive': '' } : {})}
      {...(control.tone === 'negative' ? { 'data-negative': '' } : {})}
      disabled={disabled}
      onClick={onClick}
      title={focused ? `Key ${index + 1}` : undefined}
      className={`inline-flex min-h-8 max-w-full min-w-0 items-center gap-2 rounded-md border px-2 py-1 text-left text-[13px] disabled:opacity-50 max-md:min-h-11 max-md:w-full max-md:text-[14px] ${
        rec ? 'border-ac text-tx hover:bg-s3' : 'border-bd bg-s2 text-tx hover:bg-s3'
      } ${control.tone === 'negative' ? 'text-tx2' : ''}`}
      style={rec ? { background: 'color-mix(in srgb, var(--ac) 10%, var(--s1))' } : undefined}
    >
      {sending ? (
        <Loader2 size={16} aria-hidden className="shrink-0 animate-spin text-ac" />
      ) : (
        <KeyBox control={control} focused={focused} index={index} />
      )}
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="font-medium break-words">{control.label}</span>
        {control.hint && control.tone === 'option' ? (
          <span className="text-[11px] break-words text-tx3">{control.hint}</span>
        ) : null}
      </span>
      {rec ? (
        <span
          className="inline-flex shrink-0 items-center gap-0.5 text-[10px] font-bold tracking-[.04em] whitespace-nowrap text-ac uppercase"
          title="Recommended by the asker (else the default)"
        >
          <Star size={10} aria-hidden fill="currentColor" /> Recommended
        </span>
      ) : null}
      {control.isDefault ? (
        <span className="shrink-0 rounded border border-bd px-1 text-[10px] font-semibold tracking-[.04em] text-tx3 uppercase">
          default
        </span>
      ) : null}
    </button>
  );
}

/** The card after a click: what was answered, by whom, and Undo while the answer is held. */
export function AnsweredRow({ held, onUndo, onRetry }: { held: HeldAnswer; onUndo: () => void; onRetry: () => void }) {
  const failed = held.state === 'failed';
  return (
    <div
      data-testid="answered-row"
      data-row-stop=""
      className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 px-3 py-2.5 text-[13px]"
      role="status"
    >
      {failed ? (
        <AlertTriangle size={16} aria-hidden className="shrink-0" style={{ color: toneVar('red') }} />
      ) : (
        <CheckCircle2 size={16} aria-hidden className="shrink-0" style={{ color: toneVar('green') }} />
      )}
      <span className="min-w-0 flex-1 break-words">
        {failed ? 'Not sent: ' : 'Answered '}
        <span className="font-semibold">{held.label}</span>
        {failed ? (
          <span className="text-red"> · {held.error}</span>
        ) : (
          <span className="text-tx3">
            {' · you · '}
            {held.state === 'waiting' ? 'just now' : 'sending…'}
          </span>
        )}
      </span>
      {held.state === 'waiting' || failed ? (
        <button
          type="button"
          onClick={onUndo}
          className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-bd bg-s1 px-2 text-[12px] hover:bg-s2 max-md:h-11"
        >
          <Undo2 size={13} aria-hidden /> Undo
        </button>
      ) : null}
      {failed ? (
        <button
          type="button"
          onClick={onRetry}
          className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-bd bg-s1 px-2 text-[12px] hover:bg-s2 max-md:h-11"
        >
          <RotateCcw size={13} aria-hidden /> Retry
        </button>
      ) : null}
    </div>
  );
}

/** Bottom-left toast of the newest held answer, with Undo and the window's progress bar (red with Retry on failure). */
export function UndoToast({
  held,
  onUndo,
  onRetry,
  onDismiss,
}: {
  held: HeldAnswer | null;
  onUndo: (id: string) => void;
  onRetry: (id: string) => void;
  onDismiss: (id: string) => void;
}) {
  if (!held) return null;
  const failed = held.state === 'failed';
  const left = Math.max(0, held.until - Date.now());
  return (
    <div
      data-testid="undo-toast"
      role="status"
      aria-live="polite"
      className="sticky bottom-4 z-40 mt-3 w-[min(360px,100%)] overflow-hidden rounded-lg border bg-s1 shadow-lg"
      style={{ borderColor: failed ? 'var(--red)' : 'var(--bd)' }}
    >
      <div className="flex min-w-0 items-center gap-2 px-3 py-2.5">
        {failed ? (
          <AlertTriangle size={16} aria-hidden className="shrink-0" style={{ color: toneVar('red') }} />
        ) : (
          <CheckCircle2 size={16} aria-hidden className="shrink-0" style={{ color: toneVar('green') }} />
        )}
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-[13px] font-semibold" title={held.label}>
            {failed ? `Not sent: ${held.label}` : `Answered ${held.label}`}
          </span>
          <span className="truncate text-[11px] text-tx3">
            {failed ? held.error : `${held.where ? `${held.where} · ` : ''}Undo within ${Math.round(UNDO_MS / 1000)} s`}
          </span>
        </span>
        {failed ? (
          <>
            <button
              type="button"
              onClick={() => onRetry(held.id)}
              className="inline-flex h-8 shrink-0 items-center gap-1 rounded-md px-2 text-[13px] font-semibold text-ac hover:bg-s2 max-md:h-11"
            >
              <RotateCcw size={14} aria-hidden /> Retry
            </button>
            <button
              type="button"
              aria-label="Dismiss"
              onClick={() => onDismiss(held.id)}
              className="grid size-8 shrink-0 place-items-center rounded-md text-tx2 hover:bg-s2 max-md:size-11"
            >
              <X size={14} aria-hidden />
            </button>
          </>
        ) : (
          <button
            type="button"
            onClick={() => onUndo(held.id)}
            className="inline-flex h-8 shrink-0 items-center gap-1 rounded-md px-2 text-[13px] font-semibold text-ac hover:bg-s2 max-md:h-11"
          >
            <Undo2 size={14} aria-hidden /> Undo
          </button>
        )}
      </div>
      {failed ? null : (
        <div className="h-[3px] bg-s3">
          <div key={held.until} className="vm-undo-bar h-full bg-ac" style={{ animationDuration: `${left}ms` }} />
        </div>
      )}
    </div>
  );
}

/**
 * The answer controls of a card in the list: option buttons (lettered; numbered on the focused card on desktop),
 * yes / no buttons for approvals, owner checks, agent decisions and controller requests, "Add note" (sent with the
 * next click), a reason form for the "…" options, and the auto-answer line.
 */
export function CardAnswers({
  item,
  focused,
  armed,
  onAnswer,
  onWords,
  footStart,
}: {
  item: InboxItem;
  focused: boolean;
  /** A key pressed once on a gated item: the hint to press it again. */
  armed: string | null;
  onAnswer: (option: string, text: string | undefined, label: string) => void;
  /** "Answer in words…": the expanded card. */
  onWords: () => void;
  footStart?: React.ReactNode;
}) {
  const controls: CardControls = cardControls(item);
  const [noteOpen, setNoteOpen] = useState(false);
  const [note, setNote] = useState('');
  const [reason, setReason] = useState<AnswerControl | null>(null);
  const [why, setWhy] = useState('');
  const noteRef = useRef<HTMLTextAreaElement>(null);
  const whyRef = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (noteOpen) noteRef.current?.focus();
  }, [noteOpen]);
  useEffect(() => {
    if (reason) whyRef.current?.focus();
  }, [reason]);

  if (controls.layout === 'none') return null;
  const send = (c: AnswerControl, text?: string) => {
    const t = (text ?? note).trim();
    onAnswer(c.key, t || undefined, answerLabel(controls, c.key));
  };
  const click = (c: AnswerControl) => {
    if (c.tone === 'negative') {
      setReason(c);
      setWhy((w) => w || note);
      return;
    }
    send(c);
  };
  const escape = (e: KeyboardEvent, close: () => void) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      close();
    }
  };
  const sendReason = () => {
    if (reason && why.trim()) send(reason, why);
  };
  const pair = controls.layout === 'pair';

  return (
    <div data-row-stop="" data-testid="card-answers" className="flex min-w-0 cursor-default flex-col gap-2 px-3 pb-2.5">
      {controls.layout === 'words' ? (
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={onWords}
            className="inline-flex h-8 items-center gap-1.5 rounded-md border border-bd bg-s2 px-3 text-[13px] hover:bg-s3 max-md:h-11 max-md:w-full max-md:justify-center"
          >
            <PencilLine size={14} aria-hidden /> Answer in words…
          </button>
        </div>
      ) : (
        <div
          role="group"
          aria-label="Answer"
          className={`flex min-w-0 flex-wrap items-center gap-2 ${pair ? 'max-md:grid max-md:grid-cols-2' : ''}`}
        >
          {controls.controls.map((c, i) => (
            <OptionButton
              key={c.key}
              control={c}
              index={i}
              focused={focused}
              sending={false}
              disabled={reason !== null && reason.key !== c.key}
              onClick={() => click(c)}
            />
          ))}
          {!noteOpen && !reason ? (
            <button
              type="button"
              onClick={() => setNoteOpen(true)}
              className="inline-flex h-8 items-center gap-1 rounded-md px-1.5 text-[12px] text-blue hover:underline max-md:col-span-2 max-md:h-11 max-md:justify-center"
            >
              <PencilLine size={12} aria-hidden /> Add note
            </button>
          ) : null}
        </div>
      )}
      {armed && needsDoubleKey(item) ? (
        <p role="status" className="text-[12px] font-semibold text-ac">
          {`Press ${armed} again to answer`}
        </p>
      ) : null}
      {noteOpen && !reason ? (
        <label className="flex flex-col gap-1">
          <span className="sr-only">Note</span>
          <textarea
            ref={noteRef}
            value={note}
            rows={2}
            onChange={(e) => setNote(e.target.value)}
            onKeyDown={(e) =>
              escape(e, () => {
                setNoteOpen(false);
                setNote('');
              })
            }
            placeholder="A note to send with your answer…"
            className="w-full min-w-0 resize-y rounded-md border border-ac bg-s1 px-3 py-2 text-[13px] text-tx max-md:text-[16px]"
          />
          <span className="text-[11px] text-tx3">The note goes with the option you click next · Esc closes it</span>
        </label>
      ) : null}
      {reason ? (
        <div className="flex min-w-0 flex-col gap-1.5" data-testid="reason-form">
          <label className="flex flex-col gap-1 text-[12px] text-tx2">
            <span>{`${reason.plain}: why? (required)`}</span>
            <textarea
              ref={whyRef}
              value={why}
              rows={3}
              onChange={(e) => setWhy(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                  e.preventDefault();
                  sendReason();
                }
                escape(e, () => setReason(null));
              }}
              placeholder={
                item.type === 'owner_task'
                  ? "What you saw, e.g. step 2 printed 'connection refused'"
                  : 'Say why; it goes to the thread and the waiting run…'
              }
              className="w-full min-w-0 resize-y rounded-md border border-bd bg-s1 px-3 py-2 text-[13px] text-tx max-md:text-[16px]"
            />
          </label>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={!why.trim()}
              onClick={sendReason}
              className="inline-flex h-8 items-center gap-1.5 rounded-md px-3 text-[13px] font-semibold text-white disabled:opacity-50 max-md:h-11 max-md:flex-1 max-md:justify-center"
              style={{ background: 'var(--red)' }}
            >
              {reason.plain}
            </button>
            <button
              type="button"
              onClick={() => setReason(null)}
              className="inline-flex h-8 items-center rounded-md border border-bd px-3 text-[13px] text-tx2 hover:bg-s2 max-md:h-11 max-md:flex-1 max-md:justify-center"
            >
              Cancel
            </button>
            <span className="text-[11px] text-tx3">Ctrl+Enter sends · Esc cancels</span>
          </div>
        </div>
      ) : null}
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-tx3">
        {footStart}
        <AutoAnswerHint item={item} />
        {item.gate ? (
          <span>
            gate <span className="font-mono text-tx2">{item.gate}</span>
          </span>
        ) : null}
      </div>
    </div>
  );
}
