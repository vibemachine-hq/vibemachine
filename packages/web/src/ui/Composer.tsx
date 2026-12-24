/**
 * The message composer shared by every chat-style input (task VM-70): controllers, manual chats, the New chat dialog,
 * steer and takeover. One rounded box: the text on top, a toolbar inside the box under it — attach file / add image and
 * context chips on the left, the model chip and a square send icon button on the right — and the key hint centered
 * under the box. The focus ring belongs to the box, not the textarea. Keys (task 529) and paste/drop/pickers (task 537)
 * behave as before: `useComposerKeys` and `ComposerAttachments`. Slash commands (task VM-80): with `commands`, a `/` at
 * the start of the message opens an autocomplete list above the box (`SlashMenu`).
 */
import { Loader2, Plus, Send, Square } from 'lucide-react';
import { PHONE_QUERY, useMediaQuery } from './media.js';
import {
  createContext,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import { AttachButtons, AttachmentTray, DropOverlay, type ComposerAttachments } from './Attachments.js';
import { useComposerKeys } from './composerKeys.js';
import { filterSlash, pickAction, slashQuery, type SlashCommand } from './slash.js';
import { ErrorLine } from './kit.js';
import { isImeKey } from './ime.js';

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
  /** What sending does, in the send button's tooltip instead of its key. */
  sendTitle?: string | undefined;
  /** The textarea, for a button elsewhere on the page that puts the caret into it. */
  areaRef?: RefObject<HTMLTextAreaElement | null> | undefined;
  maxLength?: number;
  rows?: number;
  /** Ended (a closed chat): no input, no pickers, no hint. */
  closed?: boolean;
  /** The message goes into a session that runs now: an archived or done project still takes it (VM-2716). */
  running?: boolean;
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
  /** The send-keys and paste/drop hint (default on); simple mode's chat leaves it out (VM-2203), the note stays. */
  keysHint?: boolean;
  /**
   * From `lg` the hint line stays on one line (VM-1235) and holds the note or, without one, the key hint, never both
   * (VM-2743; the title has the full text). A full-height tool (the run page) gives that row to its transcript.
   */
  oneLineHint?: boolean;
  /**
   * Stop the reply in progress (task VM-1415): a Stop button beside Send while a turn runs; sending stays possible
   * (the message waits for the turn's end, or goes in once the stop took effect).
   */
  onStop?: (() => void) | undefined;
  /** The stop was asked and has not taken effect yet. */
  stopping?: boolean;
  /** Above the box: what the composer is doing (editing a sent message, task VM-1415). */
  above?: ReactNode;
  /** A failed send, in red under the box. */
  error?: ReactNode;
  className?: string;
  /** Slash commands of the view (task VM-80): typing `/` at the start lists them. */
  commands?: readonly SlashCommand[] | undefined;
  /** A built-in without arguments picked in the list: run it (the text is cleared first). */
  onCommand?: ((command: SlashCommand) => void) | undefined;
}

