/**
 * Answer controls on an inbox card (task VM-930, design VM-928 `OptionButton`, `AutoAnswerHint`, `AnsweredRow`,
 * `UndoToast`): one click answers, the answer is held for the undo window, the recommended option is marked and the
 * foot line says what applies on its own and when.
 */
import type { InboxItem, MessageAttachment } from '@vibem/shared';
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
import { ExpertOnly, useKitMode, usePlain } from '../../ui/simple.js';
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
import { ReasonDialog } from './ReasonDialog.js';

/** A quiet text button in a card's answer row (Add note, Show details): side by side on phones. */
export const CARD_LINK =
  'inline-flex h-8 items-center gap-1 rounded-md px-1.5 text-[12px] text-blue hover:underline max-md:h-11 max-md:flex-1 max-md:justify-center';

export function AutoAnswerHint({ item }: { item: InboxItem }) {
  // Re-render each minute so "in 38 min" counts down.
  const [, tick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 60_000);
    return () => clearInterval(t);
  }, []);
  const mode = useKitMode();
  const hint = autoAnswerHint(item, Date.now(), mode);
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

/** The asker's recommendation, else the default: the same star and word on every card, open or closed (VM-2759). */
export function RecommendedMark() {
  return (
    <span
      className="inline-flex shrink-0 items-center gap-0.5 text-[10px] font-bold tracking-[.04em] whitespace-nowrap text-ac uppercase"
      title="Recommended by the asker (else the default)"
    >
      <Star size={10} aria-hidden fill="currentColor" /> Recommended
    </span>
  );
}

