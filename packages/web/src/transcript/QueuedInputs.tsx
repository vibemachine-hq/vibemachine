/**
 * The Queued block of a controller or chat session (task VM-173, VM-85): messages sent while the agent is busy wait
 * on the master (VM-172) and show here, pinned above the composer — dimmed, with a `queued` badge and the time sent,
 * editable and removable until the turn ends. Then they go into the session together as one input and move into the
 * message list as one bubble where the agent got them (task VM-1416: several queued messages are one group here too).
 * A waiting `/compact` goes in on its own, in its place in the order (VM-2352).
 * A sleeping session keeps the block (VM-2631): its queue waits for the wake-up.
 * A message that leaves the queue while it is edited keeps its row with the typed text (VM-2659).
 */
import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  chatRequestAnswerLines,
  editedMessageOf,
  isCompactInput,
  type ChatRequest,
  type Run,
  type RunInputRecord,
} from '@vibem/shared';
import { Pencil, X } from 'lucide-react';
import { useState } from 'react';
import { api, errorMessage } from '../lib/api.js';
import { ago, fullTime } from '../ui/format.js';
import { Button } from '../pages/controls.js';
import { LIVE_STATUSES } from '../pages/runs/model.js';
import { useChatRequests } from './chatRequestParts.js';
import type { OwnerAnswer } from './model.js';
import { answerOf, deliveryKey, useRunDelivery } from './owner.js';
import { useOwnerEdit } from './ownerEdit.js';
import { ErrorLine } from '../ui/kit.js';

/** The queued messages of a run (oldest first). */
export function queuedOf(items: readonly RunInputRecord[] | undefined): RunInputRecord[] {
  return (items ?? []).filter((i) => i.state === 'queued');
}

/**
 * A queued answer to a chat request (task VM-1417): the request's title and one readable line per question, field or
 * item (and the owner's note) — the JSON the session gets only behind "Message for the agent".
 */
function QueuedAnswer({ answer, text }: { answer: OwnerAnswer; text: string }) {
  const lines = chatRequestAnswerLines(answer.kind, answer.answer, answer.request?.spec, answer.summary);
  return (
    <div
      data-queued-answer={answer.requestId}
      className="flex min-w-0 flex-col gap-0.5 text-[13px] text-tx2 opacity-80"
    >
      <p className="truncate text-[12px]" title={answer.title}>
        <span className="text-tx3">{`${answer.verb} · `}</span>
        {answer.title}
      </p>
      {lines.length ? (
        <ul className="flex flex-col gap-0.5">
          {lines.map((l, i) => (
            <li key={i} className="min-w-0 break-words">
              {l.label ? <span className="text-tx3">{l.label} → </span> : null}
              <span className="font-medium">{l.value}</span>
            </li>
          ))}
        </ul>
      ) : null}
      <details className="text-[11px] text-tx3">
        <summary className="cursor-pointer select-none">Message for the agent</summary>
        <pre className="mt-1 max-h-48 overflow-auto rounded bg-s1 p-2 font-mono text-[11px] break-words whitespace-pre-wrap">
          {text}
        </pre>
      </details>
    </div>
  );
}

/** Open edits of queued messages by input id: the message as it was queued and the text typed so far. */
export type QueueEdits = Readonly<Record<string, { item: RunInputRecord; text: string }>>;

/** Why an edited message is no longer in the queue (VM-2659). */
function goneNote(record: RunInputRecord | undefined): string {
  if (record?.state === 'delivered')
    return 'This message went to the agent while you were editing it, with its old text.';
  if (record?.state === 'dropped' && record.drop_reason === 'cancelled')
    return 'This message was removed from the queue while you were editing it.';
  if (record) return 'The session ended before it got this message.';
  return 'This message left the queue while you were editing it.';
}

type QueueRow = { item: RunInputRecord; gone: string | null };

/**
 * The rows of the block, oldest first: what waits, and messages that left the queue under an open edit (VM-2659) with
 * the reason (`gone`) — unless nothing was changed in it. `items` undefined = not read yet: nothing has left so far.
 */
