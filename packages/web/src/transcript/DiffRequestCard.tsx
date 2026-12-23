// The diff window (task VM-1000): a controller or chat session shows a prepared change — a config value, a prompt, a
// lane order, a pipeline definition — as before/after, unified or side by side, with Apply and Reject (a reason).
// With a prepared owner-only call, Apply makes it with the owner's rights (like an owner action, VM-998); otherwise
// Apply approves and the session makes the change, reporting the result back into this window.
import {
  DIFF_TARGET_LABELS,
  type ChatRequest,
  type ChatRequestDiffAnswer,
  type ChatRequestDiffSpec,
} from '@vibem/shared';
import { GitCompare } from 'lucide-react';
import { useMemo, useState } from 'react';
import { errorMessage } from '../lib/api.js';
import { Button, INPUT, Segmented } from '../pages/controls.js';
import { Pill } from '../ui/kit.js';
import { ChatRequestDone, RequestShell, useRequestActions } from './chatRequestParts.js';
import { lineDiff, type DiffFile, type DiffLine } from './diff.js';
import { Markdown } from './markdown.js';
import { useRequestDraft } from './requestDraft.js';
import { DiffBlocks } from './Transcript.js';

type View = 'unified' | 'side by side';

/** The change as one diff file named after its subject. */
export function diffFileOf(spec: Pick<ChatRequestDiffSpec, 'before' | 'after' | 'subject'>): DiffFile {
  const lines = lineDiff(spec.before, spec.after);
  return {
    path: spec.subject,
    status: spec.before === '' ? 'A' : spec.after === '' ? 'D' : 'M',
    lines,
    add: lines.filter((l) => l.k === 'add').length,
    del: lines.filter((l) => l.k === 'del').length,
  };
}

/** Side-by-side rows: each hunk's removed lines next to its added ones, context on both sides. */
export function sideBySide(lines: readonly DiffLine[]): { left: DiffLine | null; right: DiffLine | null }[] {
  const rows: { left: DiffLine | null; right: DiffLine | null }[] = [];
  let dels: DiffLine[] = [];
  let adds: DiffLine[] = [];
  const flush = () => {
    for (let i = 0; i < Math.max(dels.length, adds.length); i++)
      rows.push({ left: dels[i] ?? null, right: adds[i] ?? null });
    dels = [];
    adds = [];
  };
  for (const l of lines) {
    if (l.k === 'del') dels.push(l);
    else if (l.k === 'add') adds.push(l);
    else {
      flush();
      rows.push({ left: l, right: l });
    }
  }
  flush();
  return rows;
}

export function DiffRequestCard({ request }: { request: ChatRequest }) {
  const spec = request.spec as ChatRequestDiffSpec;
  if (request.state !== 'pending') {
    const answer = request.answer as ChatRequestDiffAnswer | null;
    return (
      <ChatRequestDone request={request} title={spec.title}>
        {answer?.decision === 'failed' && answer.error ? (
          <span className="block text-red [overflow-wrap:anywhere]">{answer.error.message}</span>
        ) : null}
      </ChatRequestDone>
    );
  }
  return <PendingDiff request={request} spec={spec} />;
}

function PendingDiff({ request, spec }: { request: ChatRequest; spec: ChatRequestDiffSpec }) {
  const { answer, busy, error } = useRequestActions(request);
  const [view, setView] = useState<View>('unified');
  const [{ rejecting, reason }, setDraft] = useRequestDraft(request.id, () => ({ rejecting: false, reason: '' }));
  // Focus follows the click on Reject…, not a card that scrolls back into view.
  const [clicked, setClicked] = useState(false);
  const file = useMemo(() => diffFileOf(spec), [spec]);
  const asOwner = !!spec.apply;
  return (
    <RequestShell
      request={request}
      title={spec.title}
      icon={<GitCompare size={13} className="shrink-0 text-ac" aria-hidden="true" />}
    >
      <p className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-tx2">
        <Pill tone="tx2">{DIFF_TARGET_LABELS[spec.target]}</Pill>
        <span className="min-w-0 font-mono [overflow-wrap:anywhere]">{spec.subject}</span>
        {spec.risk !== 'low' ? <Pill tone={spec.risk === 'high' ? 'red' : 'yellow'}>{`${spec.risk} risk`}</Pill> : null}
      </p>
      <p className="mt-0.5 text-[12px] text-tx3">
        {asOwner
          ? `Apply makes ${spec.apply!.method} /api/v1${spec.apply!.path} with your rights; the session gets the result.`
          : 'Apply approves it; the session makes the change and reports the result here.'}
      </p>
      {spec.what ? <Markdown text={spec.what} className="mt-1 text-[13px]" /> : null}
      <div className="mt-2 flex items-center justify-between gap-2">
        <Segmented<View> label="Diff view" value={view} options={['unified', 'side by side']} onChange={setView} />
        <span className="font-mono text-[11px]">
          <span className="text-green">{`+${file.add}`}</span> <span className="text-red">{`−${file.del}`}</span>
        </span>
      </div>
      <div className="mt-1.5 min-w-0">
        {file.lines.length === 0 ? (
          <p className="text-[12px] text-tx3">No change: before and after are the same.</p>
        ) : view === 'unified' ? (
          <DiffBlocks files={[file]} wrap />
        ) : (
          <SideBySide lines={file.lines} />
        )}
      </div>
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
            kind={spec.risk === 'high' ? 'danger' : 'primary'}
            disabled={busy}
            onClick={() => answer.mutate({ decision: 'apply' })}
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

const CELL: Record<DiffLine['k'], string> = {
  add: 'bg-[color-mix(in_srgb,var(--green)_14%,transparent)]',
  del: 'bg-[color-mix(in_srgb,var(--red)_14%,transparent)]',
  ctx: '',
  hunk: 'text-tx3',
};

/** Before on the left, after on the right (stacked on phones). */
function SideBySide({ lines }: { lines: readonly DiffLine[] }) {
  const rows = sideBySide(lines);
  const pane = (side: 'left' | 'right', label: string) => (
    <div className="min-w-0 overflow-hidden rounded-md border border-bd bg-s1" aria-label={label} role="region">
      <p className="border-b border-bd px-2 py-0.5 text-[11px] font-semibold text-tx3">{label}</p>
      <pre className="max-h-[420px] overflow-auto font-mono text-[12px] leading-[18px]">
        {rows.map((r, i) => {
          const l = r[side];
          return (
            <div
              key={i}
              className={`min-h-[18px] px-2 whitespace-pre-wrap [overflow-wrap:anywhere] ${l ? CELL[l.k] : ''}`}
            >
              {l ? (l.k === 'hunk' ? '…' : l.s) : ''}
            </div>
          );
        })}
      </pre>
    </div>
  );
  return (
    <div className="grid min-w-0 grid-cols-2 gap-1.5 max-md:grid-cols-1">
      {pane('left', 'Before')}
      {pane('right', 'After')}
    </div>
  );
}
