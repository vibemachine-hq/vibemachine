/**
 * Background tasks and wake-ups of a run's session in the UI (task VM-242, VM-157 part 3; data from VM-240's
 * `GET /runs/:id/activity`): the waiting line "waiting · wakes at 18:05 (in 12 min) — reason", the background tasks
 * (description, command, running time, status) and the "Background (n)" button with that list for the controller and
 * chat status bars. The query lives under the `runs` root, so run events refresh it; it also polls while the run is
 * live, since transcript lines are not events.
 */
import { useQuery } from '@tanstack/react-query';
import type { RunActivityView, RunBackgroundTask } from '@vibem/shared';
import { AlarmClock, Layers } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { api } from '../lib/api.js';
import { clock } from './format.js';
import { Pill, type Tone } from './kit.js';
import { useBackCloses } from './backClose.js';

export const runActivityKey = (runId: string) => ['runs', runId, 'activity'] as const;

/** Run states whose session can still be working or waiting. */
const LIVE = new Set(['starting', 'running', 'idle']);

export function useRunActivity(runId: string | null | undefined, status: string | null | undefined) {
  const live = !!runId && !!status && LIVE.has(status);
  return useQuery({
    queryKey: runActivityKey(runId ?? ''),
    queryFn: () => api.ops.getRunActivity({ params: { id: runId! } }) as Promise<RunActivityView>,
    enabled: live,
    refetchInterval: live ? 15_000 : false,
    staleTime: 5_000,
  });
}

export const isOpen = (b: Pick<RunBackgroundTask, 'status'>) => b.status === 'started' || b.status === 'running';

/** `in 12 min`, `in 1h05`, `due now`. */
export function inText(iso: string, now = Date.now()): string {
  const m = Math.round((Date.parse(iso) - now) / 60_000);
  if (m <= 0) return 'due now';
  return m < 60 ? `in ${m} min` : `in ${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}`;
}

/** `45s`, `3m05s`, `1h02m`. */
export function duration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s >= 3600) return `${Math.floor(s / 3600)}h${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m`;
  if (s >= 60) return `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s`;
  return `${s}s`;
}

/** How long a task ran (open: until now). */
export function runningFor(b: Pick<RunBackgroundTask, 'status' | 'started_at' | 'ended_at'>, now = Date.now()): string {
  const end = isOpen(b) ? now : Date.parse(b.ended_at ?? b.started_at);
  return duration((end - Date.parse(b.started_at)) / 1000);
}

export const bgName = (b: Pick<RunBackgroundTask, 'description' | 'command' | 'task_id' | 'id'>) =>
  b.description ?? b.command ?? b.task_id ?? b.id;

/**
 * The waiting line without the reason: `waiting · wakes at 18:05 (in 12 min)`, `waiting · background: Run the gate`;
 * null while the session works (or the activity is unknown).
 */
export function waitingText(a: RunActivityView | undefined, now = Date.now()): string | null {
  if (!a?.waiting) return null;
  const parts = ['waiting'];
  if (a.wake) parts.push(`wakes at ${clock(a.wake.at)} (${inText(a.wake.at, now)})`);
  const open = a.background.filter(isOpen);
  if (open.length) parts.push(`background: ${open.map(bgName).join(', ')}`);
  return parts.join(' · ');
}

/**
 * A finished session kept alive by what it left running (task VM-966): "finished, waiting for 2 leftover background
 * commands (kills at 18:05, in 4 min)", then "finished; leftover background commands killed at 18:05"; null without.
 */
export function leftoverText(a: RunActivityView | undefined, now = Date.now()): string | null {
  const l = a?.leftover;
  if (!l) return null;
  const n = l.commands.length;
  if (l.killed_at) return `finished; leftover background commands killed at ${clock(l.killed_at)}`;
  const what = n ? `${n} leftover background command${n === 1 ? '' : 's'}` : 'the session to exit';
  return `finished, waiting for ${what} (kills at ${clock(l.until)}, ${inText(l.until, now)})`;
}

