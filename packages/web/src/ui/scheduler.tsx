/**
 * Scheduler state in the UI (task 530): the "Scheduler is off" banner with Turn on (Dashboard and project pages) and
 * the line under a project's header that says why a run is active, starts next or waits. Both read `GET /scheduler`;
 * `config.changed` events invalidate it (query root `config`), the poll follows runs starting and ending.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ConfigDocument, SchedulerStatus } from '@vibem/shared';
import { AlertTriangle, CalendarClock, FlaskConical, GitBranch, Palette, PauseCircle } from 'lucide-react';
import { Link } from 'react-router';
import { api, errorMessage } from '../lib/api.js';
import { nodeDownText, runsOnDownNodes, useNodesQuery } from './nodeDown.js';
import { useRunsOverview } from './slots.js';

export const SCHEDULER_KEY = ['config', 'scheduler'] as const;

export function useSchedulerStatus() {
  return useQuery({
    queryKey: SCHEDULER_KEY,
    queryFn: () => api.ops.getSchedulerStatus() as Promise<SchedulerStatus>,
    refetchInterval: 15_000,
    staleTime: 5_000,
  });
}

/** Turns the global switch (`cluster.scheduler`) on or off. */
export function useSetScheduler() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (value: 'on' | 'off') =>
      (await api.ops.patchConfig({ body: { cluster: { scheduler: value } } as never })) as ConfigDocument,
    onSuccess: () => void client.invalidateQueries({ queryKey: ['config'] }),
  });
}

/** True when the switch is off or locked by the environment (not merely "no node" or a test master). */
export function schedulerOff(s: SchedulerStatus | undefined): boolean {
  return !!s && (s.setting === 'off' || s.locked_by !== null);
}

export function SchedulerBanner() {
  const q = useSchedulerStatus();
  const set = useSetScheduler();
  const s = q.data;
  if (!schedulerOff(s)) return null;
  return (
    <div
      role="status"
      className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b px-6 py-2 text-[13px] text-tx max-md:px-3"
      style={{
        background: 'color-mix(in srgb, var(--yellow) 14%, transparent)',
        borderColor: 'color-mix(in srgb, var(--yellow) 45%, transparent)',
      }}
    >
      <PauseCircle size={16} className="shrink-0" style={{ color: 'var(--yellow)' }} aria-hidden="true" />
      <span className="min-w-0 flex-1 break-words">
        <strong className="font-semibold">Scheduler is off</strong>
        <span className="text-tx2">
          {s!.locked_by
            ? ` — locked by the environment (${s!.locked_by}); runs start only manually.`
            : ' — runs start only manually (Run now).'}
        </span>
      </span>
      {s!.locked_by ? null : (
        <button
          type="button"
          disabled={set.isPending}
          onClick={() => set.mutate('on')}
          className="h-7 shrink-0 rounded-md border px-2.5 text-[12px] font-semibold disabled:opacity-50 max-md:h-9"
          style={{ color: 'var(--yellow)', borderColor: 'color-mix(in srgb, var(--yellow) 60%, transparent)' }}
        >
          Turn on
        </button>
      )}
      {set.error ? <span className="w-full text-[12px] text-red">{errorMessage(set.error)}</span> : null}
    </div>
  );
}

