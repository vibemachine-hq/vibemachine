// The progress card (task VM-1001): a controller or chat session started something long — a package sync, a node
// update, a manual run — and follows it in its chat. The card shows it live: status, progress, elapsed time and the
// last log lines, with Stop (cancel the job, stop the run), Retry (it ended without success: the job again or a new
// run, and the card follows that) and Open (the Jobs page or the run page). Nobody answers it: the master does with
// the outcome when it ends, and the session gets the finish message.
import {
  durationText,
  type ChatProgressStatus,
  type ChatRequest,
  type ChatRequestProgressAnswer,
  type ChatRequestProgressSpec,
} from '@vibem/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Activity, ExternalLink } from 'lucide-react';
import { Link } from 'react-router';
import { api, errorMessage } from '../lib/api.js';
import { Button } from '../pages/controls.js';
import { useNow } from '../lib/pageClock.js';
import { messageFullTime, messageTime } from '../ui/format.js';
import { Pill, type Tone } from '../ui/kit.js';
import { chatRequestsKey, ChatRequestDone, RequestShell } from './chatRequestParts.js';
import { Markdown } from './markdown.js';

/** Under `runs` so live run events refresh it too; polled while it goes. */
export const progressKey = (request: Pick<ChatRequest, 'id' | 'run_id'>) =>
  ['runs', request.run_id, 'chat-requests', request.id, 'progress'] as const;

const POLL_MS = 2000;

export function statusTone(s: Pick<ChatProgressStatus, 'status' | 'ended' | 'ok'>): Tone {
  if (!s.ended) return s.status === 'queued' ? 'tx2' : 'blue';
  if (s.ok) return 'green';
  return s.status === 'cancelled' || s.status === 'stopped' ? 'gray' : 'red';
}

/** Seconds it has taken so far (or took), from its start (else its creation). */
export function elapsedS(s: Pick<ChatProgressStatus, 'created_at' | 'started_at' | 'ended_at'>, now: number): number {
  const from = Date.parse(s.started_at ?? s.created_at);
  const to = s.ended_at ? Date.parse(s.ended_at) : now;
  return Math.max(0, Math.round((to - from) / 1000));
}

/** A log line's leading machine time (`2026-12-23T01:07:16.314Z`) and the rest; no time = the line as it is. */
export function splitLogLine(line: string): { at: string | null; text: string } {
  const m = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d))\s+(.*)$/s.exec(line);
  return m && !Number.isNaN(Date.parse(m[1]!)) ? { at: m[1]!, text: m[2]! } : { at: null, text: line };
}

/** One log line, its time as on the chat's messages (`01:07:16`, the day in the tooltip; VM-2762). */
function LogLine({ line, last }: { line: string; last: boolean }) {
  const { at, text } = splitLogLine(line);
  return (
    <>
      {at ? (
        <>
          <time dateTime={at} title={messageFullTime(at)}>
            {messageTime(at)}
          </time>
          {'  '}
        </>
      ) : null}
      {last ? text : `${text}\n`}
    </>
  );
}

export function ProgressRequestCard({ request }: { request: ChatRequest }) {
  const spec = request.spec as ChatRequestProgressSpec;
  const title = spec.title ?? `${spec.ref.type === 'job' ? 'Job' : 'Run'} ${spec.ref.id}`;
  if (request.state === 'cancelled' || request.state === 'expired') {
    return <ChatRequestDone request={request} title={title} />;
  }
  return <LiveProgress request={request} spec={spec} title={title} />;
}