/** The leftover state (task VM-966) with the commands the stop kills (or killed). */
export function LeftoverLine({ activity, now }: { activity: RunActivityView | undefined; now?: number }) {
  const text = leftoverText(activity, now);
  const commands = activity?.leftover?.commands ?? [];
  if (!text) return null;
  return (
    <div data-testid="run-leftover" className="flex min-w-0 items-start gap-1.5 text-[12px] text-tx2">
      <AlarmClock size={13} className="mt-px shrink-0 text-yellow" aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <p className="break-words">
          <span className="font-semibold text-tx">Finished</span>
          {text.slice('finished'.length)}
        </p>
        {commands.map((c, i) => (
          <code key={i} className="block min-w-0 truncate font-mono text-[11px] text-tx3" title={c}>
            {c}
          </code>
        ))}
      </div>
    </div>
  );
}

const STATUS_TONE: Record<RunBackgroundTask['status'], Tone> = {
  started: 'blue',
  running: 'blue',
  completed: 'green',
  failed: 'red',
  killed: 'gray',
};

/** Re-renders every `ms` so running times and "in N min" move on. */
export function useNow(ms = 15_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), ms);
    return () => window.clearInterval(t);
  }, [ms]);
  return now;
}

/** "Waiting · wakes at 18:05 (in 12 min) — reason" with an alarm clock; nothing while the session works. */
export function WaitingLine({ activity, now }: { activity: RunActivityView | undefined; now?: number }) {
  const text = waitingText(activity, now);
  if (!text || !activity) return null;
  return (
    <p data-testid="run-waiting" className="flex min-w-0 items-start gap-1.5 text-[12px] text-tx2">
      <AlarmClock size={13} className="mt-px shrink-0 text-yellow" aria-hidden="true" />
      <span className="min-w-0 break-words">
        <span className="font-semibold text-tx">Waiting</span>
        {text.slice('waiting'.length)}
        {activity.wake?.reason ? <span className="text-tx3">{` — ${activity.wake.reason}`}</span> : null}
      </span>
    </p>
  );
}

/** The session's background tasks: status, description, command, running time. */
export function BackgroundList({ tasks, now }: { tasks: readonly RunBackgroundTask[]; now?: number }) {
  const t = now ?? Date.now();
  if (tasks.length === 0) return <p className="text-[12px] text-tx3">No background tasks.</p>;
  return (
    <ul className="flex flex-col divide-y divide-bd" aria-label="Background tasks">
      {tasks.map((b) => (
        <li key={b.id} className="flex min-w-0 flex-col gap-0.5 py-1.5 text-[12px]">
          <div className="flex min-w-0 items-center gap-2">
            <Pill tone={STATUS_TONE[b.status]}>
              {b.status === 'failed' && b.exit_code !== null ? `failed · exit ${b.exit_code}` : b.status}
            </Pill>
            <span className="min-w-0 flex-1 truncate text-tx" title={bgName(b)}>
              {bgName(b)}
            </span>
            <span className="shrink-0 font-mono text-[11px] text-tx3" title={`started ${clock(b.started_at)}`}>
              {runningFor(b, t)}
            </span>
          </div>
          {b.description && b.command ? (
            <code className="block min-w-0 truncate font-mono text-[11px] text-tx3" title={b.command}>
              {b.command}
            </code>
          ) : null}
          {!isOpen(b) && b.summary ? <p className="min-w-0 break-words text-tx3">{b.summary}</p> : null}
        </li>
      ))}
    </ul>
  );
}

/**
 * The session's activity in a status bar, one control (task VM-242): while it waits, the wake time ("wakes 18:05") and
 * the number of running background tasks; while it works with background tasks, "Background (n)". Opens a popover
 * with the waiting line and the list (anchored to the nearest positioned ancestor, like the Compact popover). Nothing
 * when the session neither waits nor started background work.
 */