export function queueRows(
  runId: string,
  live: boolean,
  items: readonly RunInputRecord[] | undefined,
  edits: QueueEdits,
): QueueRow[] {
  const queued = live ? queuedOf(items) : [];
  const waits = new Set(queued.map((q) => q.id));
  const left = Object.values(edits).flatMap(({ item, text }): QueueRow[] => {
    if (waits.has(item.id)) return [];
    if (live && !items && item.run_id === runId) return [{ item, gone: null }];
    const record = items?.find((r) => r.id === item.id);
    const typed = text.trim();
    if (!typed || typed === editedMessageOf((record ?? item).text).text.trim()) return [];
    return [{ item, gone: goneNote(record) }];
  });
  return [...queued.map((item): QueueRow => ({ item, gone: null })), ...left].sort(
    (a, b) => a.item.created_at.localeCompare(b.item.created_at) || a.item.id.localeCompare(b.item.id),
  );
}

export function QueuedItem({
  item,
  requests,
  editing,
  setEditing,
  gone = null,
  onSend,
}: {
  item: RunInputRecord;
  requests: readonly ChatRequest[];
  /** The text of the open edit; null = not edited. */
  editing: string | null;
  setEditing: (text: string | null) => void;
  /** Set once the message left the queue while it was edited: the edit can no longer be saved. */
  gone?: string | null;
  /** Sends a new message; missing when the chat takes none. */
  onSend?: (text: string) => Promise<unknown>;
}) {
  // An edited message waiting for its stopped turn (task VM-1415) shows without the line for the session.
  const shown = editedMessageOf(item.text);
  const parsed = answerOf(item.text, {});
  const request = parsed ? requests.find((r) => r.id === parsed.requestId) : undefined;
  const answer: OwnerAnswer | null = parsed ? { ...parsed, ...(request ? { request } : {}) } : null;
  const qc = useQueryClient();
  const ownerEdit = useOwnerEdit();
  const done = () => void qc.invalidateQueries({ queryKey: deliveryKey(item.run_id) });
  const save = useMutation({
    mutationFn: (text: string) =>
      api.ops.editRunInput({ params: { id: item.run_id, input_id: item.id }, body: { text } }),
    onSuccess: () => {
      setEditing(null);
      done();
    },
    onError: done,
  });
  const remove = useMutation({
    mutationFn: () => api.ops.removeRunInput({ params: { id: item.run_id, input_id: item.id } }),
    onSettled: done,
  });
  const resend = useMutation({ mutationFn: (text: string) => onSend!(text), onSuccess: () => setEditing(null) });
  // A refused save of a message that is gone is what `gone` says.
  const error = gone ? resend.error : (save.error ?? remove.error);
  return (
    <li data-queued-input className="flex flex-col gap-1 px-3 py-2">
      <div className="flex items-center gap-2 text-[11px] text-tx3">
        <span className="rounded-sm bg-s3 px-1.5 py-px font-semibold tracking-wide text-tx2 uppercase">
          {gone ? 'edit not sent' : 'queued'}
        </span>
        <time className="shrink-0 whitespace-nowrap" dateTime={item.created_at} title={fullTime(item.created_at)}>
          {ago(item.created_at)}
        </time>
        {item.actor !== 'owner' ? <span className="min-w-0 truncate font-mono">{item.actor}</span> : null}
        {editing === null ? (
          <span className="ml-auto flex shrink-0 gap-1">
            {/* An answer is the window's to change, not free text. */}
            {answer ? null : (
              <Button square label="Edit queued message" onClick={() => setEditing(shown.text)}>
                <Pencil size={13} aria-hidden="true" />
              </Button>
            )}
            <Button square label="Remove queued message" disabled={remove.isPending} onClick={() => remove.mutate()}>
              <X size={14} aria-hidden="true" />
            </Button>
          </span>
        ) : null}
      </div>
      {answer && editing === null ? (
        <QueuedAnswer answer={answer} text={item.text} />
      ) : editing === null ? (
        <p className="text-[13px] break-words whitespace-pre-wrap text-tx2 opacity-80">
          {shown.text}
          {shown.edited ? <span className="ml-1.5 text-[11px] text-tx3">(edited)</span> : null}
        </p>
      ) : (
        <div className="flex flex-col gap-1.5">
          <p role="status" className={gone ? 'text-[12px] text-yellow' : 'sr-only'}>
            {gone ? `${gone} Your text is still here.` : ''}
          </p>
          <textarea
            value={editing}
            onChange={(e) => setEditing(e.target.value)}
            aria-label={gone ? 'Edited message, not sent' : 'Queued message'}
            rows={Math.min(6, Math.max(2, editing.split('\n').length))}
            className="w-full resize-y rounded-md border border-bd bg-bg px-2.5 py-1.5 text-[13px]"
          />
          <div className="flex flex-wrap justify-end gap-2">
            <Button disabled={resend.isPending} onClick={() => setEditing(null)}>
              {gone ? 'Discard' : 'Cancel'}
            </Button>
            {gone && ownerEdit?.inputId === item.id ? (
              <Button
                disabled={resend.isPending || !editing.trim()}
                title="Puts the text into the message box as an edit of the sent message"
                onClick={() => {
                  ownerEdit.start(item.id, editing.trim());
                  setEditing(null);
                }}
              >
                Edit the sent message
              </Button>
            ) : null}
            {!gone ? (
              <Button
                kind="primary"
                disabled={save.isPending || !editing.trim()}
                onClick={() => save.mutate(editing.trim())}
              >
                Save
              </Button>
            ) : onSend ? (
              <Button
                kind="primary"
                disabled={resend.isPending || !editing.trim()}
                onClick={() => resend.mutate(editing.trim())}
              >
                Send as new message
              </Button>
            ) : null}
          </div>
        </div>
      )}
      {error ? <ErrorLine className="text-[12px]">{errorMessage(error)}</ErrorLine> : null}
    </li>
  );
}

