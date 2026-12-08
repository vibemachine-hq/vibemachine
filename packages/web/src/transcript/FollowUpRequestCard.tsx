// The follow-up card (task VM-1002): a controller or chat session asked to be woken when something happens or at a
// time, with an instruction for then. Waiting: the condition, the instruction and Cancel. Fired: what happened and,
// once the session reported it, its result. Cancelled or expired: one line.
import {
  followUpWhenText,
  type ChatRequest,
  type ChatRequestFollowUpAnswer,
  type ChatRequestFollowUpSpec,
  type PlanResultStatus,
} from '@vibem/shared';
import { AlarmClock } from 'lucide-react';
import { errorMessage } from '../lib/api.js';
import { Button } from '../pages/controls.js';
import { fullTime, messageFullTime, messageTime } from '../ui/format.js';
import { Pill, type Tone } from '../ui/kit.js';
import { describeCron } from '../ui/SettingField.js';
import { ChatRequestDone, RequestShell, useRequestActions } from './chatRequestParts.js';
import { Markdown } from './markdown.js';

const RESULT: Record<PlanResultStatus, { label: string; tone: Tone }> = {
  applied: { label: 'done', tone: 'green' },
  failed: { label: 'failed', tone: 'red' },
  skipped: { label: 'skipped', tone: 'gray' },
};

export function FollowUpRequestCard({ request }: { request: ChatRequest }) {
  const spec = request.spec as ChatRequestFollowUpSpec;
  const title = spec.title ?? `Follow-up: ${followUpWhenLabel(spec.when)}`;
  if (request.state === 'cancelled' || request.state === 'expired') {
    return <ChatRequestDone request={request} title={title} />;
  }
  const icon = <AlarmClock size={13} className="shrink-0 text-ac" aria-hidden="true" />;
  if (request.state === 'answered') {
    return (
      <RequestShell request={request} title={title} state="answered" icon={icon}>
        <Fired request={request} spec={spec} />
      </RequestShell>
    );
  }
  return (
    <RequestShell request={request} title={title} state="pending" icon={icon}>
      <Waiting request={request} spec={spec} />
    </RequestShell>
  );
}

/**
 * The condition as the owner reads it (VM-1261): times in the page's one format (`9 Dec 2026, 13:47`, the viewer's
 * zone) and a cron as words (`every Monday at 09:00 (Europe/Kyiv)`, like Automations › Schedules) with its next time.
 * The agent keeps `followUpWhenText` (UTC, the raw expression).
 */
export function followUpWhenLabel(when: ChatRequestFollowUpSpec['when']): string {
  if (when.on === 'time') return `at ${fullTime(when.at)}`;
  if (when.on === 'cron') {
    const words = describeCron(when.cron) ?? `cron ${when.cron}`;
    return `${words}${when.tz ? ` (${when.tz})` : ''}${when.at ? `, next ${fullTime(when.at)}` : ''}`;
  }
  return followUpWhenText(when);
}

function Condition({ spec }: { spec: ChatRequestFollowUpSpec }) {
  return (
    <p className="mt-0.5 min-w-0 text-[12px] text-tx2 [overflow-wrap:anywhere]">
      <span className="text-tx3">When: </span>
      <span data-testid="follow-up-when">{followUpWhenLabel(spec.when)}</span>
    </p>
  );
}

function Instruction({ spec }: { spec: ChatRequestFollowUpSpec }) {
  return (
    <div className="mt-1 min-w-0">
      <p className="text-[11px] tracking-wide text-tx3 uppercase">Then</p>
      <div className="max-h-[160px] overflow-auto">
        <Markdown text={spec.instruction} className="text-[13px]" />
      </div>
    </div>
  );
}