/** The option that applies when nobody answers, where another one is recommended. */
export function DefaultMark() {
  const plain = usePlain();
  return (
    <span
      className="shrink-0 rounded border border-bd px-1 text-[10px] font-semibold tracking-[.04em] text-tx3 uppercase"
      title="Applies when nobody answers in time"
    >
      {plain('default')}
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
  if (!control.letter) return null;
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
      className={`inline-flex min-h-8 max-w-full min-w-0 items-center gap-2 rounded-md border px-2 py-1 text-start text-[13px] disabled:opacity-50 max-md:min-h-11 max-md:w-full max-md:text-[14px] ${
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
      {rec ? <RecommendedMark /> : null}
      {control.isDefault ? <DefaultMark /> : null}
    </button>
  );
}

/** The card after a click: what was answered, by whom, and Undo while the answer is held. */
export function AnsweredRow({
  held,
  task = null,
  onUndo,
  onRetry,
}: {
  held: HeldAnswer;
  /** The task's key where no row above names it (VM-2760). */
  task?: string | null;
  onUndo: () => void;
  onRetry: () => void;
}) {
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
        {failed ? 'Not sent: ' : `${held.verb ?? 'Answered'} `}
        <span className="font-semibold">{held.label}</span>
        {failed ? (
          <span className="text-red"> · {held.error}</span>
        ) : (
          <span className="text-tx3">
            {task ? (
              <>
                {' · '}
                <span className="font-mono text-[12px]">{task}</span>
              </>
            ) : null}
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

/**
 * Whether a held answer's card is out of view (VM-2760): the card has its own Undo, so the toast shows only then. Under
 * half of the card on the screen, or no card in the list, counts as out of view.
 */
export function useCardOutOfView(id: string | null): boolean {
  const [out, setOut] = useState(false);
  useEffect(() => {
    setOut(false);
    if (!id) return;
    const card = document.getElementById(`inbox-item-${id}`);
    if (!card) {
      setOut(true);
      return;
    }
    // The bottom margin is the phones' tab bar and the desktop status bar.
    const seen = new IntersectionObserver((e) => setOut(e.at(-1)!.intersectionRatio < 0.5), {
      rootMargin: '0px 0px -56px 0px',
      threshold: 0.5,
    });
    seen.observe(card);
    return () => seen.disconnect();
  }, [id]);
  return out;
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
            {failed ? `Not sent: ${held.label}` : `${held.verb ?? 'Answered'} ${held.label}`.trim()}
          </span>
          <span className="truncate text-[11px] text-tx3">
            {failed
              ? held.error
              : `${held.where ? `${held.where} · ` : ''}Undo within ${Math.round((held.windowMs ?? UNDO_MS) / 1000)} s`}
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
 * next click), the ReasonDialog for the "…" options (VM-931), and the auto-answer line.
 */
export function CardAnswers({
  item,
  focused,
  armed,
  onAnswer,
  onWords,
  beside,
  footStart,
  reasonRequest = null,
  onReasonClosed,
  keptNote = '',
  onNote,
}: {
  item: InboxItem;
  focused: boolean;
  /** A key pressed once on a gated item: the hint to press it again. */
  armed: string | null;
  onAnswer: (option: string, text: string | undefined, label: string, attachments?: MessageAttachment[]) => void;
  /** "Answer in words…": the expanded card. */
  onWords: () => void;
  /** Beside *Add note* (Needs me: Show details). */
  beside?: React.ReactNode;
  footStart?: React.ReactNode;
  /** A swipe left on the phone (VM-935): open the ReasonDialog of this negative option. */
  reasonRequest?: string | null;
  /** The swipe's ReasonDialog closed (sent or cancelled). */
  onReasonClosed?: () => void;
  /** The note typed before: these controls are gone while an answer is held, Undo brings them back (VM-3029). */
  keptNote?: string;
  onNote?: (note: string) => void;
}) {
  const controls: CardControls = cardControls(item);
  const [noteOpen, setNoteOpen] = useState(keptNote !== '');
  const [note, setNoteText] = useState(keptNote);
  const setNote = (text: string) => {
    setNoteText(text);
    onNote?.(text);
  };
  // A negative option (Reject…, Failed…, Declined…, Change…) asks for its reason in the ReasonDialog (VM-931).
  const [picked, setReason] = useState<AnswerControl | null>(null);
  const requested = reasonRequest ? (controls.controls.find((c) => c.key === reasonRequest) ?? null) : null;
  const reason = picked ?? requested;
  const closeReason = () => {
    setReason(null);
    if (requested) onReasonClosed?.();
  };
  const noteRef = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (noteOpen) noteRef.current?.focus();
  }, [noteOpen]);

  if (controls.layout === 'none') return null;
  const send = (c: AnswerControl, text?: string) => {
    const t = (text ?? note).trim();
    onAnswer(c.key, t || undefined, answerLabel(controls, c.key));
  };
  const click = (c: AnswerControl) => {
    if (c.tone === 'negative') setReason(c);
    else send(c);
  };
  const escape = (e: KeyboardEvent, close: () => void) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      close();
    }
  };
  const pair = controls.layout === 'pair';

  return (
    <div data-row-stop="" data-testid="card-answers" className="flex min-w-0 cursor-default flex-col gap-2 px-3 pb-2.5">
      {controls.layout === 'words' ? (
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={onWords}
            className="inline-flex h-8 items-center gap-1.5 rounded-md border border-bd bg-s2 px-3 text-[13px] hover:bg-s3 max-md:h-11 max-md:flex-1 max-md:justify-center"
          >
            <PencilLine size={14} aria-hidden /> Answer in words…
          </button>
          {beside}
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
              disabled={false}
              onClick={() => click(c)}
            />
          ))}
          {!noteOpen || beside ? (
            <span className="inline-flex items-center gap-2 max-md:col-span-2 max-md:w-full">
              {!noteOpen ? (
                <button type="button" onClick={() => setNoteOpen(true)} className={CARD_LINK}>
                  <PencilLine size={12} aria-hidden /> Add note
                </button>
              ) : null}
              {beside}
            </span>
          ) : null}
        </div>
      )}
      {armed && needsDoubleKey(item) ? (
        <p role="status" className="text-[12px] font-semibold text-ac">
          {`Press ${armed} again to answer`}
        </p>
      ) : null}
      {noteOpen ? (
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
        <ReasonDialog
          item={item}
          option={reason.key}
          initialText={note}
          onCancel={closeReason}
          onSend={({ text, attachments }) => {
            closeReason();
            // Undo brings the reason back too.
            onNote?.(text);
            onAnswer(reason.key, text, answerLabel(controls, reason.key), attachments);
          }}
        />
      ) : null}
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-tx3 empty:hidden">
        {footStart}
        <AutoAnswerHint item={item} />
        {item.gate ? (
          // A pipeline gate's name: simple mode has no pipelines (VM-2202).
          <ExpertOnly>
            <span>
              gate <span className="font-mono text-tx2">{item.gate}</span>
            </span>
          </ExpertOnly>
        ) : null}
      </div>
    </div>
  );
}