/** What a key does while the slash list is open (task VM-80); null = the composer's own handling. */
export function slashKey(
  e: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'shiftKey' | 'altKey'> & { isComposing?: boolean },
  count: number,
  active: number,
): { move: number } | 'pick' | 'close' | null {
  if (e.isComposing || count === 0) return null;
  switch (e.key) {
    case 'ArrowDown':
      return { move: (active + 1) % count };
    case 'ArrowUp':
      return { move: (active - 1 + count) % count };
    case 'Tab':
      return e.shiftKey || e.ctrlKey || e.metaKey || e.altKey ? null : 'pick';
    case 'Enter':
      return e.shiftKey || e.ctrlKey || e.metaKey || e.altKey ? null : 'pick';
    case 'Escape':
      return 'close';
    default:
      return null;
  }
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

/**
 * A send lock (task VM-299): `fire` runs the send unless one ran less than `holdMs` ago and `reset` has not been
 * called since (the composer resets it when its text or `busy` changes, i.e. the send took effect or failed).
 */
export function sendOnce(holdMs = 1500, now: () => number = Date.now) {
  let until = 0;
  return {
    fire(fn: () => void): boolean {
      if (now() < until) return false;
      until = now() + holdMs;
      fn();
      return true;
    },
    reset(): void {
      until = 0;
    },
  };
}

/** Whether a press lands on a button (or its icon); fields and selects need the press's own default. */
export function tapsButton(target: unknown): boolean {
  return Boolean((target as Partial<Element> | null)?.closest?.('button'));
}

/** The composer's hint line: an optional note, the send keys and — with attachments — paste/drop. */
export function composerHint(keysHint: string, attachments: boolean): string {
  return attachments ? `${keysHint} · paste or drop images and files` : keysHint;
}

/**
 * Why nothing can be written in the composers below (a project in the trash, VM-2600; archived or done, VM-2716): closed,
 * with this text in them. `exceptRunning`: a session that still runs goes on taking messages.
 */
export const ComposersClosed = createContext<{ text: string; exceptRunning: boolean } | null>(null);

export function Composer({
  value,
  onChange,
  onSend,
  att,
  placeholder: ownPlaceholder,
  label = 'Message',
  sendLabel = 'Send',
  sendTitle,
  areaRef,
  maxLength = 20_000,
  rows = 2,
  closed: ownClosed = false,
  running = false,
  busy = false,
  accent = false,
  left,
  right: ownRight,
  note,
  keysHint = true,
  oneLineHint = false,
  onStop,
  stopping = false,
  above,
  error,
  className = '',
  commands,
  onCommand,
}: ComposerProps) {
  const closedHere = useContext(ComposersClosed);
  const closedFor = closedHere && !(running && closedHere.exceptRunning) ? closedHere.text : null;
  const closed = ownClosed || closedFor !== null;
  const placeholder = closedFor ?? ownPlaceholder;
  const right = closedFor === null ? ownRight : null;
  const ownArea = useRef<HTMLTextAreaElement>(null);
  const area = areaRef ?? ownArea;
  const ready = composerReady({ text: value, att, busy, closed });
  // One send per message (task VM-299): Enter + click or a double click arrive before the parent re-renders with
  // `busy` or a cleared text, so `ready` is stale for the second one. The lock clears when the text or `busy` changes
  // (the send took effect or failed), else after a short while.
  const once = useRef(sendOnce());
  useEffect(() => once.current.reset(), [value, busy]);
  const send = () => {
    if (ready) once.current.fire(onSend);
  };
  const keys = useComposerKeys(send, onChange);
  // Slash commands (task VM-80): the list is open while the text is `/` plus a name, until Esc for this text.
  const listId = useId();
  const [active, setActive] = useState(0);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const query = commands && !closed ? slashQuery(value) : null;
  const matches = query === null || dismissed === value ? [] : filterSlash(commands ?? [], query);
  const menuOpen = matches.length > 0;
  useEffect(() => setActive(0), [query]);
  const pick = (c: SlashCommand) => {
    const action = pickAction(c);
    if (action.run) {
      onChange('');
      onCommand?.(c);
    } else onChange(action.text);
    area.current?.focus();
  };
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (menuOpen) {
      const action = slashKey({ ...e, isComposing: isImeKey(e) }, matches.length, active);
      if (action) {
        e.preventDefault();
        if (action === 'pick') pick(matches[Math.min(active, matches.length - 1)]!);
        else if (action === 'close') setDismissed(value);
        else setActive(action.move);
        return;
      }
    }
    keys.onKeyDown(e);
  };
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
  // Safari focuses no button that is tapped but takes the focus from the text, which folds a phone's empty box and
  // removes the button before its click (VM-2712): the text keeps the focus instead, as with the + button.
  const keepText = (e: MouseEvent) => {
    focusText(e);
    if (phone && tapsButton(e.target) && document.activeElement === area.current) e.preventDefault();
  };
  // Phones (VM-1632, design VM-1598 §5): one 56 px line (+ · text · send) until the composer is used; then the full
  // box with attach, image and the toolbar's chips. No hint line on phones.
  const phone = useMediaQuery(PHONE_QUERY);
  const [focused, setFocused] = useState(false);
  const compact =
    phone &&
    !focused &&
    !value.trim() &&
    !menuOpen &&
    !(att && (att.drafts.length > 0 || att.busy || att.problem || att.error));
  return (
    <form
      className={`relative flex flex-col gap-1.5 ${className}`}
      onSubmit={onSubmit}
      onFocus={() => setFocused(true)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setFocused(false);
      }}
      data-compact={compact ? '' : undefined}
      {...(pickers ? att.dropProps : {})}
    >
      {pickers ? <DropOverlay att={att} /> : null}
      {menuOpen ? <SlashMenu id={listId} commands={matches} active={active} onHover={setActive} onPick={pick} /> : null}
      {above}
      <div
        data-testid="composer-box"
        // Typed text or attachments hold the automatic reload after a deploy (task VM-343).
        data-edit-pending={value.trim() !== '' || (att && (att.drafts.length > 0 || att.busy)) ? '' : undefined}
        onMouseDown={focusText}
        className={`flex min-w-0 cursor-text ${compact ? 'flex-row items-center' : 'flex-col'} rounded-lg border bg-s2 transition-colors has-[textarea:focus-visible]:border-ac has-[textarea:focus-visible]:shadow-[0_0_0_1px_var(--ac)] ${accent ? 'border-ac' : 'border-bd'} ${closed ? 'cursor-default opacity-70' : ''}`}
      >
        {pickers && !compact ? (
          <div className="px-3 pt-2.5 empty:hidden">
            <AttachmentTray att={att} />
          </div>
        ) : null}
        {compact && pickers ? (
          <button
            type="button"
            aria-label="Attach or more"
            title="Attach files or images"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => area.current?.focus()}
            className="ml-1 inline-flex size-11 shrink-0 items-center justify-center rounded-md text-tx2 hover:bg-s3"
          >
            <Plus size={18} aria-hidden="true" />
          </button>
        ) : null}
        <textarea
          ref={area}
          aria-label={label}
          className={`vm-composer-text max-h-[40dvh] min-h-[44px] w-full resize-none overflow-y-auto bg-transparent text-[13px] text-tx [field-sizing:content] placeholder:text-tx3 disabled:cursor-default max-md:text-[16px] ${compact ? 'min-w-0 flex-1 px-2 py-2.5' : 'px-3 pt-2.5 pb-1'}`}
          rows={compact ? 1 : rows}
          maxLength={maxLength}
          disabled={closed}
          value={value}
          placeholder={placeholder}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={onKeyDown}
          {...(commands
            ? {
                'aria-autocomplete': 'list' as const,
                ...(menuOpen ? { 'aria-controls': listId } : {}),
                ...(menuOpen ? { 'aria-activedescendant': `${listId}-${active}` } : {}),
              }
            : {})}
          onPaste={pickers ? att.onPaste : undefined}
        />
        <div
          className={`flex shrink-0 items-center gap-1 ${compact ? 'pr-1.5' : 'min-w-0 px-1.5 pb-1.5'}`}
          onMouseDown={keepText}
        >
          {pickers && !compact ? <AttachButtons att={att} disabled={busy} bare /> : null}
          {/* Phones: the pickers, the model chip and send fill the bar; context info stays desktop-only. */}
          {left ? <div className="flex min-w-0 items-center gap-1 max-md:hidden">{left}</div> : null}
          {compact ? null : <span className="min-w-2 flex-1 self-stretch" onMouseDown={focusText} />}
          {right && !compact ? <div className="flex min-w-0 items-center gap-1">{right}</div> : null}
          {onStop ? (
            <button
              type="button"
              aria-label="Stop reply"
              title="Stop the reply in progress: what it wrote stays, the session waits for your next message"
              disabled={stopping}
              onClick={onStop}
              className="inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-md border border-bd bg-s1 px-2 text-[12px] font-semibold text-tx hover:bg-s3 disabled:cursor-not-allowed disabled:opacity-60 max-md:h-11 max-md:w-11 max-md:px-0"
            >
              {stopping ? (
                <Loader2 size={13} className="animate-spin" aria-hidden="true" />
              ) : (
                <Square size={12} fill="currentColor" aria-hidden="true" />
              )}
              <span className="max-md:sr-only">{stopping ? 'Stopping…' : 'Stop'}</span>
            </button>
          ) : null}
          <button
            type="submit"
            aria-label={sendLabel}
            title={
              closed ? undefined : (sendTitle ?? `${sendLabel} (${keys.mode === 'enter' ? 'Enter' : 'Ctrl+Enter'})`)
            }
            disabled={!ready}
            className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-ac text-ac-tx hover:bg-ac2 disabled:cursor-not-allowed disabled:opacity-40 max-md:h-11 max-md:w-11"
          >
            <Send size={15} aria-hidden="true" />
          </button>
        </div>
      </div>
      {error ? <ErrorLine className="px-1 text-[12px]">{error}</ErrorLine> : null}
      {closed ? null : !keysHint ? (
        note ? (
          <p data-testid="composer-note" className="px-1 text-center text-[11px] text-tx3 max-md:hidden">
            {note}
          </p>
        ) : null
      ) : oneLineHint ? (
        <p
          data-testid="composer-hint"
          title={`${typeof note === 'string' ? `${note} · ` : ''}${composerHint(keys.hint, Boolean(pickers))}`}
          className="px-1 text-center text-[11px] text-tx3 max-md:hidden lg:flex lg:min-w-0 lg:justify-center lg:whitespace-nowrap"
        >
          <span className="lg:min-w-0 lg:truncate">{note ?? composerHint(keys.hint, Boolean(pickers))}</span>
        </p>
      ) : (
        <p className="px-1 text-center text-[11px] text-tx3 max-md:hidden">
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
  keep = false,
}: {
  children: ReactNode;
  title?: string | undefined;
  tone?: 'muted' | 'warn';
  /** Never shrinks (short state chips like "2 queued", task VM-286): the chips beside it give way first. */
  keep?: boolean;
}) {
  return (
    <span
      title={title}
      className={`inline-flex h-7 items-center gap-1 truncate rounded-md border border-bd bg-s1 px-2 font-mono text-[11px] ${keep ? 'shrink-0' : 'min-w-0'} ${tone === 'warn' ? 'text-yellow' : 'text-tx2'}`}
    >
      <span className="truncate">{children}</span>
    </span>
  );
}

