// Chat requests (task VM-994): a request a controller or chat session sent into its chat, shown inline where it was
// asked. Pending: a small window the owner answers (quick picks, a free answer, Dismiss); afterwards one line with the
// answer. The answer reaches the session as a message (and wakes a sleeping one). Widgets of other kinds (secret,
// questions, apply as owner) render here too as they arrive (VM-995: SecretRequestCard; VM-996: QuestionsRequestCard,
// FormRequestCard; VM-998: OwnerActionRequestCard; VM-999: PlanRequestCard; VM-1000: DiffRequestCard; VM-1001:
// ProgressRequestCard; VM-1002: FollowUpRequestCard; VM-1003: DataRequestCard for tables and charts; VM-1005: LoginRequestCard; VM-1414: FilesRequestCard).
import type { ChatRequest, ChatRequestTextSpec } from '@vibem/shared';
import { errorMessage } from '../lib/api.js';
import { AREA, Button } from '../pages/controls.js';
import { ChatRequestDone, RequestShell, useRequestActions } from './chatRequestParts.js';
import { Markdown } from './markdown.js';
import { useDropResolved, useRequestDraft } from './requestDraft.js';
import { DataRequestCard } from './DataRequestCard.js';
import { DiffRequestCard } from './DiffRequestCard.js';
import { FilesRequestCard } from './FilesRequestCard.js';
import { FollowUpRequestCard } from './FollowUpRequestCard.js';
import { FormRequestCard } from './FormRequestCard.js';
import { LoginRequestCard } from './LoginRequestCard.js';
import { OwnerActionRequestCard } from './OwnerActionRequestCard.js';
import { PlanRequestCard } from './PlanRequestCard.js';
import { ProgressRequestCard } from './ProgressRequestCard.js';
import { QuestionsRequestCard } from './QuestionsRequestCard.js';
import { SecretRequestCard } from './SecretRequestCard.js';

export { chatRequestBlocks, chatRequestsKey, useChatRequests } from './chatRequestParts.js';

export function ChatRequestCard({ request }: { request: ChatRequest }) {
  useDropResolved(request.id, request.state === 'pending');
  if (request.kind === 'secret') return <SecretRequestCard request={request} />;
  if (request.kind === 'questions') return <QuestionsRequestCard request={request} />;
  if (request.kind === 'form') return <FormRequestCard request={request} />;
  if (request.kind === 'owner_action') return <OwnerActionRequestCard request={request} />;
  if (request.kind === 'plan') return <PlanRequestCard request={request} />;
  if (request.kind === 'diff') return <DiffRequestCard request={request} />;
  if (request.kind === 'progress') return <ProgressRequestCard request={request} />;
  if (request.kind === 'follow_up') return <FollowUpRequestCard request={request} />;
  if (request.kind === 'login') return <LoginRequestCard request={request} />;
  if (request.kind === 'table' || request.kind === 'chart') return <DataRequestCard request={request} />;
  if (request.kind === 'files') return <FilesRequestCard request={request} />;
  const spec = request.spec as ChatRequestTextSpec;
  if (request.state !== 'pending') return <ChatRequestDone request={request} title={spec.title} />;
  return <PendingRequest request={request} spec={spec} />;
}

function PendingRequest({ request, spec }: { request: ChatRequest; spec: ChatRequestTextSpec }) {
  const [{ text }, setState] = useRequestDraft(request.id, () => ({ text: '' }));
  const { answer: answerBody, dismiss, busy, error } = useRequestActions(request);
  const answer = { mutate: (value: string) => answerBody.mutate({ text: value }) };
  return (
    <RequestShell request={request} title={spec.title}>
      {spec.text ? <Markdown text={spec.text} className="mt-1 text-[13px]" /> : null}
      {spec.options?.length ? (
        <div className="mt-2 flex flex-wrap gap-1.5" role="group" aria-label="Quick answers">
          {spec.options.map((o) => (
            // Never wider than the card (VM-1083: a long option stuck out past it on a phone).
            <Button key={o} className="max-w-full" title={o} disabled={busy} onClick={() => answer.mutate(o)}>
              <span className="max-w-[40ch] min-w-0 truncate">{o}</span>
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
          onChange={(e) => {
            const next = e.target.value;
            setState(() => ({ text: next }));
          }}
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
    </RequestShell>
  );
}
