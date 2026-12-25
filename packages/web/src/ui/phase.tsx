/**
 * The work cycle phase of a project in `workflow.mode` direct (VM-1787, part 4 of VM-1723): dev, merge and test take
 * turns and never overlap. `GET /projects/:id/next-mode` names the phase (`phase`, absent in parallel mode) and why the
 * next start waits or what it does (`reason`); the project header and the phone status strip show it under the
 * scheduler line.
 */
import { useQuery } from '@tanstack/react-query';
import type { NextModeView } from '@vibem/shared';
import { CircleSlash, PauseCircle, Repeat } from 'lucide-react';
import { api } from '../lib/api.js';

export const nextModeKey = (projectId: string) => ['next-mode', projectId] as const;

export function useNextMode(projectId: string) {
  return useQuery({
    queryKey: nextModeKey(projectId),
    queryFn: () => api.ops.getNextMode({ params: { id: projectId } }) as Promise<NextModeView>,
    refetchInterval: 30_000,
    staleTime: 15_000,
  });
}

export interface PhaseText {
  phase: 'dev' | 'merge' | 'test' | 'idle';
  /** `Dev phase · 1 h 12 min of 4 h`, `Merge phase`, `Test phase`, `Idle`. */
  head: string;
  /** Why the next start waits, or what it does; the reason without its phase prefix. */
  reason: string;
  /** `36 min of 4 h dev phase`, `merge phase`; null when idle (the project header's one status line, VM-2756). */
  short: string | null;
}

/** `35 min`, `1 h`, `1 h 12 min`: a phase lasts hours, seconds would only flicker. */
function minutes(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60_000));
  if (m < 60) return `${m} min`;
  return `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ''}`;
}

/** The phase line's words; null in parallel mode (no `phase`). */
export function phaseText(
  view: Pick<NextModeView, 'phase' | 'reason'> | null | undefined,
  now = Date.now(),
): PhaseText | null {
  const p = view?.phase;
  if (!p) return null;
  const box =
    p.current === 'dev' && p.dev_since ? `${minutes(now - Date.parse(p.dev_since))} of ${p.max_hours} h` : null;
  const since = box ? ` · ${box}` : '';
  const head = p.current === 'idle' ? 'Idle' : `${p.current[0]!.toUpperCase()}${p.current.slice(1)} phase${since}`;
  const reason = view.reason.replace(/^(dev|merge|test) phase: /, '');
  const short = p.current === 'idle' ? null : `${box ? `${box} ` : ''}${p.current} phase`;
  return { phase: p.current, head, reason, short };
}

/** "Dev phase · 1 h 12 min of 4 h: waiting for 1 dev run, then merge and test" — direct mode only. */
export function ProjectPhaseLine({ projectId }: { projectId: string }) {
  const text = phaseText(useNextMode(projectId).data);
  if (!text) return null;
  return (
    <p
      className="flex min-w-0 items-center gap-1.5 text-[12px] text-tx3"
      data-testid="project-phase-line"
      data-phase={text.phase}
      title="Work cycle (direct mode): a dev phase, then a merge phase, then a test phase; they never overlap"
    >
      <Repeat size={13} className="shrink-0" aria-hidden="true" />
      <span className="min-w-0 break-words">
        <span className="font-semibold text-tx2">{text.head}:</span> {text.reason}
      </span>
    </p>
  );
}

/**
 * The review-queue limit (VM-2126, `workflow.max_review_tasks`): "Dev paused: 15 in review, limit 15" while the queue is
 * at it (every workflow mode), else null.
 */
export function reviewQueueText(view: Pick<NextModeView, 'review_queue'> | null | undefined): string | null {
  const q = view?.review_queue;
  if (!q?.full) return null;
  return `Dev paused: ${q.review} in review, limit ${q.limit}`;
}

/** "Dev paused: 15 in review, limit 15 — test runs verify first" while the review queue is full; else nothing. */
export function ReviewQueueLine({ projectId }: { projectId: string }) {
  const text = reviewQueueText(useNextMode(projectId).data);
  if (!text) return null;
  return (
    <p
      className="flex min-w-0 items-center gap-1.5 text-[12px] text-tx3"
      data-testid="project-review-queue-line"
      title="Review queue limit (Settings › Work cycle): dev runs take no new task and test runs start until the queue drops below it"
    >
      <PauseCircle size={13} className="shrink-0 text-yellow" aria-hidden="true" />
      <span className="min-w-0 break-words">
        <span className="font-semibold text-tx2">{text}</span> — test runs verify first
      </span>
    </p>
  );
}

/**
 * The review tasks no test run can take now (VM-2175, `inputs.review_skipped`): "VM-2168 waits for VM-2173 (blocked)",
 * at most `shown` of them and "N more"; null when none is skipped.
 */
export function reviewSkippedText(
  view: Pick<NextModeView, 'inputs'> | null | undefined,
  shown = 3,
): { text: string; all: string } | null {
  const skipped = view?.inputs?.review_skipped ?? [];
  if (!skipped.length) return null;
  const more = skipped.length > shown ? `; ${skipped.length - shown} more` : '';
  return {
    text: `${skipped
      .slice(0, shown)
      .map((s) => s.reason)
      .join('; ')}${more}`,
    all: skipped.map((s) => s.reason).join('\n'),
  };
}

/** "Not tested now: VM-2168 waits for VM-2173 (blocked)" while no test run can take a task in review (VM-2175). */
export function ReviewSkippedLine({ projectId }: { projectId: string }) {
  const text = reviewSkippedText(useNextMode(projectId).data);
  if (!text) return null;
  return (
    <p
      className="flex min-w-0 items-center gap-1.5 text-[12px] text-tx3"
      data-testid="project-review-skipped-line"
      title={`Tasks in review no test run takes now:\n${text.all}`}
    >
      <CircleSlash size={13} className="shrink-0 text-yellow" aria-hidden="true" />
      <span className="min-w-0 break-words">
        <span className="font-semibold text-tx2">Not tested now:</span> {text.text}
      </span>
    </p>
  );
}