export function ActivityButton({ activity }: { activity: RunActivityView | undefined }) {
  const [open, setOpen] = useState(false);
  useBackCloses(open, () => setOpen(false));
  const root = useRef<HTMLDivElement>(null);
  const now = useNow();
  useEffect(() => {
    if (!open) return;
    const close = (e: Event) => {
      if (e.type === 'keydown' && (e as KeyboardEvent).key !== 'Escape') return;
      if (e.type === 'pointerdown' && root.current?.contains(e.target as Node)) return;
      setOpen(false);
    };
    window.addEventListener('pointerdown', close);
    window.addEventListener('keydown', close);
    return () => {
      window.removeEventListener('pointerdown', close);
      window.removeEventListener('keydown', close);
    };
  }, [open]);
  if (!activity || (!activity.waiting && activity.background.length === 0)) return null;
  const running = activity.background.filter(isOpen).length;
  const waiting = waitingText(activity, now);
  const full = waiting ? `${waiting}${activity.wake?.reason ? ` — ${activity.wake.reason}` : ''}` : null;
  const label = `Background tasks: ${running} running${full ? ` · ${full}` : ''}`;
  return (
    <div ref={root} className="shrink-0">
      <button
        type="button"
        data-testid="session-activity"
        aria-expanded={open}
        aria-label={label}
        title={full ?? 'Background tasks of this session'}
        onClick={() => setOpen(!open)}
        className={`inline-flex h-7 items-center gap-0.5 rounded-md border px-1 text-[11px] hover:bg-s2 max-md:h-9 @xl:gap-1 @xl:px-1.5 ${
          waiting ? 'border-yellow/50 text-yellow' : running ? 'border-blue/50 text-blue' : 'border-bd text-tx2'
        }`}
      >
        {waiting ? (
          <>
            <AlarmClock size={13} aria-hidden="true" />
            <span className="font-mono">
              {activity.wake ? (
                <>
                  <span className="hidden @xl:inline">wakes </span>
                  {clock(activity.wake.at)}
                </>
              ) : (
                'waiting'
              )}
            </span>
            {activity.wake ? (
              <span className="hidden text-tx3 @5xl:inline">{`(${inText(activity.wake.at, now)})`}</span>
            ) : null}
          </>
        ) : (
          <span className="hidden text-[12px] @xl:inline">Background</span>
        )}
        {activity.background.length ? (
          <span className="inline-flex items-center gap-0.5 font-mono">
            <Layers size={12} aria-hidden="true" />
            {waiting ? running : `(${running})`}
          </span>
        ) : null}
      </button>
      {open ? (
        <div
          role="dialog"
          aria-label="Background tasks"
          className="absolute top-full left-2 z-30 mt-1 flex max-h-80 w-96 max-w-[calc(100%-1rem)] flex-col gap-1 overflow-y-auto rounded-lg border border-bd bg-s1 p-3 shadow-xl"
        >
          <WaitingLine activity={activity} now={now} />
          <BackgroundList tasks={activity.background} now={now} />
        </div>
      ) : null}
    </div>
  );
}

/**
 * The waiting state in a status bar (one short chip): "wakes 18:05" or "waiting"; the whole line with the reason is
 * its tooltip and accessible name. Nothing while the session works.
 */
export function WaitingChip({
  activity,
  short = false,
}: {
  activity: RunActivityView | undefined;
  /** Without "(in 23 min)" at any width (table cells, VM-2757). */
  short?: boolean;
}) {
  const now = useNow();
  const text = waitingText(activity, now);
  if (!text || !activity) return null;
  const full = `${text}${activity.wake?.reason ? ` — ${activity.wake.reason}` : ''}`;
  return (
    <span
      data-testid="waiting-chip"
      title={full}
      aria-label={full}
      className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-yellow"
    >
      <AlarmClock size={13} aria-hidden="true" />
      <span className="font-mono text-[11px]">{activity.wake ? `wakes ${clock(activity.wake.at)}` : 'waiting'}</span>
      {activity.wake && !short ? (
        <span className="hidden text-[11px] text-tx3 @xl:inline">{`(${inText(activity.wake.at, now)})`}</span>
      ) : null}
    </span>
  );
}