function LiveProgress({
  request,
  spec,
  title,
}: {
  request: ChatRequest;
  spec: ChatRequestProgressSpec;
  title: string;
}) {
  const qc = useQueryClient();
  const finished = request.state === 'answered';
  const status = useQuery({
    queryKey: progressKey(request),
    queryFn: async () => (await api.ops.getChatRequestProgress({ params: { id: request.id } })) as ChatProgressStatus,
    refetchInterval: (q) => (finished && q.state.data?.ended ? false : POLL_MS),
  });
  const now = useNow(1000);
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: progressKey(request) });
    void qc.invalidateQueries({ queryKey: chatRequestsKey(request.run_id) });
  };
  const stop = useMutation({
    mutationFn: async (): Promise<void> => {
      if (spec.ref.type === 'job') await api.ops.cancelJob({ params: { id: spec.ref.id } });
      else await api.ops.stopRun({ params: { id: spec.ref.id }, body: {} });
    },
    onSuccess: refresh,
  });
  const retry = useMutation({
    mutationFn: () => api.ops.retryChatRequest({ params: { id: request.id } }),
    onSuccess: refresh,
  });
  const s = status.data;
  const answer = finished ? (request.answer as ChatRequestProgressAnswer | null) : null;
  const busy = stop.isPending || retry.isPending;
  const error = stop.error ?? retry.error ?? status.error;
  return (
    <RequestShell
      request={request}
      title={title}
      state={request.state}
      lead={finished ? 'Watched for' : 'Watching for'}
      icon={<Activity size={13} className="shrink-0" aria-hidden="true" />}
    >
      <p className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-tx2">
        <Pill tone="tx2">{spec.ref.type === 'job' ? 'Job' : 'Run'}</Pill>
        {s ? (
          <>
            <Pill tone={statusTone(s)}>{s.status}</Pill>
            <span className="font-mono" data-testid="progress-elapsed">
              {durationText(elapsedS(s, now))}
            </span>
            {spec.retries ? <span className="text-tx3">{`retried ${spec.retries}×`}</span> : null}
          </>
        ) : status.isPending ? (
          <span className="text-tx3">Loading…</span>
        ) : null}
      </p>
      {spec.what ? <Markdown text={spec.what} className="mt-1 text-[13px]" /> : null}
      {s && s.percent !== null && !s.ended ? (
        <div className="mt-2 flex min-w-0 items-center gap-2">
          <span
            className="h-1.5 w-32 shrink-0 overflow-hidden rounded-full bg-s3"
            role="progressbar"
            aria-label="Progress"
            aria-valuenow={Math.round(s.percent)}
            aria-valuemin={0}
            aria-valuemax={100}
          >
            <span className="block h-full rounded-full bg-ac" style={{ width: `${s.percent}%` }} />
          </span>
          <span className="min-w-0 truncate text-[12px] text-tx2" title={s.message ?? undefined}>
            {s.message ? `${Math.round(s.percent)}% · ${s.message}` : `${Math.round(s.percent)}%`}
          </span>
        </div>
      ) : null}
      {s?.ended && s.error ? <p className="mt-1 text-[12px] text-red [overflow-wrap:anywhere]">{s.error}</p> : null}
      {s?.log.length ? (
        <pre
          aria-label="Last log lines"
          className="mt-2 max-h-[220px] overflow-auto rounded-md border border-bd bg-s2 px-2 py-1 font-mono text-[11.5px] leading-[17px] whitespace-pre-wrap text-tx2 [overflow-wrap:anywhere]"
        >
          {s.log.map((line, i) => (
            <LogLine key={i} line={line} last={i === s.log.length - 1} />
          ))}
        </pre>
      ) : s && !s.ended ? (
        <p className="mt-2 text-[12px] text-tx3">No log lines yet.</p>
      ) : null}
      {answer ? (
        <p className="mt-1.5 text-[12px] text-tx3">{`The session was told: ${request.summary ?? answer.status}`}</p>
      ) : null}
      <div className="mt-2 flex flex-wrap items-center gap-2">
        {s?.can_stop ? (
          <Button kind="danger" disabled={busy} onClick={() => stop.mutate()}>
            Stop
          </Button>
        ) : null}
        {s?.can_retry && finished ? (
          <Button kind="primary" disabled={busy} onClick={() => retry.mutate()}>
            Retry
          </Button>
        ) : null}
        {s ? (
          <Link
            to={s.open_path}
            className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md border border-bd bg-s2 px-3 text-[12px] text-tx hover:bg-s3 max-md:h-11"
          >
            Open <ExternalLink size={12} aria-hidden="true" />
          </Link>
        ) : null}
      </div>
      {error ? (
        <p role="alert" className="mt-1 min-w-0 text-[12px] text-red [overflow-wrap:anywhere]">
          {errorMessage(error)}
        </p>
      ) : null}
    </RequestShell>
  );
}
