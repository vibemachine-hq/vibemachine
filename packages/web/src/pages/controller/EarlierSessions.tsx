/**
 * Earlier controller sessions above the current one (task VM-96, split from VM-87): a fresh context, a stop or an
 * error ends a session, and the chat would look empty afterwards. "Show earlier session" loads the previous ended
 * session of the project (one per click, newest first) as a read-only transcript, each closed by a centred divider that
 * says why it ended and links its summary (memory `run_summary` tagged `run:<id>`). Task VM-77: a Fresh context in
 * this view (`reveal`) shows the session it ended right away, so the conversation goes on in the same view; markers of
 * compactions inside one session are transcript blocks.
 */
import { useQuery } from '@tanstack/react-query';
import type { Memory, Project, Run } from '@vibem/shared';
import { History } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { api } from '../../lib/api.js';

/** Run statuses after which a controller session is over (master `ENDED_RUN_STATUSES`). */
const ENDED: ReadonlySet<string> = new Set(['succeeded', 'failed', 'stopped', 'lost', 'yielded', 'limited']);

/** Why a session ended, for its divider: "Fresh context (by owner)", "Stopped", "Error: …". */
export function sessionEndLabel(run: Pick<Run, 'status' | 'reason'>): string {
  const reason = run.reason?.trim() ?? '';
  const refreshed = /^refreshed\s*(?:\((.*)\))?/i.exec(reason);
  if (refreshed) return refreshed[1] ? `Fresh context (${refreshed[1]})` : 'Fresh context';
  switch (run.status) {
    case 'failed':
      return `Error: ${reason || 'the session failed'}`;
    case 'lost':
      return `Lost: ${reason || 'its node went away'}`;
    case 'limited':
      return `Usage limit${reason ? `: ${reason}` : ''}`;
    case 'stopped':
      return reason && !/^stopped( by owner)?$/i.test(reason) ? `Stopped: ${reason}` : 'Stopped';
    default:
      return reason ? `Ended: ${reason}` : 'Ended';
  }
}

/** The project's ended controller sessions before `currentId`, newest first. */
export function earlierSessions(runs: readonly Run[], currentId: string | null): Run[] {
  // A refreshed session whose stop the node has not confirmed yet is over too (master `refreshPending`).
  const over = (r: Run) => ENDED.has(r.status) || /^refreshed\b/i.test(r.reason ?? '');
  return runs
    .filter((r) => r.id !== currentId && r.mode === 'controller' && over(r) && r.started_at !== null)
    .sort((a, b) => (b.started_at ?? '').localeCompare(a.started_at ?? ''));
}

/**
 * The project's ended controller sessions before `currentId`, newest first (empty while loading or without a project).
 * The chat's hint asks it too (task VM-613): a page with earlier sessions has no "first message" any more.
 */
export function useEarlierSessions(projectId: string | null, currentId: string | null): Run[] {
  const runs = useQuery({
    queryKey: ['runs', 'controller-history', projectId],
    queryFn: async () =>
      (await api.ops.listRuns({ query: { project: projectId!, mode: 'controller', limit: 50 } as never }))
        .items as Run[],
    enabled: projectId !== null,
    staleTime: 30_000,
  });
  return earlierSessions(runs.data ?? [], currentId);
}

const when = (iso: string | null) =>
  iso ? new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short', hourCycle: 'h23' }) : '';

export function EarlierSessions({
  projectId,
  currentId,
  Transcript,
  reveal = null,
}: {
  projectId: string;
  currentId: string | null;
  /** The chat's read-only transcript of one run. */
  Transcript: (p: { run: Run }) => ReactNode;
  /** A session just ended by Fresh context here (task VM-77): shown at once, newest, without a click. */
  reveal?: string | null;
}) {
  const [shown, setShown] = useState(0);
  // The session a click revealed comes into view (the chat otherwise keeps its end pinned while at the bottom).
  const revealed = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (shown > 0) requestAnimationFrame(() => revealed.current?.scrollIntoView({ block: 'start' }));
  }, [shown]);
  const earlier = useEarlierSessions(projectId, currentId);
  const justRefreshed = reveal !== null && earlier[0]?.id === reveal;
  useEffect(() => {
    if (justRefreshed) setShown((n) => Math.max(n, 1));
  }, [justRefreshed]);
  if (earlier.length === 0) return null;
  // Oldest of the shown ones first, so the page reads top to bottom in time.
  const visible = earlier.slice(0, shown).reverse();
  const more = earlier.length - shown;
  return (
    <div className="flex flex-col">
      {more > 0 ? (
        <div className="flex justify-center px-4 pt-3">
          <button
            type="button"
            onClick={() => setShown((n) => n + 1)}
            className="inline-flex items-center gap-1.5 rounded-full border border-bd bg-s2 px-3 py-1 text-[12px] text-tx2 hover:bg-s3 hover:text-tx"
          >
            <History size={13} aria-hidden="true" />
            {`Show earlier session (${more} more)`}
          </button>
        </div>
      ) : null}
      {visible.map((r, i) => (
        <section key={r.id} ref={i === 0 ? revealed : undefined} aria-label={`Earlier session ${when(r.started_at)}`}>
          <Transcript run={r} />
          <SessionDivider run={r} projectId={projectId} />
        </section>
      ))}
    </div>
  );
}

function SessionDivider({ run, projectId }: { run: Run; projectId: string }) {
  const summary = useQuery({
    queryKey: ['memory', projectId, 'run-summary', run.id],
    queryFn: async () =>
      (
        (
          await api.ops.listMemory({
            params: { id: projectId },
            query: { kind: 'run_summary', tag: `run:${run.id.toLowerCase()}`, limit: 1 } as never,
          })
        ).items as Memory[]
      )[0] ?? null,
    staleTime: 60_000,
  });
  const project = useQuery({
    queryKey: ['projects', 'detail', projectId],
    queryFn: () => api.ops.getProject({ params: { id: projectId } }) as Promise<Project>,
    staleTime: 60_000,
  });
  const label = sessionEndLabel(run);
  const error = run.status === 'failed' || run.status === 'lost';
  return (
    <div role="separator" aria-label={`Session ended: ${label}`} className="flex items-center gap-3 px-4 py-3">
      <span className="h-px flex-1 bg-bd" />
      <span className="flex max-w-[80%] min-w-0 flex-wrap items-center justify-center gap-x-2 gap-y-0.5 text-center text-[12px]">
        <span className={`font-semibold break-words ${error ? 'text-red' : 'text-tx2'}`}>{label}</span>
        {/^refreshed\b/i.test(run.reason ?? '') ? (
          <span className="text-tx3">— the next session starts from its summary</span>
        ) : null}
        <span className="text-tx3">{when(run.ended_at)}</span>
        {summary.data && project.data ? (
          <Link
            className="text-ac hover:underline"
            to={`/projects/${project.data.slug}/memory?entry=${summary.data.id}`}
          >
            Summary
          </Link>
        ) : null}
      </span>
      <span className="h-px flex-1 bg-bd" />
    </div>
  );
}
