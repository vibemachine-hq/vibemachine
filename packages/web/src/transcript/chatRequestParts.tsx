// Shared parts of the chat request windows (task VM-994, VM-995): the query, the card chrome and the answer/dismiss
// mutations, used by the text window (ChatRequestCard) and the secret window (SecretRequestCard).
import type { ChatRequest } from '@vibem/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CircleCheck, CircleSlash, MessageSquareMore } from 'lucide-react';
import type { ReactNode } from 'react';
import { api } from '../lib/api.js';
import { messageFullTime, messageTime } from '../ui/format.js';
import type { Block } from './model.js';
import { inputsKey } from './owner.js';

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

/** Transcript blocks of a session's requests, at the time each was sent. */
export function chatRequestBlocks(items: readonly ChatRequest[]): Block[] {
  return items.map((request) => ({
    type: 'chat_request' as const,
    key: `chat-request-${request.id}`,
    seq: -1,
    at: request.created_at,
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

/** Answer (any kind's body) and Dismiss of a pending request; both refresh the chat (every chat listing it). */
export function useRequestActions(request: ChatRequest) {
  const qc = useQueryClient();
  const refresh = () => {
    void qc.invalidateQueries({ predicate: (q) => isChatRequestsKey(q.queryKey) });
    void qc.invalidateQueries({ queryKey: inputsKey(request.run_id) });
  };
  const answer = useMutation({
    mutationFn: (body: Record<string, unknown>) =>
      api.ops.answerChatRequest({ params: { id: request.id }, body: { answer: body } }),
    onSuccess: refresh,
  });
  const dismiss = useMutation({
    mutationFn: () => api.ops.cancelChatRequest({ params: { id: request.id }, body: {} }),
    onSuccess: refresh,
  });
  return { answer, dismiss, busy: answer.isPending || dismiss.isPending, error: answer.error ?? dismiss.error };
}

/** The pending window's frame: who asks and when, the title, then the kind's body. */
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
  /** The words before the sender: a table or chart (VM-1003) is `Shown by`. */
  lead?: string;
  /** A live card that stays open after it was answered (VM-1001 progress) passes its state. */
  state?: ChatRequest['state'];
  children: ReactNode;
}) {
  const titleId = `chat-request-${request.id}`;
  return (
    <section
      data-testid="chat-request"
      data-state={state}
      data-kind={request.kind}
      aria-labelledby={titleId}
      className="max-w-[72ch] min-w-0 rounded-lg border border-l-[3px] border-ac bg-s1 px-3 py-2.5"
      style={{ background: 'color-mix(in srgb, var(--ac) 6%, var(--s1))' }}
    >
      <p className="flex items-center gap-1.5 text-[11px] text-tx3">
        {icon ?? <MessageSquareMore size={13} className="shrink-0 text-ac" aria-hidden="true" />}
        <span>{`${lead} ${senderOf(request.created_by)} · `}</span>
        <time dateTime={request.created_at} title={messageFullTime(request.created_at)}>
          {messageTime(request.created_at)}
        </time>
      </p>
      <h3 id={titleId} className="mt-1 text-[14px] font-semibold [overflow-wrap:anywhere] text-tx">
        {title}
      </h3>
      {children}
    </section>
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
      </span>
    </div>
  );
}
