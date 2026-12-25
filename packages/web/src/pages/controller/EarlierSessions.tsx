/**
 * Earlier controller sessions above the current one (task VM-96, split from VM-87): a fresh context, a stop or an
 * error ends a session, and the chat would look empty afterwards. "Show earlier session" loads the previous ended
 * session of the project (one per click, newest first) as a read-only transcript, each closed by a centred divider that
 * says why it ended and links its summary (memory `run_summary` tagged `run:<id>`). Task VM-77: a Fresh context in
 * this view (`reveal`) shows the session it ended right away, so the conversation goes on in the same view; markers of
 * compactions inside one session are transcript blocks.
 * Task VM-1265: requests an ended session left pending (questions, plans, diffs, …) still wait for the owner — their
 * answer goes into the current session — so they are listed above the current session, and the collapsed row counts
 * them, instead of hiding in a transcript behind "Show earlier session".
 */
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import type { ChatRequest, Memory, Project, Run, UiMode } from '@vibem/shared';
import { History, MessageSquareMore } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { api } from '../../lib/api.js';
import { nextCursor, pageItems, type ListPage } from '../../ui/LoadOlder.js';
import { plainTerm, useKitMode } from '../../ui/simple.js';
import { ChatRequestCard, useChatRequests } from '../../transcript/ChatRequestCard.js';
import { fullTime } from '../../ui/format.js';

/** Run statuses after which a controller session is over (master `ENDED_RUN_STATUSES`). */
const ENDED: ReadonlySet<string> = new Set(['succeeded', 'failed', 'stopped', 'lost', 'yielded', 'limited']);

/** Why a session ended, for its divider: "Fresh context (by owner)", "Stopped", "Error: …". */
export function sessionEndLabel(run: Pick<Run, 'status' | 'reason'>, mode: UiMode = 'expert'): string {
  const reason = run.reason?.trim() ?? '';
  const refreshed = /^refreshed\s*(?:\((.*)\))?/i.exec(reason);
  if (refreshed) return refreshed[1] ? `Fresh context (${refreshed[1]})` : 'Fresh context';
  switch (run.status) {
    case 'failed':
      return `Error: ${reason || 'the session failed'}`;
    case 'lost':
      return `Lost: ${reason || `its ${plainTerm('node', mode)} went away`}`;
    case 'limited':
      return `Usage limit${reason ? `: ${reason}` : ''}`;
    case 'stopped':
      return reason && !/^stopped( by owner)?$/i.test(reason) ? `Stopped: ${reason}` : 'Stopped';
    default:
      return reason ? `Ended: ${reason}` : 'Ended';
  }
}

/**
 * The project's ended controller sessions before `currentId`, newest first. `chat` (VM-2117): only one Controller
 * chat's (null = the main chat); undefined = every session.
 */
export function earlierSessions(runs: readonly Run[], currentId: string | null, chat?: string | null): Run[] {
  // A refreshed session whose stop the node has not confirmed yet is over too (master `refreshPending`).
  const over = (r: Run) => ENDED.has(r.status) || /^refreshed\b/i.test(r.reason ?? '');
  const ofChat = (r: Run) => chat === undefined || (r.chat_id ?? null) === chat;
  return runs
    .filter((r) => r.id !== currentId && r.mode === 'controller' && over(r) && r.started_at !== null && ofChat(r))
    .sort((a, b) => (b.started_at ?? '').localeCompare(a.started_at ?? ''));
}

/**
 * Requests of ended sessions that still wait for the owner (VM-1265), oldest first: pending, from a session other than
 * the current one and not shown expanded. With a current session its follow-ups are in its strip already.
 */
export function waitingEarlier(
  requests: readonly ChatRequest[],
  currentId: string | null,
  shownIds: ReadonlySet<string> = new Set(),
): ChatRequest[] {
  return requests.filter(
    (r) =>
      r.state === 'pending' &&
      r.run_id !== currentId &&
      !shownIds.has(r.run_id) &&
      !(currentId !== null && r.kind === 'follow_up'),
  );
}

/**
 * The collapsed row's label: how many sessions are hidden (`50+`: older ones are not loaded yet) and how many requests
 * in them still wait.
 */
export function earlierLabel(hidden: number, waiting: number, simple = false, older = false): string {
  const more = `${hidden}${older ? '+' : ''}`;
  const requests = waiting === 1 ? '1 request waiting' : `${waiting} requests waiting`;
  // Simple mode (VM-2203): the owner sees one conversation, not sessions.
  const what = simple ? 'Show earlier conversation' : 'Show earlier session';
  return waiting > 0 ? `${what} (${more} more · ${requests})` : `${what} (${more} more)`;
}

/**
 * The project's ended controller sessions before `currentId`, newest first (empty while loading or without a project).
 * The chat's hint asks it too (task VM-613): a page with earlier sessions has no "first message" any more.
 */
