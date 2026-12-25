/**
 * Scheduler state in the UI (task 530): the "Scheduler is off" banner with Turn on (Dashboard and project pages) and
 * the line under a project's header that says why a run is active, starts next or waits. Both read `GET /scheduler`;
 * `config.changed`, project and run lifecycle events invalidate it (query root `scheduler`, VM-2050); the poll is the
 * fallback.
 */
import { plainRefusal, reasonWords, refusalText } from './runRefusal.js';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ConfigDocument, SchedulerStatus } from '@vibem/shared';
import {
  AlertTriangle,
  CalendarClock,
  ChevronDown,
  ChevronRight,
  FlaskConical,
  GitBranch,
  Palette,
  PauseCircle,
} from 'lucide-react';
import { useId, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { api, errorMessage } from '../lib/api.js';
import { COLUMN, COLUMN_GUTTER } from './column.js';
import { nodeDownText, runsOnDownNodes, useNodesQuery } from './nodeDown.js';
import { useProjectByRef } from './projects.js';
import { useKitMode } from './simple.js';
import { useRunsOverview } from './slots.js';

export const SCHEDULER_KEY = ['scheduler'] as const;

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
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ['config'] });
      void client.invalidateQueries({ queryKey: SCHEDULER_KEY });
    },
  });
}

/** True when the switch is off or locked by the environment (not merely "no node" or a test master). */
export function schedulerOff(s: SchedulerStatus | undefined): boolean {
  return !!s && (s.setting === 'off' || s.locked_by !== null);
}

/**
 * `projectSlug` (VM-707): on a project's pages the banner waits for the project and stays away from workshops — they
 * are not scheduled (chat and runbooks) and have no Run now.
 */
export function SchedulerBanner({ projectSlug }: { projectSlug?: string } = {}) {
  const q = useSchedulerStatus();
  const set = useSetScheduler();
  const project = useProjectByRef(projectSlug ?? '', projectSlug !== undefined);
  const s = q.data;
  if (!schedulerOff(s)) return null;
  if (projectSlug !== undefined && (!project.data || project.data.kind === 'workshop')) return null;
  return (
    <div
      role="status"
      className={`shrink-0 border-b py-2 text-[13px] text-tx ${COLUMN_GUTTER}`}
      style={{
        background: 'color-mix(in srgb, var(--yellow) 14%, transparent)',
        borderColor: 'color-mix(in srgb, var(--yellow) 45%, transparent)',
      }}
    >
      {/* In the page column: Turn on ends at the content's right edge on wide screens (VM-1264). */}
      <div className={`${COLUMN} flex flex-wrap items-center gap-x-2 gap-y-1`}>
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
        {set.error ? (
          <span role="alert" className="w-full text-[12px] text-red">
            {errorMessage(set.error)}
          </span>
        ) : null}
      </div>
    </div>
  );
}

/** Whether the per-lane and side-slot lines are expanded (VM-737): one choice per browser, not per project. */
export const SCHEDULER_LINES_KEY = 'vm-scheduler-lines-open';

function readLinesOpen(): boolean {
  try {
    return globalThis.localStorage?.getItem(SCHEDULER_LINES_KEY) === '1';
  } catch {
    return false;
  }
}

function writeLinesOpen(open: boolean): void {
  try {
    globalThis.localStorage?.setItem(SCHEDULER_LINES_KEY, open ? '1' : '0');
  } catch {
    // private mode / storage full: the choice lasts this page only
  }
}

type Entry = SchedulerStatus['projects'][number];
type Stream = NonNullable<Entry['streams']>[number];
type Side = NonNullable<Entry['side']>[number];

/**
 * The collapsed summary of the detail lines (VM-737): `4 lanes idle, 1 waiting · design waiting`. Streams are counted
 * by state (waiting first: it wants attention), side slots named one by one; null when there is nothing to fold.
 */
export function schedulerSummary(streams: readonly Stream[], side: readonly Side[]): string | null {
  const parts: string[] = [];
  if (streams.length) {
    const noun = (n: number) =>
      streams.every((st) => st.stream !== 'main') ? (n === 1 ? 'lane' : 'lanes') : n === 1 ? 'stream' : 'streams';
    const counts = (['waiting', 'ready', 'idle'] as const)
      .map((state) => [state, streams.filter((st) => st.state === state).length] as const)
      .filter(([, n]) => n > 0)
      .map(([state, n], i) => `${n}${i === 0 ? ` ${noun(n)}` : ''} ${STATE_LABEL[state].toLowerCase()}`);
    parts.push(counts.join(', '));
  }
  for (const slot of side) parts.push(`${slot.mode} ${STATE_LABEL[slot.state].toLowerCase()}`);
  return parts.length ? parts.join(' · ') : null;
}