/**
 * The slash command list (task VM-80) above the composer box: name, argument hint, one-line description; agent commands
 * carry an `agent` tag, unavailable ones are dimmed with the reason. Mouse: hover marks, click picks (the textarea
 * keeps the focus).
 */
export function SlashMenu({
  id,
  commands,
  active,
  onHover,
  onPick,
}: {
  id: string;
  commands: readonly SlashCommand[];
  active: number;
  onHover: (i: number) => void;
  onPick: (c: SlashCommand) => void;
}) {
  const list = useRef<HTMLUListElement>(null);
  useEffect(() => {
    list.current?.querySelector(`[data-index="${active}"]`)?.scrollIntoView?.({ block: 'nearest' });
  }, [active]);
  return (
    <ul
      ref={list}
      id={id}
      role="listbox"
      aria-label="Commands"
      data-testid="slash-menu"
      className="absolute right-4 bottom-full left-4 z-30 mb-1 max-h-[min(320px,45dvh)] overflow-y-auto rounded-lg border border-bd bg-s1 py-1 shadow-xl max-md:right-2 max-md:left-2"
    >
      {commands.map((c, i) => (
        <li
          key={`${c.source}:${c.name}`}
          id={`${id}-${i}`}
          data-index={i}
          role="option"
          aria-selected={i === active}
          aria-disabled={c.unavailable ? true : undefined}
          title={c.description}
          onMouseDown={(e) => e.preventDefault()}
          onMouseEnter={() => onHover(i)}
          onClick={() => onPick(c)}
          className={`flex min-w-0 cursor-pointer items-baseline gap-2 px-3 py-1.5 text-[12px] max-md:py-2.5 ${i === active ? 'bg-s3' : ''} ${c.unavailable ? 'opacity-55' : ''}`}
        >
          <span className="shrink-0 font-mono text-[12px] text-tx">{`/${c.name}`}</span>
          {c.args ? <span className="shrink-0 font-mono text-[11px] text-tx3 max-md:hidden">{c.args}</span> : null}
          {/* The reason an unavailable command cannot run stays visible (VM-419): its own span after the description
              that wraps to a second line when the row is too narrow, never cut off by the description's ellipsis. */}
          <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2">
            <span className="max-w-full min-w-0 truncate text-tx2">{c.description}</span>
            {c.unavailable ? (
              <span data-slash-reason className="min-w-0 break-words text-tx">
                {`unavailable: ${c.unavailable}`}
              </span>
            ) : null}
          </span>
          {c.source === 'agent' ? (
            <span className="shrink-0 rounded border border-bd px-1 font-mono text-[10px] text-tx3">agent</span>
          ) : null}
        </li>
      ))}
    </ul>
  );
}
