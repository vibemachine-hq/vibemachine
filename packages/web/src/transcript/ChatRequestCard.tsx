// Chat requests (task VM-994): a request a controller or chat session sent into its chat, shown inline where it was
// asked. Pending: a small window the owner answers (quick picks, a free answer, Dismiss); afterwards one line with the
// answer. The answer reaches the session as a message (and wakes a sleeping one). Widgets of other kinds (secret,
// questions, apply as owner) render here too as they arrive (VM-995, VM-996, VM-998).
import type { ChatRequest, ChatRequestTextSpec } from '@vibem/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CircleCheck, CircleSlash, MessageSquareMore } from 'lucide-react';
import { useState } from 'react';
import { api, errorMessage } from '../lib/api.js';
import { AREA, Button } from '../pages/controls.js';
import { messageFullTime, messageTime } from '../ui/format.js';
import { Markdown } from './markdown.js';
import type { Block } from './model.js';
import { inputsKey } from './owner.js';

/** Under `runs` so every live run event refreshes it (lib/events.tsx domainsOf). */
export const chatRequestsKey = (runId: string) => ['runs', runId, 'chat-requests'] as const;

export function useChatRequests(runId: string) {
  return useQuery({
    queryKey: chatRequestsKey(runId),
    queryFn: async () => (await api.ops.getRunChatRequests({ params: { id: runId } })).items as ChatRequest[],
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
function senderOf(createdBy: string): string {
  if (createdBy.startsWith('controller:')) return 'the controller';
  if (createdBy.startsWith('run:')) return 'the session';
  return createdBy;
}

export function ChatRequestCard({ request }: { request: ChatRequest }) {
  const spec = request.spec as ChatRequestTextSpec;
  if (request.state !== 'pending') return <ChatRequestDone request={request} title={spec.title} />;
  return <PendingRequest request={request} spec={spec} />;
}

function ChatRequestDone({ request, title }: { request: ChatRequest; title: string }) {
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
      </span>
    </div>
  );
}

function PendingRequest({ request, spec }: { request: ChatRequest; spec: ChatRequestTextSpec }) {
  const qc = useQueryClient();
  const [text, setText] = useState('');
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: chatRequestsKey(request.run_id) });
    void qc.invalidateQueries({ queryKey: inputsKey(request.run_id) });
  };
  const answer = useMutation({
    mutationFn: (value: string) =>
      api.ops.answerChatRequest({ params: { id: request.id }, body: { answer: { text: value } } }),
    onSuccess: refresh,
  });
  const dismiss = useMutation({
    mutationFn: () => api.ops.cancelChatRequest({ params: { id: request.id }, body: {} }),
    onSuccess: refresh,
  });
  const busy = answer.isPending || dismiss.isPending;
  const error = answer.error ?? dismiss.error;
  const titleId = `chat-request-${request.id}`;
  return (
    <section
      data-testid="chat-request"
      data-state="pending"
      aria-labelledby={titleId}
      className="max-w-[72ch] rounded-lg border border-l-[3px] border-ac bg-s1 px-3 py-2.5"
      style={{ background: 'color-mix(in srgb, var(--ac) 6%, var(--s1))' }}
    >
      <p className="flex items-center gap-1.5 text-[11px] text-tx3">
        <MessageSquareMore size={13} className="shrink-0 text-ac" aria-hidden="true" />
        <span>{`Request from ${senderOf(request.created_by)} · `}</span>
        <time dateTime={request.created_at} title={messageFullTime(request.created_at)}>
          {messageTime(request.created_at)}
        </time>
      </p>
      <h3 id={titleId} className="mt-1 text-[14px] font-semibold [overflow-wrap:anywhere] text-tx">
        {spec.title}
      </h3>
      {spec.text ? <Markdown text={spec.text} className="mt-1 text-[13px]" /> : null}
      {spec.options?.length ? (
        <div className="mt-2 flex flex-wrap gap-1.5" role="group" aria-label="Quick answers">
          {spec.options.map((o) => (
            <Button key={o} disabled={busy} onClick={() => answer.mutate(o)}>
              <span className="max-w-[40ch] truncate">{o}</span>
            </Button>
          ))}
        </div>
      ) : null}
      <form
        className="mt-2 flex flex-col gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (text.trim()) answer.mutate(text.trim());
        }}
      >
        <textarea
          aria-label={`Answer: ${spec.title}`}
          className={AREA}
          rows={2}
          maxLength={10_000}
          placeholder={spec.placeholder ?? (spec.options?.length ? 'Or write your own answer…' : 'Your answer…')}
          value={text}
          disabled={busy}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && text.trim()) {
              e.preventDefault();
              answer.mutate(text.trim());
            }
          }}
        />
        <div className="flex flex-wrap items-center gap-2">
          <Button kind="primary" type="submit" disabled={busy || !text.trim()}>
            Send answer
          </Button>
          <Button
            disabled={busy}
            onClick={() => dismiss.mutate()}
            title="Dismiss: the session is told you did not answer"
          >
            Dismiss
          </Button>
          {error ? (
            <span role="alert" className="min-w-0 text-[12px] text-red [overflow-wrap:anywhere]">
              {errorMessage(error)}
            </span>
          ) : null}
        </div>
      </form>
    </section>
  );
}