/**
 * One detail line (VM-737): a single line with an ellipsis and the full text in its title; a tap (or Enter) wraps it
 * to show everything, another folds it again.
 */
function DetailLine({
  icon,
  head,
  reason,
  waiting,
  testId,
  data,
}: {
  icon: ReactNode;
  head: string;
  reason: string;
  waiting: boolean;
  testId: string;
  data: Record<string, string>;
}) {
  const [wrapped, setWrapped] = useState(false);
  return (
    <p className="flex min-w-0 items-center text-[12px] text-tx3" data-testid={testId} {...data}>
      <button
        type="button"
        title={`${head} ${reason}`}
        aria-expanded={wrapped}
        onClick={() => setWrapped((w) => !w)}
        className="flex min-w-0 flex-1 items-center gap-1.5 text-start"
      >
        {icon}
        <span className={`min-w-0 ${wrapped ? 'break-words' : 'truncate'}`}>
          <span className={waiting ? 'font-semibold text-tx2' : 'text-tx2'}>{head}</span> {reason}
        </span>
      </button>
    </p>
  );
}

/** "Next: dev run starts on the next pass" / "Waiting: the project is paused" under the project header. */
export function ProjectSchedulerLine({
  projectId,
  unfolded = false,
}: {
  projectId: string;
  /** In the header's opened status details (VM-2756): the lane and side-slot lines without a fold of their own. */
  unfolded?: boolean;
}) {
  const q = useSchedulerStatus();
  const runs = useRunsOverview();
  const nodes = useNodesQuery();
  const [linesOpen, setOpen] = useState(readLinesOpen);
  const open = unfolded || linesOpen;
  const detailsId = useId();
  // Simple mode (VM-2198): no lane / side-slot fold, and the Running line names the task instead of the run mode.
  const mode = useKitMode();
  const simple = mode === 'simple';
  const working = simple ? workingTaskId(runs.data ?? [], projectId) : null;
  const task = useQuery({
    queryKey: ['tasks', 'by-id', working],
    queryFn: () => api.ops.getTask({ params: { id: working! } }),
    enabled: working !== null,
    staleTime: 30_000,
  });
  const entry = q.data?.projects.find((p) => p.project_id === projectId);
  if (!entry) return null;
  // A running project whose run's node stopped reporting (VM-683): said in red after the reason.
  const down = runsOnDownNodes(runs.data ?? [], nodes.data ?? [], projectId);
  const downNote = down.length ? (
    <span data-testid="project-node-down" className="text-red">
      {` · ${down.length > 1 ? `${down.length} runs: ` : ''}${[...new Set(down.map((d) => nodeDownText(d.node, mode)))].join(', ')}`}
    </span>
  ) : null;
  const label = STATE_LABEL[entry.state];
  // The side slots (VM-112, task VM-224): research and design runs beside the work run, one line each. An idle slot
  // ("no ready design task") says nothing to act on and is left out (VM-521: two side modes on every project).
  const sideSlots = (entry.side ?? []).filter((slot) => slot.state !== 'idle');
  // Lanes and the main stream (VM-184): one line per stream that does not run, with why.
  const idleStreams = (entry.streams ?? []).filter((st) => st.state !== 'running');
  const side = sideSlots.map((slot) => (
    <DetailLine
      key={slot.mode}
      testId="project-side-line"
      data={{ 'data-mode': slot.mode }}
      icon={
        slot.mode === 'design' ? (
          <Palette size={13} className="shrink-0" aria-hidden="true" />
        ) : (
          <FlaskConical size={13} className="shrink-0" aria-hidden="true" />
        )
      }
      head={`${slot.mode[0]!.toUpperCase()}${slot.mode.slice(1)} · ${STATE_LABEL[slot.state].toLowerCase()}:`}
      reason={slot.reason}
      waiting={slot.state === 'waiting'}
    />
  ));
  const streams = idleStreams.map((st) => (
    <DetailLine
      key={st.stream}
      testId="project-stream-line"
      data={{ 'data-stream': st.stream }}
      icon={<GitBranch size={13} className="shrink-0" aria-hidden="true" />}
      head={`${st.stream === 'main' ? 'Main stream' : `Lane ${st.stream}`} · ${STATE_LABEL[st.state].toLowerCase()}:`}
      reason={st.reason}
      waiting={st.state === 'waiting'}
    />
  ));
  // Folded by default (VM-737): one summary button after the main line; the lines below only when expanded.
  const summary = simple ? null : schedulerSummary(idleStreams, sideSlots);
  const attention = [...idleStreams, ...sideSlots].some((x) => x.state === 'waiting');
  const toggle =
    summary && !unfolded ? (
      <button
        type="button"
        aria-expanded={open}
        aria-controls={detailsId}
        data-testid="project-scheduler-toggle"
        title={open ? 'Hide the lane and side-slot lines' : 'Show the lane and side-slot lines'}
        onClick={() => {
          setOpen(!open);
          writeLinesOpen(!open);
        }}
        className={`inline-flex max-w-full min-w-0 items-center gap-0.5 rounded text-start text-[12px] hover:text-tx max-md:min-h-8 ${
          attention ? 'font-semibold text-tx2' : 'text-tx3'
        }`}
      >
        {open ? (
          <ChevronDown size={13} className="shrink-0" aria-hidden="true" />
        ) : (
          <ChevronRight size={13} className="shrink-0" aria-hidden="true" />
        )}
        <span className="min-w-0 break-words">{summary}</span>
      </button>
    ) : null;
  const details =
    summary && open ? (
      <div id={detailsId} className="flex min-w-0 flex-col" data-testid="project-scheduler-details">
        {streams}
        {side}
      </div>
    ) : null;
  // Runs cannot start for a reason the owner has to fix (task VM-117): a banner instead of a quiet line, never folded.
  if (entry.cannot_start) {
    // In plain words with the page that fixes it (VM-1850); the raw reason stays below for the details.
    const plain = plainRefusal(entry.cannot_start.reason, mode);
    const raw = reasonWords(refusalText(entry.cannot_start.reason, mode), mode);
    return (
      <>
        <div
          role="alert"
          data-testid="project-cannot-start"
          className="flex min-w-0 items-start gap-2 rounded-md border border-red/40 bg-red/10 px-3 py-2 text-[12px]"
        >
          <AlertTriangle size={14} className="mt-0.5 shrink-0 text-red" aria-hidden="true" />
          <span className="flex min-w-0 flex-col gap-0.5 break-words">
            <span>
              <span className="font-semibold text-tx">Runs cannot start:</span>{' '}
              <span data-testid="project-cannot-start-text">{plain ? plain.text : raw}</span>{' '}
              <Link to={plain?.fix?.href ?? `/projects/${entry.slug}/settings`} className="text-blue hover:underline">
                {plain?.fix?.label ?? 'Settings'}
              </Link>
            </span>
            {plain ? <span className="font-mono text-[11px] text-tx3">{raw}</span> : null}
          </span>
        </div>
        {toggle ? <div className="flex min-w-0">{toggle}</div> : null}
        {details}
      </>
    );
  }
  // Waiting only because the scheduler is off: the banner above already says so in the same words (VM-423).
  const banner = schedulerOff(q.data) && entry.state === 'waiting' && entry.reason === q.data!.reason;
  return (
    <>
      {banner && !downNote ? (
        toggle ? (
          <div className="flex min-w-0">{toggle}</div>
        ) : null
      ) : (
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
          <p className="flex min-w-0 items-center gap-1.5 text-[12px] text-tx3" data-testid="project-scheduler-line">
            <CalendarClock size={13} className="shrink-0" aria-hidden="true" />
            <span className="min-w-0 break-words">
              {simple && entry.state === 'running' ? (
                <span data-testid="project-working">
                  <span className="text-tx2">{task.data ? 'Working on' : 'Working'}</span>
                  {task.data ? (
                    <>
                      {' '}
                      <Link
                        to={`/projects/${entry.slug}/board?task=${encodeURIComponent(task.data.key)}`}
                        className="text-tx2 hover:text-tx hover:underline"
                      >
                        <span className="font-mono">{task.data.key}</span> {task.data.title}
                      </Link>
                    </>
                  ) : null}
                </span>
              ) : (
                <>
                  <span className={entry.state === 'waiting' ? 'font-semibold text-tx2' : 'text-tx2'}>{label}:</span>{' '}
                  {reasonWords(entry.reason, mode)}
                </>
              )}
              {downNote}
            </span>
          </p>
          {toggle}
        </div>
      )}
      {details}
    </>
  );
}

const STATE_LABEL = { running: 'Running', ready: 'Next', idle: 'Idle', waiting: 'Waiting' } as const;

/**
 * The task the project's live work run is on (VM-2198, simple mode's Running line): the first task of its running or
 * starting run that has one, work runs (dev, test, merge) first; null without one.
 */
export function workingTaskId(
  runs: readonly { project_id: string | null; status: string; mode: string; task_ids: readonly string[] }[],
  projectId: string,
): string | null {
  const live = runs.filter(
    (r) => r.project_id === projectId && (r.status === 'running' || r.status === 'starting') && r.task_ids.length,
  );
  const work = live.find((r) => r.mode === 'dev' || r.mode === 'test' || r.mode === 'merge') ?? live[0];
  return work?.task_ids[0] ?? null;
}