export function useEarlierSessions(projectId: string | null, currentId: string | null, chat?: string | null) {
  const runs = useInfiniteQuery({
    queryKey: ['runs', 'controller-history', projectId],
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam }) =>
      (await api.ops.listRuns({
        query: {
          project: projectId!,
          mode: 'controller',
          limit: 50,
          ...(pageParam ? { cursor: pageParam } : {}),
        } as never,
      })) as ListPage<Run>,
    getNextPageParam: nextCursor,
    enabled: projectId !== null,
    staleTime: 30_000,
  });
  return { sessions: earlierSessions(pageItems(runs.data), currentId, chat), runs };
}

export function EarlierSessions({
  projectId,
  currentId,
  Transcript,
  reveal = null,
  chat,
}: {
  projectId: string;
  currentId: string | null;
  /** One Controller chat's sessions only (VM-2117; null = the main chat); undefined = all. */
  chat?: string | null | undefined;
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
  const { sessions: earlier, runs } = useEarlierSessions(projectId, currentId, chat);
  // Every loaded session is shown (or none is of this chat): the next click needs older ones (VM-2537).
  const { hasNextPage, isFetching, isFetchNextPageError, fetchNextPage } = runs;
  const wantOlder = earlier.length <= shown && hasNextPage && !isFetching && !isFetchNextPageError;
  useEffect(() => {
    if (wantOlder) void fetchNextPage();
  }, [wantOlder, fetchNextPage]);
  // A controller session's list holds the pending requests of the ended ones (VM-1265); without a current session the
  // newest ended one's list does.
  const requests = useChatRequests(currentId ?? earlier[0]?.id ?? null);
  const justRefreshed = reveal !== null && earlier[0]?.id === reveal;
  useEffect(() => {
    if (justRefreshed) setShown((n) => Math.max(n, 1));
  }, [justRefreshed]);
  if (earlier.length === 0) return null;
  // Oldest of the shown ones first, so the page reads top to bottom in time.
  const simple = useKitMode() === 'simple';
  const visible = earlier.slice(0, shown).reverse();
  const more = earlier.length - shown;
  // Requests of a session shown above sit in its transcript; the others wait here.
  const waiting = waitingEarlier(requests.data ?? [], currentId, new Set(visible.map((r) => r.id)));
  return (
    <div className="flex flex-col">
      {more > 0 ? (
        // Phones: padding around the pill so its 44 px hit area is not clipped by the scrolling chat (VM-1900).
        <div className="flex justify-center px-4 pt-3 max-md:py-2.5">
          <button
            type="button"
            onClick={() => setShown((n) => n + 1)}
            className="inline-flex items-center gap-1.5 rounded-full border border-bd bg-s2 px-3 py-1 text-[12px] text-tx2 hover:bg-s3 hover:text-tx"
          >
            <History size={13} aria-hidden="true" />
            {earlierLabel(more, waiting.length, simple, hasNextPage)}
          </button>
        </div>
      ) : null}
      {visible.map((r, i) => (
        <section
          key={r.id}
          ref={i === 0 ? revealed : undefined}
          aria-label={`Earlier session ${fullTime(r.started_at)}`}
        >
          <Transcript run={r} />
          <SessionDivider run={r} projectId={projectId} />
        </section>
      ))}
      <WaitingRequests requests={waiting} />
    </div>
  );
}

function WaitingRequests({ requests }: { requests: readonly ChatRequest[] }) {
  if (requests.length === 0) return null;
  const n = requests.length;
  return (
    <section
      data-testid="earlier-requests"
      aria-label="Requests from earlier sessions"
      className="mx-3 mt-3 min-w-0 rounded-md border border-bd bg-s1 px-2 py-2"
    >
      <p className="flex items-start gap-1.5 px-1 text-[12px] text-tx2">
        <MessageSquareMore size={13} className="mt-0.5 shrink-0 text-ac" aria-hidden="true" />
        <span className="min-w-0 [overflow-wrap:anywhere]">
          <span className="font-semibold text-tx">
            {n === 1 ? '1 request from an earlier session waits' : `${n} requests from earlier sessions wait`}
          </span>
          {' — that session ended; your answer goes to the current session (a new one starts if none runs).'}
        </span>
      </p>
      <div className="mt-1 flex flex-col">
        {requests.map((r) => (
          <ChatRequestCard key={r.id} request={r} />
        ))}
      </div>
    </section>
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
  const label = sessionEndLabel(run, useKitMode());
  const error = run.status === 'failed' || run.status === 'lost';
  return (
    <div role="separator" aria-label={`Session ended: ${label}`} className="flex items-center gap-3 px-4 py-3">
      <span className="h-px flex-1 bg-bd" />
      <span className="flex max-w-[80%] min-w-0 flex-wrap items-center justify-center gap-x-2 gap-y-0.5 text-center text-[12px]">
        <span className={`font-semibold break-words ${error ? 'text-red' : 'text-tx2'}`}>{label}</span>
        {/^refreshed\b/i.test(run.reason ?? '') ? (
          <span className="text-tx3">— the next session starts from its summary</span>
        ) : null}
        <span className="text-tx3">{fullTime(run.ended_at)}</span>
        {summary.data && project.data ? (
          <Link
            className="text-blue hover:underline"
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