/** "Next: dev run starts on the next pass" / "Waiting: the project is paused" under the project header. */
export function ProjectSchedulerLine({ projectId }: { projectId: string }) {
  const q = useSchedulerStatus();
  const runs = useRunsOverview();
  const nodes = useNodesQuery();
  const entry = q.data?.projects.find((p) => p.project_id === projectId);
  if (!entry) return null;
  // A running project whose run's node stopped reporting (VM-683): said in red after the reason.
  const down = runsOnDownNodes(runs.data ?? [], nodes.data ?? [], projectId);
  const downNote = down.length ? (
    <span data-testid="project-node-down" className="text-red">
      {` · ${down.length > 1 ? `${down.length} runs: ` : ''}${[...new Set(down.map((d) => nodeDownText(d.node)))].join(', ')}`}
    </span>
  ) : null;
  const label = STATE_LABEL[entry.state];
  // The side slots (VM-112, task VM-224): research and design runs beside the work run, one line each. An idle slot
  // ("no ready design task") says nothing to act on and is left out (VM-521: two side modes on every project).
  const side = (entry.side ?? [])
    .filter((slot) => slot.state !== 'idle')
    .map((slot) => (
      <p
        key={slot.mode}
        className="flex min-w-0 items-center gap-1.5 text-[12px] text-tx3"
        data-testid="project-side-line"
        data-mode={slot.mode}
      >
        {slot.mode === 'design' ? (
          <Palette size={13} className="shrink-0" aria-hidden="true" />
        ) : (
          <FlaskConical size={13} className="shrink-0" aria-hidden="true" />
        )}
        <span className="min-w-0 break-words">
          <span className={slot.state === 'waiting' ? 'font-semibold text-tx2' : 'text-tx2'}>
            {`${slot.mode[0]!.toUpperCase()}${slot.mode.slice(1)} · ${STATE_LABEL[slot.state].toLowerCase()}:`}
          </span>{' '}
          {slot.reason}
        </span>
      </p>
    ));
  // Lanes and the main stream (VM-184): one line per stream that does not run, with why.
  const streams = (entry.streams ?? [])
    .filter((st) => st.state !== 'running')
    .map((st) => (
      <p
        key={st.stream}
        className="flex min-w-0 items-center gap-1.5 text-[12px] text-tx3"
        data-testid="project-stream-line"
        data-stream={st.stream}
      >
        <GitBranch size={13} className="shrink-0" aria-hidden="true" />
        <span className="min-w-0 break-words">
          <span className={st.state === 'waiting' ? 'font-semibold text-tx2' : 'text-tx2'}>
            {`${st.stream === 'main' ? 'Main stream' : `Lane ${st.stream}`} · ${STATE_LABEL[st.state].toLowerCase()}:`}
          </span>{' '}
          {st.reason}
        </span>
      </p>
    ));
  // Runs cannot start for a reason the owner has to fix (task VM-117): a banner instead of a quiet line.
  if (entry.cannot_start) {
    return (
      <>
        <div
          role="alert"
          data-testid="project-cannot-start"
          className="flex min-w-0 items-start gap-2 rounded-md border border-red/40 bg-red/10 px-3 py-2 text-[12px]"
        >
          <AlertTriangle size={14} className="mt-0.5 shrink-0 text-red" aria-hidden="true" />
          <span className="min-w-0 break-words">
            <span className="font-semibold text-tx">Runs cannot start:</span> {entry.cannot_start.reason}{' '}
            <Link to={`/projects/${entry.slug}/settings`} className="text-blue hover:underline">
              Settings
            </Link>
          </span>
        </div>
        {streams}
        {side}
      </>
    );
  }
  // Waiting only because the scheduler is off: the banner above already says so in the same words (VM-423).
  const banner = schedulerOff(q.data) && entry.state === 'waiting' && entry.reason === q.data!.reason;
  return (
    <>
      {banner && !downNote ? null : (
        <p className="flex min-w-0 items-center gap-1.5 text-[12px] text-tx3" data-testid="project-scheduler-line">
          <CalendarClock size={13} className="shrink-0" aria-hidden="true" />
          <span className="min-w-0 break-words">
            <span className={entry.state === 'waiting' ? 'font-semibold text-tx2' : 'text-tx2'}>{label}:</span>{' '}
            {entry.reason}
            {downNote}
          </span>
        </p>
      )}
      {streams}
      {side}
    </>
  );
}

const STATE_LABEL = { running: 'Running', ready: 'Next', idle: 'Idle', waiting: 'Waiting' } as const;