function Waiting({ request, spec }: { request: ChatRequest; spec: ChatRequestFollowUpSpec }) {
  const { dismiss, busy, error } = useRequestActions(request);
  return (
    <>
      <p className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-tx2">
        <Pill tone="blue">waiting</Pill>
        <span className="text-tx3">
          {'stops waiting '}
          <time dateTime={request.expires_at} title={messageFullTime(request.expires_at)}>
            {fullTime(request.expires_at)}
          </time>
        </span>
      </p>
      <Condition spec={spec} />
      <Instruction spec={spec} />
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <Button
          disabled={busy}
          onClick={() => dismiss.mutate()}
          title="Cancel the follow-up: the session is told it will not fire"
        >
          Cancel follow-up
        </Button>
        {error ? (
          <span role="alert" className="min-w-0 text-[12px] text-red [overflow-wrap:anywhere]">
            {errorMessage(error)}
          </span>
        ) : null}
      </div>
    </>
  );
}

function Fired({ request, spec }: { request: ChatRequest; spec: ChatRequestFollowUpSpec }) {
  const answer = request.answer as ChatRequestFollowUpAnswer | null;
  const result = answer?.results?.[0];
  return (
    <>
      <p className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-tx2">
        <Pill tone={answer?.met === false ? 'yellow' : 'teal'}>
          {answer?.met === false ? 'cannot happen' : 'fired'}
        </Pill>
        {answer ? (
          <time dateTime={answer.fired_at} title={messageFullTime(answer.fired_at)} className="text-tx3">
            {messageTime(answer.fired_at)}
          </time>
        ) : null}
      </p>
      <Condition spec={spec} />
      {answer ? (
        <p className="mt-0.5 min-w-0 text-[12px] text-tx2 [overflow-wrap:anywhere]" data-testid="follow-up-note">
          {answer.note}
        </p>
      ) : null}
      <details className="mt-1 min-w-0 text-[12px]">
        <summary className="cursor-pointer text-tx3">Instruction</summary>
        <Instruction spec={spec} />
      </details>
      <p
        className="mt-1.5 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-[12px]"
        data-testid="follow-up-result"
      >
        <span className="text-tx3">Result:</span>
        {result ? (
          <>
            <Pill tone={RESULT[result.status].tone}>{RESULT[result.status].label}</Pill>
            {result.note ? <span className="min-w-0 text-tx [overflow-wrap:anywhere]">{result.note}</span> : null}
          </>
        ) : (
          <span className="text-tx3">not reported yet</span>
        )}
      </p>
    </>
  );
}

/**
 * The chat's waiting follow-ups in one place (VM-1002): a collapsed line with their count above the transcript; open,
 * each with its condition and Cancel — also those an earlier controller session registered, which fire into this one.
 */
export function FollowUpStrip({ requests }: { requests: readonly ChatRequest[] }) {
  const waiting = requests.filter((r) => r.kind === 'follow_up' && r.state === 'pending');
  if (!waiting.length) return null;
  return (
    <details
      data-testid="follow-up-strip"
      className="mx-1 mb-2 min-w-0 rounded-md border border-bd bg-s1 px-2.5 py-1.5"
    >
      <summary className="flex cursor-pointer items-center gap-1.5 text-[12px] text-tx2">
        <AlarmClock size={13} className="shrink-0 text-ac" aria-hidden="true" />
        {waiting.length === 1 ? '1 follow-up waiting' : `${waiting.length} follow-ups waiting`}
      </summary>
      <ul className="mt-1.5 flex flex-col gap-1.5">
        {waiting.map((r) => (
          <StripRow key={r.id} request={r} />
        ))}
      </ul>
    </details>
  );
}

function StripRow({ request }: { request: ChatRequest }) {
  const spec = request.spec as ChatRequestFollowUpSpec;
  const { dismiss, busy, error } = useRequestActions(request);
  return (
    <li className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-[12px]">
      <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
        <span className="font-semibold text-tx">{followUpWhenLabel(spec.when)}</span>
        <span className="text-tx3">{` — ${oneLine(spec.title ?? spec.instruction)}`}</span>
      </span>
      <Button disabled={busy} onClick={() => dismiss.mutate()} title="Cancel the follow-up">
        Cancel
      </Button>
      {error ? (
        <span role="alert" className="w-full text-red [overflow-wrap:anywhere]">
          {errorMessage(error)}
        </span>
      ) : null}
    </li>
  );
}

function oneLine(s: string): string {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > 140 ? `${t.slice(0, 139)}…` : t;
}
