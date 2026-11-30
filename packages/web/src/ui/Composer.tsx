/**
 * The message composer shared by every chat-style input (task VM-70): controllers, manual chats, the New chat dialog,
 * steer and takeover. One rounded box: the text on top, a toolbar inside the box under it — attach file / add image and
 * context chips on the left, the model chip and a square send icon button on the right — and the key hint centered
 * under the box. The focus ring belongs to the box, not the textarea. Keys (task 529) and paste/drop/pickers (task 537)
 * behave as before: `useComposerKeys` and `ComposerAttachments`.
 */
import { Send } from 'lucide-react';
import { useRef, type FormEvent, type MouseEvent, type ReactNode } from 'react';
import { AttachButtons, AttachmentTray, DropOverlay, type ComposerAttachments } from './Attachments.js';
import { useComposerKeys } from './composer.js';

export interface ComposerProps {
  value: string;
  onChange: (text: string) => void;
  /** Called only when the message can go (see `composerReady`). */
  onSend: () => void;
  /** Attachments (paste, drop, pickers); without it the composer takes text only. */
  att?: ComposerAttachments | undefined;
  placeholder?: string | undefined;
  /** Accessible name of the textarea. */
  label?: string;
  /** Accessible name of the send button. */
  sendLabel?: string;
  maxLength?: number;
  rows?: number;
  /** Ended (a closed chat): no input, no pickers, no hint. */
  closed?: boolean;
  /** Sending or the session is starting: the message waits, the pickers too. */
  busy?: boolean;
  /** Accent border also without focus (steer and takeover, DESIGN `SteerInput`). */
  accent?: boolean;
  /** Toolbar, left after the pickers: context info (`ComposerChip`). */
  left?: ReactNode;
  /** Toolbar, right before the send button: the model/effort chip. */
  right?: ReactNode;
  /** A line about what the message does, shown before the key hint. */
  note?: ReactNode;
  /** A failed send, in red under the box. */
  error?: ReactNode;
  className?: string;
}

/** Whether a composer may send now: some text or an attachment, nothing being prepared or over the limits. */
export function composerReady(p: {
  text: string;
  att?: Pick<ComposerAttachments, 'drafts' | 'busy' | 'problem'> | undefined;
  busy?: boolean | undefined;
  closed?: boolean | undefined;
}): boolean {
  if (p.closed || p.busy) return false;
  const drafts = p.att?.drafts.length ?? 0;
  if (!p.text.trim() && drafts === 0) return false;
  return !p.att?.busy && !p.att?.problem;
}

/** The composer's hint line: an optional note, the send keys and — with attachments — paste/drop. */
export function composerHint(keysHint: string, attachments: boolean): string {
  return attachments ? `${keysHint} · paste or drop images and files` : keysHint;
}

export function Composer({
  value,
  onChange,
  onSend,
  att,
  placeholder,
  label = 'Message',
  sendLabel = 'Send',
  maxLength = 20_000,
  rows = 2,
  closed = false,
  busy = false,
  accent = false,
  left,
  right,
  note,
  error,
  className = '',
}: ComposerProps) {
  const area = useRef<HTMLTextAreaElement>(null);
  const ready = composerReady({ text: value, att, busy, closed });
  const send = () => {
    if (ready) onSend();
  };
  const keys = useComposerKeys(send, onChange);
  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    send();
  };
  // A click on the box's empty space (padding, the toolbar's gap) puts the caret into the text.
  const focusText = (e: MouseEvent) => {
    if (e.target === e.currentTarget && !closed) {
      e.preventDefault();
      area.current?.focus();
    }
  };
  const pickers = att && !closed;
  return (
    <form
      className={`relative flex flex-col gap-1.5 ${className}`}
      onSubmit={onSubmit}
      {...(pickers ? att.dropProps : {})}
    >
      {pickers ? <DropOverlay att={att} /> : null}
      <div
        data-testid="composer-box"
        onMouseDown={focusText}
        className={`flex min-w-0 cursor-text flex-col rounded-lg border bg-s2 transition-colors has-[textarea:focus-visible]:border-ac has-[textarea:focus-visible]:shadow-[0_0_0_1px_var(--ac)] ${accent ? 'border-ac' : 'border-bd'} ${closed ? 'cursor-default opacity-70' : ''}`}
      >
        {pickers ? (
          <div className="px-3 pt-2.5 empty:hidden">
            <AttachmentTray att={att} />
          </div>
        ) : null}
        <textarea
          ref={area}
          aria-label={label}
          className="vm-composer-text max-h-[40dvh] min-h-[44px] w-full resize-none overflow-y-auto bg-transparent px-3 pt-2.5 pb-1 text-[13px] text-tx [field-sizing:content] placeholder:text-tx3 disabled:cursor-default max-md:text-[16px]"
          rows={rows}
          maxLength={maxLength}
          disabled={closed}
          value={value}
          placeholder={placeholder}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={keys.onKeyDown}
          onPaste={pickers ? att.onPaste : undefined}
        />
        <div className="flex min-w-0 items-center gap-1 px-1.5 pb-1.5" onMouseDown={focusText}>
          {pickers ? <AttachButtons att={att} disabled={busy} bare /> : null}
          {/* Phones: the pickers, the model chip and send fill the bar; context info stays desktop-only. */}
          {left ? <div className="flex min-w-0 items-center gap-1 max-md:hidden">{left}</div> : null}
          <span className="min-w-2 flex-1 self-stretch" onMouseDown={focusText} />
          {right ? <div className="flex min-w-0 items-center gap-1">{right}</div> : null}
          <button
            type="submit"
            aria-label={sendLabel}
            title={closed ? undefined : `${sendLabel} (${keys.mode === 'enter' ? 'Enter' : 'Ctrl+Enter'})`}
            disabled={!ready}
            className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-ac text-ac-tx hover:bg-ac2 disabled:cursor-not-allowed disabled:opacity-40 max-md:h-11 max-md:w-11"
          >
            <Send size={15} aria-hidden="true" />
          </button>
        </div>
      </div>
      {error ? <p className="px-1 text-[12px] text-red">{error}</p> : null}
      {closed ? null : (
        <p className="px-1 text-center text-[11px] text-tx3">
          {note ? (
            <>
              {note}
              {' · '}
            </>
          ) : null}
          {composerHint(keys.hint, Boolean(pickers))}
        </p>
      )}
    </form>
  );
}

/** A small read-only chip in the composer's toolbar (context tokens, model · effort). */
export function ComposerChip({
  children,
  title,
  tone = 'muted',
}: {
  children: ReactNode;
  title?: string | undefined;
  tone?: 'muted' | 'warn';
}) {
  return (
    <span
      title={title}
      className={`inline-flex h-7 min-w-0 items-center gap-1 truncate rounded-md border border-bd bg-s1 px-2 font-mono text-[11px] ${tone === 'warn' ? 'text-yellow' : 'text-tx2'}`}
    >
      <span className="truncate">{children}</span>
    </span>
  );
}