type QueueRun = Pick<Run, 'status' | 'mode' | 'session_ref' | 'provider'>;

/** What the queued messages wait for: the turn's end, or the sleeping session's wake-up (VM-2631). */
export function queuedHint(run: QueueRun, texts: readonly string[]): string {
  const count = texts.length;
  const one = count === 1;
  // The command goes in as an input of its own, the messages around it at the end of a turn each (VM-2352, VM-2871).
  const compact = texts.some((t) => isCompactInput(run.provider, t));
  if (run.status !== 'idle') {
    return one
      ? 'the agent is busy; it goes in when its turn ends.'
      : compact
        ? `the agent is busy; these ${count} go in, in order, when its turn ends, with /compact on its own.`
        : `the agent is busy; these ${count} go in as one message, in order, when its turn ends.`;
  }
  if (!run.session_ref) {
    // Nothing to resume: a controller starts over with the next message, a chat cannot go on (master `no_session`).
    const next = run.mode === 'controller' ? 'your next message starts a new one without' : 'start a new chat for';
    return `the agent did not get ${one ? 'it' : `these ${count}`} and this session can't wake; ${next} ${one ? 'it' : 'them'}.`;
  }
  return one
    ? 'the session sleeps; it goes in when the session wakes, at the latest with your next message.'
    : `the session sleeps; these ${count} go in, in order${compact ? ' and with /compact on its own' : ''}, when it wakes, at the latest with your next message.`;
}

/** The block itself, for a session that is not over; nothing when no message waits and no edit is left over. */
export function QueuedInputs({
  run,
  onSend,
}: {
  run: QueueRun & Pick<Run, 'id'>;
  /** Sends a new message to the chat; missing when it takes none. */
  onSend?: (text: string) => Promise<unknown>;
}) {
  const runId = run.id;
  const live = LIVE_STATUSES.has(run.status) || run.status === 'idle';
  const delivery = useRunDelivery(runId, live);
  const [edits, setEdits] = useState<QueueEdits>({});
  const rows = queueRows(runId, live, delivery.data?.items, edits);
  const queued = rows.filter((r) => !r.gone).map((r) => r.item);
  const setEdit = (item: RunInputRecord, text: string | null) =>
    setEdits(({ [item.id]: _, ...rest }) => (text === null ? rest : { ...rest, [item.id]: { item, text } }));
  // Labels of queued answers come from the requests (VM-1417); the chat loads them anyway.
  const requests = useChatRequests(live && queued.some((q) => answerOf(q.text, {})) ? runId : null).data ?? [];
  if (rows.length === 0) return null;
  return (
    <section aria-label="Queued messages" className="flex flex-col gap-1.5 px-4 pt-3">
      {queued.length ? (
        <p className="text-[12px] text-tx3">
          <b className="font-semibold text-tx2">Queued</b> —{' '}
          {queuedHint(
            run,
            queued.map((q) => q.text),
          )}
        </p>
      ) : null}
      <ul
        data-queued-group={queued.length}
        className="flex max-h-[40vh] flex-col divide-y divide-dashed divide-bd overflow-y-auto rounded-md border border-dashed border-bd bg-s2"
      >
        {rows.map(({ item, gone }) => (
          <QueuedItem
            key={item.id}
            item={item}
            gone={gone}
            requests={requests}
            editing={edits[item.id]?.text ?? null}
            setEditing={(text) => setEdit(item, text)}
            {...(onSend ? { onSend } : {})}
          />
        ))}
      </ul>
    </section>
  );
}
