// Shared parts of the chat request windows (task VM-994, VM-995): the query, the card chrome and the answer/dismiss
// mutations, used by the text window (ChatRequestCard) and the secret window (SecretRequestCard).
import {
  answerNoteOf,
  answerResultsOf,
  CHAT_ANSWER_NOTE_KINDS,
  chatRequestNeedsMe,
  type ChatRequest,
  type PlanItemResult,
} from '@vibem/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CircleAlert, CircleCheck, CircleDashed, CircleSlash, MessageSquareMore } from 'lucide-react';
import { createContext, useContext, type ReactNode } from 'react';
import { api } from '../lib/api.js';
import { messageFullTime, messageTime } from '../ui/format.js';
import type { Block } from './model.js';
import { inputsKey } from './owner.js';
import { dropRequestDraft } from './requestDraft.js';
import { useComposerNote } from './composerNote.js';

/** Under `runs` so every live run event refreshes it (lib/events.tsx domainsOf). */
export const chatRequestsKey = (runId: string) => ['runs', runId, 'chat-requests'] as const;

/** A session's requests (a controller's also lists those still waiting from its earlier sessions); null = none. */
export function useChatRequests(runId: string | null) {
  return useQuery({
    queryKey: chatRequestsKey(runId ?? ''),
    queryFn: async () => (await api.ops.getRunChatRequests({ params: { id: runId! } })).items as ChatRequest[],
    enabled: runId !== null,
  });
}

/** Transcript blocks of a session's requests, at the time each was sent (or `at` says). */
export function chatRequestBlocks(
  items: readonly ChatRequest[],
  at: (request: ChatRequest) => string = (r) => r.created_at,
): Block[] {
  return items.map((request) => ({
    type: 'chat_request' as const,
    key: `chat-request-${request.id}`,
    seq: -1,
    at: at(request),
    request,
  }));
}

/** Who sent it, as the card's caption. */
export function senderOf(createdBy: string): string {
  if (createdBy.startsWith('controller:')) return 'the controller';
  if (createdBy.startsWith('run:')) return 'the session';
  return createdBy;
}

/**
 * Every chat's request list: a follow-up an earlier controller session registered is listed in (and cancelled from)
 * the current session's chat, whose list sits under another run id (VM-1116).
 */
export const isChatRequestsKey = (key: readonly unknown[]) => key[0] === 'runs' && key[2] === 'chat-requests';

/** The composer text that goes with an answer of this kind as the owner's note (task VM-1417), else null. */
export function answerNote(kind: ChatRequest['kind'], composerText: string | undefined): string | null {
  const text = composerText?.trim() ?? '';
  return text && CHAT_ANSWER_NOTE_KINDS.includes(kind) ? text : null;
}

/** The body of `POST /chat-requests/:id/answer`: the kind's answer and the owner's note, if any (task VM-1417). */
export function answerBody(answer: Record<string, unknown>, note: string | null) {
  return { answer, ...(note ? { note } : {}) };
}

export function useAnswerNote(request: Pick<ChatRequest, 'kind'>): string | null {
  return answerNote(request.kind, useComposerNote()?.text);
}

/**
 * Answer (any kind's body) and Dismiss of a pending request; both refresh the chat (every chat listing it). Text typed
 * in the chat's composer goes with an answer as the owner's note and the composer is cleared (task VM-1417).
 */
export function useRequestActions(request: ChatRequest) {
  const qc = useQueryClient();
  const composer = useComposerNote();
  const note = useAnswerNote(request);
  const refresh = () => {
    void qc.invalidateQueries({ predicate: (q) => isChatRequestsKey(q.queryKey) });
    void qc.invalidateQueries({ queryKey: inputsKey(request.run_id) });
  };
  const answer = useMutation({
    mutationFn: async (body: Record<string, unknown>) => {
      const answered = await api.ops.answerChatRequest({ params: { id: request.id }, body: answerBody(body, note) });
      dropRequestDraft(request.id);
      if (note) composer?.clear();
      return answered;
    },
    onSuccess: refresh,
  });
  const dismiss = useMutation({
    mutationFn: () => api.ops.cancelChatRequest({ params: { id: request.id }, body: {} }),
    onSuccess: () => {
      dropRequestDraft(request.id);
      refresh();
    },
  });
  return { answer, dismiss, busy: answer.isPending || dismiss.isPending, error: answer.error ?? dismiss.error };
}

/**
 * True where the list around a request already draws its card (Needs me, VM-2767): the window then has no frame, tint,
 * width limit or time of its own.
 */
export const RequestFrameless = createContext(false);

/**
 * The card's frame: who asks and when, the title, then the kind's body. Orange (frame, tint, icon) only while it waits
 * for the owner's answer; what is only shown (tables, charts, files, watched runs, follow-ups) has the normal border
 * (VM-2762, DESIGN palette rule).
 */
