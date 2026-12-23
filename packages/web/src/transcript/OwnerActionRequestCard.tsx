// "Apply as owner" (task VM-998): a controller or chat session prepared an owner-only API call. The window shows what
// it changes, why, the risk, a diff preview and the exact call; Apply runs it with the owner's own rights (the master
// replays it through the API with this browser's session), Reject sends a reason. The session gets the result only.
import {
  type ChatRequest,
  type ChatRequestOwnerActionAnswer,
  type ChatRequestOwnerActionSpec,
  type OwnerActionRisk,
} from '@vibem/shared';
import { ShieldAlert } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { errorMessage } from '../lib/api.js';
import { Button, INPUT } from '../pages/controls.js';
import { Pill, type Tone } from '../ui/kit.js';
import { ChatRequestDone, RequestShell, useRequestActions } from './chatRequestParts.js';
import { looksLikeDiff, parseUnified, type DiffFile, type DiffLine } from './diff.js';
import { Markdown } from './markdown.js';
import { useRequestDraft } from './requestDraft.js';
import { DiffBlocks } from './Transcript.js';

const RISK_TONE: Record<OwnerActionRisk, Tone> = { low: 'green', medium: 'yellow', high: 'red' };

/**
 * The diff preview as files: a unified diff as it is; other text line by line (`+`/`-` lines added/removed, the rest
 * context) under the call's path.
 */
export function previewDiff(text: string, path: string): DiffFile[] {
  if (looksLikeDiff(text)) {
    const files = parseUnified(text);
    if (files.length) return files;
  }
  const lines: DiffLine[] = text
    .replace(/\n$/, '')
    .split('\n')
    .map((s) =>
      s.startsWith('+')
        ? { k: 'add', s: s.slice(1) }
        : s.startsWith('-')
          ? { k: 'del', s: s.slice(1) }
          : { k: 'ctx', s },
    );
  return [
    {
      path,
      status: 'M',
      lines,
      add: lines.filter((l) => l.k === 'add').length,
      del: lines.filter((l) => l.k === 'del').length,
    },
  ];
}

export function OwnerActionRequestCard({ request }: { request: ChatRequest }) {
  const spec = request.spec as ChatRequestOwnerActionSpec;
  if (request.state !== 'pending') {
    const answer = request.answer as ChatRequestOwnerActionAnswer | null;
    return (
      <ChatRequestDone request={request} title={spec.title}>
        {answer?.decision === 'failed' && answer.error ? (
          <span className="block text-red [overflow-wrap:anywhere]">{answer.error.message}</span>
        ) : null}
      </ChatRequestDone>
    );
  }
  return <PendingAction request={request} spec={spec} />;
}

function PendingAction({ request, spec }: { request: ChatRequest; spec: ChatRequestOwnerActionSpec }) {
  const { answer, busy, error } = useRequestActions(request);
  const [{ rejecting, reason }, setDraft] = useRequestDraft(request.id, () => ({ rejecting: false, reason: '' }));
  // Focus follows the click on Reject…, not a card that scrolls back into view.
  const [clicked, setClicked] = useState(false);
  const high = spec.risk === 'high';
  return (
    <RequestShell
      request={request}
      title={spec.title}
      icon={<ShieldAlert size={13} className="shrink-0 text-ac" aria-hidden="true" />}
    >
      <p className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-tx2">
        <Pill tone={RISK_TONE[spec.risk]}>{`${spec.risk} risk`}</Pill>
        <span className="text-tx3">Runs with your rights; the session only gets the result.</span>
      </p>
      <Section label="What">
        <Markdown text={spec.what} className="text-[13px]" />
      </Section>
      {spec.why ? (
        <Section label="Why">
          <Markdown text={spec.why} className="text-[13px]" />
        </Section>
      ) : null}
      {spec.diff ? (
        <Section label="Preview">
          <DiffBlocks files={previewDiff(spec.diff, spec.path)} wrap />
        </Section>
      ) : null}
      <details className="mt-2 min-w-0 text-[12px]">
        <summary className="cursor-pointer text-tx2 hover:text-tx max-md:min-h-11 max-md:content-center">
          <span className="font-mono">{`${spec.method} /api/v1${spec.path}`}</span>
        </summary>
        {spec.body !== undefined ? (
          <pre
            aria-label="Request body"
            className="mt-1 max-h-60 overflow-auto rounded-md border border-bd bg-s1 p-2 font-mono text-[12px] whitespace-pre-wrap [overflow-wrap:anywhere]"
          >
            {JSON.stringify(spec.body, null, 2)}
          </pre>
        ) : (
          <p className="mt-1 text-tx3">No body.</p>
        )}
      </details>
      {rejecting ? (
        <form
          className="mt-2 flex min-w-0 flex-wrap items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (reason.trim() && !busy) answer.mutate({ decision: 'reject', reason: reason.trim() });
          }}
        >
          <input
            aria-label="Why reject"
            className={`${INPUT} flex-[1_1_16rem]`}
            maxLength={1000}
            placeholder="Why not? The session gets this."
            value={reason}
            disabled={busy}
            autoFocus={clicked}
            onChange={(e) => {
              const next = e.target.value;
              setDraft((s) => ({ ...s, reason: next }));
            }}
          />
          <Button kind="danger" type="submit" disabled={busy || !reason.trim()}>
            Reject
          </Button>
          <Button disabled={busy} onClick={() => setDraft((s) => ({ ...s, rejecting: false }))}>
            Back
          </Button>
        </form>
      ) : (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <Button
            kind={high ? 'danger' : 'primary'}
            disabled={busy}
            onClick={() => answer.mutate({ decision: 'apply' })}
            title="Make this call with your rights"
          >
            Apply
          </Button>
          <Button
            disabled={busy}
            onClick={() => {
              setClicked(true);
              setDraft((s) => ({ ...s, rejecting: true }));
            }}
          >
            Reject…
          </Button>
        </div>
      )}
      {error ? (
        <p role="alert" className="mt-1 min-w-0 text-[12px] text-red [overflow-wrap:anywhere]">
          {errorMessage(error)}
        </p>
      ) : null}
    </RequestShell>
  );
}

function Section({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="mt-2 min-w-0">
      <p className="text-[11px] font-semibold tracking-wide text-tx3 uppercase">{label}</p>
      <div className="mt-0.5 min-w-0">{children}</div>
    </div>
  );
}
