/**
 * ReasonDialog (task VM-931, design VM-928 artboards 06/07): a negative option — Decline, Reject, Failed, Change,
 * Request changes, Discard — asks for a reason of at least `REASON_MIN` characters before it is sent. Quick reasons,
 * screenshots for owner checks and design reviews, and "Where it goes" (the thread, the waiting run, the task). A
 * centred dialog on desktop, a bottom sheet on phones. Ctrl+Enter sends, Esc cancels.
 */
import { useQuery } from '@tanstack/react-query';
import type { InboxItem, MessageAttachment } from '@vibem/shared';
import { useEffect, useRef, useState } from 'react';
import { api } from '../../lib/api.js';
import { AttachButtons, AttachmentTray, DropOverlay, useComposerAttachments } from '../../ui/Attachments.js';
import { useDiscardGuard } from '../DiscardGuard.js';
import { REASON_SHORT, reasonAction, reasonCount, whereItGoes, withChip } from './reasons.js';
import { DialogFrame } from '../../ui/frames.js';

export interface ReasonSend {
  text: string;
  attachments: MessageAttachment[];
}

export function ReasonDialog({
  item,
  option,
  initialText = '',
  busy = false,
  error = null,
  onCancel,
  onSend,
}: {
  item: InboxItem;
  option: string;
  initialText?: string;
  busy?: boolean;
  /** Sending failed (the expanded card sends at once): shown above the buttons. */
  error?: string | null;
  onCancel: () => void;
  onSend: (r: ReasonSend) => void;
}) {
  const action = reasonAction(item, option);
  const [text, setText] = useState(initialText);
  const [tried, setTried] = useState(false);
  const area = useRef<HTMLTextAreaElement>(null);
  const att = useComposerAttachments(null, null);
  // Whether the run that asked still waits (it then gets the reason as a steer note).
  const run = useQuery({
    queryKey: ['runs', 'item', item.run_id],
    queryFn: () => api.ops.getRun({ params: { id: item.run_id! } }) as Promise<{ status: string }>,
    enabled: !!item.run_id,
    staleTime: 30_000,
    retry: false,
  });
  const { requestClose, question } = useDiscardGuard({
    dirty: text.trim() !== initialText.trim() || att.drafts.length > 0,
    what: 'the reason',
    onClose: onCancel,
  });
  const count = reasonCount(text);
  const short = tried && !count.ok;
  const where = whereItGoes(item, option, run.data ?? null, action.attach ? att.drafts.length : 0);

  useEffect(() => {
    const el = area.current;
    el?.focus();
    el?.setSelectionRange(el.value.length, el.value.length);
  }, []);

  const send = () => {
    if (busy || att.busy || att.problem) return;
    if (!count.ok) {
      setTried(true);
      area.current?.focus();
      return;
    }
    onSend({ text: text.trim(), attachments: action.attach ? att.payload() : [] });
  };
  const chip = (c: string) => {
    setText((t) => withChip(t, c));
    area.current?.focus();
  };

  return (
    <>
      <DialogFrame
        title={action.title}
        subtitle={action.subtitle}
        onClose={requestClose}
        closeLabel="Cancel"
        data-testid="reason-dialog"
        bodyClass="flex flex-col gap-3"
        overlay={action.attach ? <DropOverlay att={att} /> : null}
        {...(action.attach ? att.dropProps : {})}
        error={
          error ? (
            <p role="alert" className="shrink-0 px-4 pb-2 text-[12px] break-words text-red">
              {error}
            </p>
          ) : null
        }
        actions={
          <>
            <span className="mr-auto text-[11px] text-tx3 max-md:hidden">
              <kbd className="font-mono">Ctrl</kbd>+<kbd className="font-mono">Enter</kbd> sends ·{' '}
              <kbd className="font-mono">Esc</kbd> cancels
            </span>
            <button
              type="button"
              onClick={requestClose}
              className="inline-flex h-8 items-center rounded-md border border-bd px-3 text-[13px] text-tx2 hover:bg-s2 max-md:h-11 max-md:flex-1 max-md:justify-center"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={send}
              disabled={busy || att.busy || !text.trim()}
              className={`inline-flex h-8 items-center rounded-md px-3 text-[13px] font-semibold disabled:opacity-50 max-md:h-11 max-md:flex-1 max-md:justify-center ${
                action.danger ? 'text-white' : 'bg-ac text-ac-tx'
              }`}
              style={action.danger ? { background: 'var(--red)' } : undefined}
            >
              {`Send — ${action.verb}`}
            </button>
          </>
        }
      >
        <blockquote className="rounded-md border-l-[3px] border-bd bg-s2 px-3 py-2 text-[13px] break-words text-tx2">
          {item.title}
        </blockquote>
        <label className="flex flex-col gap-1">
          <span className="flex items-baseline justify-between gap-2 text-[12px] text-tx2">
            <span>{action.label}</span>
            <span
              data-testid="reason-count"
              className={`shrink-0 font-mono text-[11px] ${short ? 'text-red' : 'text-tx3'}`}
            >
              {count.text}
            </span>
          </span>
          <textarea
            ref={area}
            value={text}
            rows={4}
            aria-invalid={short || undefined}
            onChange={(e) => setText(e.target.value)}
            onPaste={action.attach ? att.onPaste : undefined}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                send();
              }
            }}
            placeholder={action.placeholder}
            className={`w-full min-w-0 resize-y rounded-md border bg-s1 px-3 py-2 text-[13px] text-tx max-md:text-[16px] ${
              short ? 'border-red' : 'border-bd focus:border-ac'
            }`}
          />
          {short ? (
            <span role="alert" className="text-[12px] text-red">
              {REASON_SHORT}
            </span>
          ) : null}
        </label>
        {action.chips.length ? (
          <div className="flex flex-wrap gap-1.5" role="group" aria-label="Quick reasons">
            {action.chips.map((c) => (
              <button
                key={c}
                type="button"
                onClick={() => chip(c)}
                className="inline-flex h-7 items-center rounded-full border border-bd bg-s2 px-2.5 text-[12px] text-tx2 hover:bg-s3 hover:text-tx max-md:h-9"
              >
                {c}
              </button>
            ))}
          </div>
        ) : null}
        {action.attach ? (
          <div className="flex flex-col gap-2 rounded-md border border-dashed border-bd px-3 py-2">
            <AttachmentTray att={att} />
            <div className="flex flex-wrap items-center gap-2 text-[12px] text-tx3">
              <AttachButtons att={att} disabled={busy} />
              <span>Paste, drop or choose screenshots · they go with the reason</span>
            </div>
          </div>
        ) : null}
        <div className="rounded-md bg-s2 px-3 py-2" data-testid="reason-where">
          <p className="text-[11px] font-semibold tracking-[.04em] text-tx3 uppercase">Where it goes</p>
          <ul className="mt-1 flex list-disc flex-col gap-0.5 pl-4 text-[12px] break-words text-tx2">
            {where.map((w) => (
              <li key={w}>{w}</li>
            ))}
          </ul>
        </div>
      </DialogFrame>
      {question}
    </>
  );
}