export function RequestShell({
  request,
  title,
  icon,
  state = 'pending',
  lead = 'Request from',
  children,
}: {
  request: ChatRequest;
  title: string;
  icon?: ReactNode;
  /** The words before the sender: a table or chart (VM-1003) is `Shown by`, a follow-up `Follow-up set by`. */
  lead?: string;
  /** A live card that stays open after it was answered (VM-1001 progress) passes its state. */
  state?: ChatRequest['state'];
  children: ReactNode;
}) {
  const titleId = `chat-request-${request.id}`;
  const asks = state === 'pending' && chatRequestNeedsMe(request);
  const frameless = useContext(RequestFrameless);
  return (
    <section
      data-testid="chat-request"
      data-state={state}
      data-kind={request.kind}
      aria-labelledby={titleId}
      data-asks={asks || undefined}
      className={
        frameless
          ? 'min-w-0'
          : `max-w-[72ch] min-w-0 rounded-lg border bg-s1 px-3 py-2.5 ${asks ? 'border-l-[3px] border-ac' : 'border-bd'}`
      }
      style={asks && !frameless ? { background: 'color-mix(in srgb, var(--ac) 6%, var(--s1))' } : undefined}
    >
      <p className="flex items-center gap-1.5 text-[11px] text-tx3">
        <span className={`flex shrink-0 ${asks ? 'text-ac' : ''}`}>
          {icon ?? <MessageSquareMore size={13} aria-hidden="true" />}
        </span>
        <span>{`${lead} ${senderOf(request.created_by)}${frameless ? '' : ' · '}`}</span>
        {frameless ? null : (
          <time dateTime={request.created_at} title={messageFullTime(request.created_at)}>
            {messageTime(request.created_at)}
          </time>
        )}
      </p>
      <h3 id={titleId} className="mt-1 text-[14px] font-semibold [overflow-wrap:anywhere] text-tx">
        {title}
      </h3>
      {children}
      {state === 'pending' ? <NoteHint request={request} /> : null}
    </section>
  );
}

/** A pending window says that the composer's text goes with its answer (task VM-1417). */
function NoteHint({ request }: { request: ChatRequest }) {
  const note = useAnswerNote(request);
  if (!note) return null;
  return (
    <p data-testid="answer-note-hint" className="mt-2 text-[12px] [overflow-wrap:anywhere] text-tx3">
      Your message in the composer goes with this answer as a note:{' '}
      <span className="text-tx2">“{note.length > 120 ? `${note.slice(0, 119)}…` : note}”</span>
    </p>
  );
}

/** A request that is no longer pending: one line with the answer, or why there is none. */
export function ChatRequestDone({
  request,
  title,
  children,
}: {
  request: ChatRequest;
  title: string;
  /** More under the line (a generated key's public key). */
  children?: ReactNode;
}) {
  const answered = request.state === 'answered';
  const Icon = answered ? CircleCheck : CircleSlash;
  return (
    <div
      data-testid="chat-request"
      data-state={request.state}
      className="flex min-w-0 items-start gap-1.5 px-1 text-[12px] text-tx2"
      title={request.resolved_at ? messageFullTime(request.resolved_at) : undefined}
    >
      <Icon size={13} className={`mt-px shrink-0 ${answered ? 'text-green' : 'text-tx3'}`} aria-hidden="true" />
      <span className="min-w-0 [overflow-wrap:anywhere]">
        <span className="font-semibold text-tx">{title}</span>
        {answered ? (
          <span>{` — answered: ${request.summary ?? ''}`}</span>
        ) : (
          <span className="text-tx3">{` — ${request.state}${request.summary ? `: ${request.summary}` : ''}`}</span>
        )}
        {children}
        <AnswerNote answer={request.answer} />
        <AnswerResult request={request} />
        <AnswerDelivery request={request} />
      </span>
    </div>
  );
}

export const RESULT_ICON = {
  applied: <CircleCheck size={12} className="shrink-0 text-green" aria-hidden="true" />,
  failed: <CircleAlert size={12} className="shrink-0 text-red" aria-hidden="true" />,
  skipped: <CircleDashed size={12} className="shrink-0 text-tx3" aria-hidden="true" />,
} as const;

/** A reported result in words: `created HAB-1`, `failed: the milestone is closed`. */
export function resultText(r: PlanItemResult): string {
  const what = r.status === 'applied' ? (r.ref ? `created ${r.ref}` : 'applied') : r.status;
  return r.note ? `${what}: ${r.note}` : what;
}

/** What the session reported it did with the answer (VM-3158); a plan shows it per item, a diff in its summary. */
function AnswerResult({ request }: { request: ChatRequest }) {
  if (request.kind === 'plan' || request.kind === 'diff') return null;
  return answerResultsOf(request.answer).map((r) => (
    <span key={r.item} data-testid="answer-result" className="mt-0.5 flex min-w-0 items-start gap-1.5">
      <span className="mt-0.5">{RESULT_ICON[r.status]}</span>
      <span className={`min-w-0 [overflow-wrap:anywhere] ${r.status === 'failed' ? 'text-red' : 'text-tx2'}`}>
        {resultText(r)}
      </span>
    </span>
  ));
}

/** Where the answer is on its way to who asked (VM-3158): waiting, delivered, read. */
function AnswerDelivery({ request }: { request: ChatRequest }) {
  if (!request.delivery) return null;
  const who = senderOf(request.created_by);
  const time = (iso: string) => (
    <time dateTime={iso} title={messageFullTime(iso)}>
      {messageTime(iso)}
    </time>
  );
  const { delivery, delivered_at, read_at } = request;
  return (
    <span data-testid="answer-delivery" data-delivery={delivery} className="mt-0.5 block text-[11px] text-tx3">
      {delivery === 'waiting' ? (
        `waiting — ${who} gets it as soon as it can take it`
      ) : (
        <>
          {delivered_at ? <>delivered {time(delivered_at)}</> : null}
          {delivery === 'read' ? (
            <>
              {delivered_at ? ' · ' : ''}read by {who}
              {read_at ? <> {time(read_at)}</> : null}
            </>
          ) : null}
        </>
      )}
    </span>
  );
}

/** The owner's note with an answer (task VM-1417), under the answer. */
export function AnswerNote({ answer }: { answer: unknown }) {
  const note = answerNoteOf(answer);
  if (!note) return null;
  return (
    <span data-testid="answer-note" className="mt-0.5 block break-words whitespace-pre-wrap text-tx2">
      <span className="text-tx3">Note: </span>
      {note}
    </span>
  );
}
