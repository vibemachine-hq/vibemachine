/**
 * Run page (tasks 65, 66): `/projects/:slug/runs/:id` — run header (mode, status, provider/model, node · account,
 * times, usage), Stop (graceful) / Kill for live runs, run tabs Transcript · Details (tasks, commits, branches, usage
 * breakdown, version stamps) and a Steer input for running Claude sessions; tab Live (task 185, `RunLive.tsx`) for
 * active runs: control bar, processes, ports, child containers; tab Log (VM-55, `RunLog.tsx`: the system log, default
 * for failed runs); tab Artifacts (task 377, `RunArtifacts.tsx`).
 */
import { useQueries, useQuery } from '@tanstack/react-query';
import type { MessageAttachment, Node, PermissionsView, Project, Run, RunGitStatus, Task } from '@vibem/shared';
import { useComposerAttachments } from '../../ui/Attachments.js';
import { draftSent, useDraft } from '../../ui/drafts.js';
import { Composer } from '../../ui/Composer.js';
import { ChevronLeft, ChevronRight, Lock, MessageSquare, SquareTerminal } from 'lucide-react';
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { api, ApiError, errorMessage, isNotFound } from '../../lib/api.js';
import { Markdown } from '../../transcript/markdown.js';
import { RunTranscript } from '../../transcript/Transcript.js';
import { ago, clock, fullTime, tokens, usd } from '../../ui/format.js';
import {
  Card,
  CardHeader,
  EmptyState,
  ModePill,
  QueryRefreshError,
  RunPlacePills,
  RunStatusPill,
  StatusPill,
  QueryLoadError,
} from '../../ui/kit.js';
import { Skeleton } from '../../ui/Skeleton.js';
import { taskKey } from '../board/model.js';
import { Segmented } from '../controls.js';
import {
  branchLines,
  canSteer,
  canStop,
  deadlineText,
  LIVE_STATUSES,
  oomRetries,
  oomRetryQuery,
  peakMemoryText,
  runDuration,
  shortRun,
  isFailedLike,
  minutesOver,
  noUsage,
  startFact,
  costText,
  liveTitle,
  taskMergeLines,
} from './model.js';
import { LaneBadge, useLanesById } from '../board/Lanes.js';
import { GlossaryTerm, GlossaryText } from '../../ui/Glossary.js';
import { OomRetryPills } from './OomRetry.js';
import { ContextBar } from './RunContext.js';
import { RunArtifacts, useRunArtifacts } from './RunArtifacts.js';
import { RunLive, useRunLimit } from './RunLive.js';
import { RunLogView, useRunLog } from './RunLog.js';
import { DiagnoseButton } from '../settings/DiagnoseButton.js';
import { GuardHoldBanner } from './GuardHold.js';
import { RunMenu } from './RunPush.js';
import { TestMachinesCard } from '../TestMachinesList.js';
import { FinishingNote, runKey, StopButton, useRunAction } from './RunStop.js';
import { canTakeover, isTakenOver, ReleaseButton, TakeoverBox, TakeoverButton } from './RunTakeover.js';
import { NodeDownPill, RunAccount } from './RunsPage.js';
import { EntityLink } from '../../ui/EntityLink.js';
import { nodeDownText } from '../../ui/nodeDown.js';
import { usePageStatus, useStatusStripOn } from '../../ui/StatusStrip.js';
import { STATUS_ORDER } from '../../ui/status.js';
import { PHONE_QUERY, useMediaQuery } from '../../ui/media.js';
import { BackgroundList, isOpen, LeftoverLine, useRunActivity, WaitingLine } from '../../ui/activity.js';
import { useNow } from '../../lib/pageClock.js';
import { useLiveSearchParams } from '../../ui/searchParams.js';
import { runHref } from '../../ui/projects.js';
import { inOtherProject, OwnProjectRedirect } from '../OwnProject.js';

export { runKey, StopButton } from './RunStop.js';
import { plainTerm, useKitMode } from '../../ui/simple.js';
import { useSimple } from '../../ui/uiMode.js';
import { CiBranchLink } from '../repos/Ci.js';
import { runTabs, runViewParts, splitRunFacts, type RunTab, type RunViewParts } from './model.js';
import { useRunNames } from './runNames.js';

/** The run that retried this one after an OOM kill (task VM-322): looked up only for runs killed for memory. */
function useOomRetry(run: Run | undefined): Run | undefined {
  const killed = run?.status === 'failed' && /^oom\b/i.test(run.reason ?? '');
  const q = useQuery({
    queryKey: ['runs', 'oom-retry', run?.id, run?.ended_at],
    enabled: killed,
    queryFn: async () => (await api.ops.listRuns({ query: oomRetryQuery(run!) as never })).items as Run[],
  });
  return run ? oomRetries(q.data ?? []).get(run.id) : undefined;
}

/** "retry of 01AB…" / "retried as 01CD…": the other run of an OOM retry, as a link. */
function OomRetryLink({ run, retry, base }: { run: Run; retry: Run | undefined; base: string }) {
  const of = run.resources?.limit_source === 'oom_retry' ? run.resources.oom_retry_of : undefined;
  const other = retry?.id ?? of;
  if (!other) return null;
  return (
    <Link to={`${base}/${other}`} className="text-[12px] text-blue hover:underline">
      {retry ? `retried as ${shortRun(other)}` : `retry of ${shortRun(other)}`}
    </Link>
  );
}

export function RunPage({ project, runId }: { project: Project; runId: string }) {
  const [params, setParams] = useLiveSearchParams();
  const raw = params.get('tab');
  // The phone frame's status strip (VM-1626) takes the read-only banner and the node-offline line.
  const inStrip = useStatusStripOn();
  const q = useQuery({
    queryKey: runKey(runId),
    queryFn: async () => (await api.ops.getRun({ params: { id: runId } })) as Run,
    // Tokens, cost and context grow with transcript entries, which refetch nothing (VM-2234).
    refetchInterval: (r) => (r.state.data && LIVE_STATUSES.has(r.state.data.status) ? 10_000 : false),
  });
  // A failed or lost run opens on its system log (VM-55, VM-400): the step it failed at, the error and the hint —
  // unless it has no log steps, then on its transcript, not on an empty log (VM-390).
  const failedLike = !!q.data && isFailedLike(q.data.status);
  const log = useRunLog(runId, failedLike);
  // Simple mode (VM-2201): essentials first; the Log tab is expert only, so a failed run opens on its transcript.
  const mode = useSimple() ? 'simple' : 'expert';
  const parts = runViewParts(mode);
  // A log that could not be read opens too: it says so, with Retry (VM-2628).
  // Fetched, not `isError`: the Log tab's own refetch is pending again, and leaving the tab for it would loop.
  const logFailed = log.isFetched && !log.data;
  const fallback: RunTab =
    mode === 'expert' && failedLike && (logFailed || (log.data?.items.length ?? 0) > 0) ? 'log' : 'transcript';
  // `live` is a tab of active runs only: an ended run's `?tab=live` (an old link) shows the default tab (VM-374).
  const liveTab = raw === 'live' && !!q.data && LIVE_STATUSES.has(q.data.status);
  const tab: RunTab =
    raw === 'details' || raw === 'artifacts' || raw === 'log' || raw === 'transcript' || liveTab
      ? (raw as RunTab)
      : fallback;
  const names = useRunNames();
  // Wide screens (the side column shows, lg) put the read-only banner beside the transcript, not above it (VM-1235):
  // the transcript column keeps its height at 1280×800.
  const wide = useMediaQuery(SIDE_QUERY);
  const phone = useMediaQuery(PHONE_QUERY);
  const artifacts = useRunArtifacts(runId);
  const retry = useOomRetry(q.data);
  const laneId = q.data?.lane_id ?? null;
  const lane = useLanesById(project.id, !!laneId).get(laneId ?? '');
  const back = `/projects/${encodeURIComponent(project.slug)}/runs`;
  if (inOtherProject(project, q.data)) {
    return <OwnProjectRedirect owner={q.data!.project_id} what="This run" hrefOf={(p) => runHref(p, runId)} />;
  }
  // A malformed id in the URL (400 on the params) is as missing as an unknown one.
  const missing = isNotFound(q.error) || (q.error instanceof ApiError && q.error.status === 400);
  if (q.error && (!q.data || missing)) {
    return (
      <EmptyState title={missing ? 'Run not found' : 'Run not loaded'}>
        {/* The title already says "not found"; the body says what is there instead of repeating it (VM-413). */}
        {missing ? (
          <>
            There is no run “<span className="font-mono text-[12px] break-all">{runId}</span>” in {project.name}.
          </>
        ) : (
          <QueryLoadError what="the run" q={q} />
        )}{' '}
        <Link className="text-blue hover:underline" to={back}>
          Runs of {project.name}
        </Link>
      </EmptyState>
    );
  }
  if (!q.data || (failedLike && !raw && !log.isFetched)) return <Skeleton cards={[1, 6]} />;
  const run = q.data;
  const live = LIVE_STATUSES.has(run.status);
  // An active run whose node stopped reporting (VM-608/683, VM-1233): red marks in the header, no pulsing "live".
  const down = names.nodeDown(run);
  // A taken-over run is idle: its terminal opens on the kept worktree (task 490).
  const terminal = parts.terminal && (live || run.status === 'idle') && !!run.node_id && run.runtime !== 'host';
  const takeover = parts.takeover && canTakeover(run);
  const banner = live && !run.takeover && !inStrip ? <ReadOnlyBanner run={run} takeover={takeover} /> : null;
  const session = sessionLink(run, project);
  const menu = parts.manage && live;
  const setTab = (t: RunTab) => {
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (t === fallback) next.delete('tab');
        else next.set('tab', t);
        return next;
      },
      { replace: true },
    );
  };
  return (
    <div className="flex min-w-0 flex-col gap-3 max-md:gap-2">
      <QueryRefreshError what="this run" q={q} />
      <header className="flex flex-col gap-1.5 max-md:gap-1">
        <div className="flex flex-wrap items-center gap-2 max-md:gap-y-1">
          <Link
            to={back}
            aria-label="All runs"
            className="flex size-8 items-center justify-center rounded-md text-tx3 hover:bg-s2 hover:text-tx"
          >
            <ChevronLeft size={16} />
          </Link>
          {run.task_ids[0] ? (
            <RunTaskHeading
              taskId={run.task_ids[0]}
              more={run.task_ids.length - 1}
              run={run}
              board={`/projects/${encodeURIComponent(project.slug)}/board`}
            />
          ) : (
            <h2 className="flex min-w-0 items-baseline gap-2 text-[15px] font-semibold">
              {runHeadingText(run.mode)}
              <RunIdMark id={run.id} />
            </h2>
          )}
          <GlossaryTerm term="run mode">
            <ModePill mode={run.mode} />
          </GlossaryTerm>
          {parts.lane && lane ? <LaneBadge lane={lane} hint /> : null}
          <RunStatusPill status={run.status} />
          {/* Phones: the status strip says it; the pill would push the actions onto a line of their own (VM-2969). */}
          {inStrip ? null : <NodeDownPill node={down} />}
          {run.takeover ? <StatusPill status="takeover" /> : null}
          <RunPlacePills run={run} />
          <OomRetryPills run={run} retry={retry} />
          <OomRetryLink run={run} retry={retry} base={back} />
          {/* The run's actions in one row (task 492): Terminal beside Take over / Stop / Release. */}
          {/* Take over stays in the header on every tab (VM-389); only Stop moves into the Live control bar. Diagnose
              sits in the same right-aligned group (VM-623: two ml-auto spans split the free space between them). */}
          {isFailedLike(run.status) ||
          terminal ||
          session ||
          isTakenOver(run) ||
          takeover ||
          menu ||
          (canStop(run) && tab !== 'live') ? (
            <span className="ml-auto flex flex-wrap items-center gap-2 max-md:ml-0">
              {isFailedLike(run.status) ? <DiagnoseButton subject={{ kind: 'run', id: run.id }} /> : null}
              {/* A chat or controller session continues in its own view (VM-393), not on the run page. */}
              {session ? (
                <Link
                  to={session.to}
                  className="inline-flex h-8 items-center gap-1.5 rounded-md border border-bd bg-s2 px-3 text-[12px] text-tx hover:bg-s3 max-md:h-11"
                >
                  <MessageSquare size={14} aria-hidden="true" />
                  {session.label}
                </Link>
              ) : null}
              {terminal ? (
                <Link
                  to={`/projects/${encodeURIComponent(project.slug)}/workbench/terminal?run=${run.id.toLowerCase()}`}
                  className="inline-flex h-8 items-center gap-1.5 rounded-md border border-bd bg-s2 px-3 text-[12px] text-tx hover:bg-s3 max-md:h-11"
                >
                  <SquareTerminal size={14} aria-hidden="true" />
                  Terminal
                </Link>
              ) : null}
              {isTakenOver(run) ? (
                <ReleaseButton run={run} />
              ) : (
                <>
                  {takeover ? <TakeoverButton run={run} /> : null}
                  {canStop(run) && tab !== 'live' ? <StopButton run={run} /> : null}
                </>
              )}
              {menu ? <RunMenu run={run} /> : null}
            </span>
          ) : null}
        </div>
        <PhoneFacts on={phone} run={run} project={project} names={names} bare={mode === 'simple'}>
          <RunMeta run={run} names={names} mode={mode} />
          {run.started_at ? <TimeBar run={run} project={project} source={parts.limitSource} /> : null}
          {run.started_at ? <ContextBar run={run} project={project} /> : null}
        </PhoneFacts>
        {inStrip ? <RunStatus run={run} down={down} readOnly={live && !run.takeover} /> : null}
        {down && !inStrip ? (
          <p data-testid="run-node-down-text" className="pl-10 text-[12px] break-words text-red max-md:pl-0">
            <GlossaryText>{`${nodeDownText(down, mode)}: nothing new arrives from the agent until the ${plainTerm('node', mode)} reports again`}</GlossaryText>
          </p>
        ) : null}
        <GuardHoldBanner run={run} />
        <FinishingNote run={run} readOnly={!canStop(run)} />
        {run.reason || run.stamps?.soft_stop ? (
          <p data-testid="run-reason" className="pl-10 text-[12px] break-words text-tx2 max-md:pl-0">
            {run.reason ? runReasonText(run) : softStopText(run)}
          </p>
        ) : null}
        <RunActivityBlock run={run} />
      </header>
      {/* Phones (VM-1632): 40 px tabs that stay on screen while the page scrolls. */}
      <div className="max-md:sticky max-md:top-[calc(var(--vm-head,0px)-12px)] max-md:z-[5] max-md:bg-bg max-md:[&_button]:min-h-10">
        <Segmented<RunTab>
          fill
          label="Run view"
          value={tab}
          options={runTabs(mode, live, tab)}
          labels={{
            transcript: 'Transcript',
            live: 'Live',
            log: 'Log',
            // The count as on the project tabs (VM-393): a mono number, no dot.
            artifacts: artifacts.data?.length ? (
              <>
                Artifacts <span className="ml-1 font-mono text-[11px] text-tx3">{artifacts.data.length}</span>
              </>
            ) : (
              'Artifacts'
            ),
            details: 'Details',
          }}
          onChange={setTab}
        />
      </div>
      {tab === 'live' ? (
        <RunLive
          run={run}
          project={project}
          steer={canSteer(run) && !run.takeover ? <SteerBox run={run} down={down} /> : null}
          stop={canStop(run) ? <StopButton run={run} label="Stop…" /> : null}
          offline={!!down}
        />
      ) : tab === 'transcript' ? (
        <div className="grid min-w-0 items-start gap-4 lg:grid-cols-[minmax(0,1fr)_280px]">
          {/* The column the live transcript box fits into (VM-937): the box ends above the composer. */}
          <div data-fit-column className="flex min-w-0 flex-col gap-2">
            {wide ? null : banner}
            <RunTaskStrip run={run} project={project} />
            <PromptRow run={run} />
            <SummaryRow run={run} />
            <RunTranscript
              key={run.id}
              runId={run.id}
              live={live}
              ended={!live && run.status !== 'idle'}
              offline={!!down}
              lean={parts.leanTranscript}
              // A live transcript follows its end inside its own box (VM-399): opening the run never scrolls the run
              // header, its status and Stop / Take over out of view.
              boxed={live}
              fit
              empty={
                isFailedLike(run.status) ? (
                  <FailedEmpty run={run} hasLog={(log.data?.items.length ?? 0) > 0} />
                ) : undefined
              }
            />
            {isTakenOver(run) ? <TakeoverBox run={run} /> : canSteer(run) ? <SteerBox run={run} down={down} /> : null}
          </div>
          <RunSide run={run} project={project} top={wide ? banner : null} parts={parts} />
        </div>
      ) : tab === 'log' ? (
        <RunLogView run={run} />
      ) : tab === 'artifacts' ? (
        <RunArtifacts run={run} project={project} />
      ) : (
        <RunDetails run={run} project={project} />
      )}
    </div>
  );
}

/** The short run id, small and grey behind the heading. */
function RunIdMark({ id }: { id: string }) {
  return (
    <span className="shrink-0 font-mono text-[12px] font-normal text-tx3" title={id}>
      {shortRun(id)}
    </span>
  );
}

const SESSION_MODES: ReadonlySet<Run['mode']> = new Set(['controller', 'chat']);

/** The heading of a run without a task (VM-2743): its mode in words, "Controller session", "Test run". */
export function runHeadingText(mode: Run['mode']): string {
  return `${mode.charAt(0).toUpperCase()}${mode.slice(1)} ${SESSION_MODES.has(mode) ? 'session' : 'run'}`;
}

/**
 * The run's heading (VM-2201, in both modes since VM-2743): what the run works on — the first task's key and title (at
 * most two lines, a link to the task) and "+N more", the short run id after it; the id alone until the task loads or
 * when it is not found.
 */
function RunTaskHeading({
  taskId,
  more,
  run,
  board,
}: {
  taskId: string;
  more: number;
  run: Pick<Run, 'id'>;
  board: string;
}) {
  const q = useQuery({
    queryKey: taskKey(taskId),
    queryFn: () => api.ops.getTask({ params: { id: taskId } }) as Promise<Task>,
    staleTime: 60_000,
  });
  const t = q.data;
  return (
    <h2
      // Phones: beside the back arrow, the pills on the next line.
      className="flex min-w-0 items-baseline gap-2 text-[15px] font-semibold max-md:flex-1 max-md:basis-[calc(100%-3rem)]"
      data-testid="run-task-heading"
    >
      {t ? (
        <Link
          to={`${board}?task=${encodeURIComponent(t.key)}`}
          title={t.title}
          className="line-clamp-2 min-w-0 break-words hover:underline"
        >
          <span className="font-mono text-[13px] text-tx3">{t.key}</span> {t.title}
        </Link>
      ) : null}
      {t && more > 0 ? <span className="shrink-0 text-[12px] font-normal text-tx3">{`+${more} more`}</span> : null}
      <RunIdMark id={run.id} />
    </h2>
  );
}

/**
 * The session's waiting state and background tasks (task VM-242): "Waiting · wakes at 18:05 (in 12 min) — reason" and
 * a collapsible list of its background tasks (open while one runs). Nothing for a session that started none and is
 * not waiting.
 */
function RunActivityBlock({ run }: { run: Run }) {
  const activity = useRunActivity(run.id, run.status).data;
  const now = useNow();
  if (!activity || (!activity.waiting && !activity.leftover && activity.background.length === 0)) return null;
  const running = activity.background.filter(isOpen).length;
  return (
    <div data-testid="run-activity" className="flex min-w-0 flex-col gap-1 pl-10 max-md:pl-0">
      <LeftoverLine activity={activity} now={now} />
      <WaitingLine activity={activity} now={now} />
      {activity.background.length ? (
        <details open={running > 0} className="min-w-0 rounded-md border border-bd bg-s1 px-3 py-1.5">
          <summary className="cursor-pointer text-[12px] text-tx2 select-none max-md:min-h-11 max-md:content-center">
            <span className="font-semibold text-tx">Background tasks</span>
            {` · ${running} running · ${activity.background.length - running} finished`}
          </summary>
          <BackgroundList tasks={activity.background} now={now} />
        </details>
      ) : null}
    </div>
  );
}

/**
 * "Send a note to the running agent" (`POST /runs/:id/steer`; shown as an owner event in the transcript). On desktop it
 * sits right below the transcript's own scrolling box, which ends above it (VM-937), so it never covers rows — on the
 * Transcript tab as below the Live tab's box (task 365). Phones pin it above the bottom nav (VM-623, task 355).
 */
function SteerBox({ run, down }: { run: Run; down: Node | null }) {
  const target = `steer:${run.id}`;
  const [text, setText] = useDraft(target);
  const att = useComposerAttachments(target);
  const steer = useRunAction<{ text: string; attachments?: MessageAttachment[] }>(run, async (body) => {
    const files = att.ids();
    const updated = await api.ops.steerRun({ params: { id: run.id }, body });
    void draftSent(target, { text: body.text, files });
    return updated;
  });
  const send = () => {
    const attachments = att.payload();
    steer.mutate({ text: text.trim(), ...(attachments.length ? { attachments } : {}) });
  };
  return (
    // Phone: the shell's main keeps 76 px for the bottom nav below the sticky box; a page-coloured shadow fills that
    // strip so transcript text never shows between the box and the nav (task 355).
    <Composer
      className="border-t border-bd bg-bg pt-2 pb-1 max-md:sticky max-md:bottom-0 max-md:z-10 max-md:shadow-[0_28px_0_0_var(--bg)]"
      label="Steer"
      running
      value={text}
      onChange={setText}
      onSend={send}
      att={att}
      busy={steer.isPending || !!down}
      accent
      rows={1}
      maxLength={4000}
      placeholder="Send a note to the running agent"
      // Instead of the key hint, never beside it (VM-2743); that a note waits for the next turn says the banner.
      note={down ? 'Write the note now, Send works once the node reports again' : undefined}
      // The run page fits 1280×800 (VM-1235): the hint keeps one line beside the side column.
      oneLineHint
      error={steer.error ? errorMessage(steer.error) : null}
    />
  );
}

/** Labelled run facts under the title (task 382): node, account, model · effort, image, tokens, cost, time, commits. */
/**
 * Phones (VM-1632): the run's facts and time bar fold into one 36 px line — node · model · minutes — so the transcript
 * starts high on the screen; elsewhere they show as they are.
 */
function PhoneFacts({
  on,
  run,
  project,
  names,
  children,
  bare = false,
}: {
  on: boolean;
  run: Run;
  project: Project;
  names: ReturnType<typeof useRunNames>;
  children: ReactNode;
  /** Simple mode (VM-2201): the folded line says only the minutes, no node or model. */
  bare?: boolean;
}) {
  const { limit } = useRunLimit(run, project);
  if (!on) return <>{children}</>;
  const line = bare ? factsLine({ ...run, model: '' }, '', limit) : factsLine(run, names.node(run.node_id), limit);
  return (
    <details data-testid="run-facts" className="group min-w-0">
      <summary className="flex h-9 cursor-pointer list-none items-center gap-1.5 text-[12px] text-tx2 select-none [&::-webkit-details-marker]:hidden">
        <ChevronRight
          size={14}
          className="shrink-0 text-tx3 transition-transform group-open:rotate-90"
          aria-hidden="true"
        />
        <span className="min-w-0 flex-1 truncate font-mono">{line}</span>
      </summary>
      <div className="flex flex-col gap-1.5 pb-1">{children}</div>
    </details>
  );
}

/** The folded facts line of a run on phones (VM-1632): node · model · used / limit min (or the duration). */
export function factsLine(
  run: Pick<Run, 'model' | 'started_at' | 'ended_at' | 'status'>,
  node: string,
  limit: number | null | undefined,
  now = Date.now(),
): string {
  const parts: string[] = [];
  if (node) parts.push(node);
  if (run.model) parts.push(run.model);
  if (run.started_at) {
    const end = run.ended_at && !LIVE_STATUSES.has(run.status) ? Date.parse(run.ended_at) : now;
    const used = Math.max(0, Math.floor((end - Date.parse(run.started_at)) / 60_000));
    parts.push(limit && LIVE_STATUSES.has(run.status) ? `${used} / ${limit} min` : `${used} min`);
  }
  return parts.join(' · ');
}

function RunMeta({
  run,
  names,
  mode = 'expert',
}: {
  run: Run;
  names: ReturnType<typeof useRunNames>;
  /** Simple mode (VM-2201): the time facts, node / account / model / cost behind More, the rest in Details. */
  mode?: 'simple' | 'expert';
}) {
  const dur = runDuration(run);
  const image = run.stamps?.image ?? null;
  const items: { k: string; v: ReactNode; title?: string | undefined }[] = [
    { k: 'node', v: <EntityLink {...names.nodeLink(run.node_id)}>{names.node(run.node_id)}</EntityLink> },
    { k: 'account', v: <RunAccount run={run} names={names} /> },
    { k: 'model', v: `${run.model} · effort ${run.effort}`, title: run.provider },
  ];
  if (image || run.image_digest) {
    const digest = run.image_digest ? `@${run.image_digest.slice(0, 19)}…` : '';
    items.push({
      k: 'image',
      v: `${image ?? ''}${digest}`,
      title: [image, run.image_digest].filter(Boolean).join('\n') || undefined,
    });
  }
  const gpus = runGpusText(run);
  if (gpus) items.push({ k: 'gpu', v: gpus, title: (run.stamps?.gpus ?? []).map((g) => g.path).join(', ') });
  // A run that ended before it started used nothing: no zero tokens line (VM-393).
  if (!noUsage(run) || LIVE_STATUSES.has(run.status)) {
    items.push({
      k: 'tokens',
      v: `in ${tokens(run.usage.input)} · out ${tokens(run.usage.output)} · cache ${tokens(run.usage.cache_read)}`,
    });
  }
  if (run.usage.cost_usd > 0) items.push({ k: 'cost', v: costText(run), title: liveTitle(run) });
  // Peak memory against the limit (task VM-441), once the run ended.
  const peak = peakMemoryText(run);
  if (peak) {
    items.push({
      k: 'peak memory',
      v: peak.replace(/^peak /, ''),
      title: run.resources_used?.oom ? 'Killed for using too much memory' : 'Peak memory of the run and its limit',
    });
  }
  // Never "queued" for a run that ended before it started (VM-391): then it is its creation time.
  const start = startFact(run);
  items.push({ k: start.k, v: `${ago(start.at)}${dur ? ` · ${dur}` : ''}`, title: fullTime(start.at) });
  if (run.ended_at) items.push({ k: 'ended', v: ago(run.ended_at), title: fullTime(run.ended_at) });
  if (run.commits.length) items.push({ k: 'commits', v: String(run.commits.length) });
  const { shown, more } = splitRunFacts(
    items.map((i) => i.k),
    mode,
  );
  const fact = ({ k, v, title }: (typeof items)[number]) => (
    // The image reference fills the rest of the first row from lg and is cut there (the full one in its title):
    // its own row cost the transcript its room at 1280×800 (VM-1235).
    <div key={k} className={`flex min-w-0 items-baseline gap-1.5 ${k === 'image' ? 'lg:flex-[1_1_12rem]' : ''}`}>
      <dt className="text-tx3">{k}</dt>
      <dd className="min-w-0 truncate font-mono text-tx2" title={title}>
        {v}
      </dd>
    </div>
  );
  return (
    <div className="flex min-w-0 flex-wrap items-baseline gap-x-5 gap-y-1 pl-10 max-md:gap-x-4 max-md:pl-0">
      <dl className="flex flex-wrap gap-x-5 gap-y-1 text-[12px] max-md:gap-x-4" aria-label="Run facts">
        {items.filter((i) => shown.includes(i.k)).map(fact)}
      </dl>
      {more.length ? (
        // Simple mode: where and with what it ran, for the curious (the Details tab has everything).
        <details className="group min-w-0 text-[12px] open:basis-full" data-testid="run-facts-more">
          <summary className="inline-flex cursor-pointer list-none items-center gap-1 text-tx2 select-none hover:text-tx max-md:min-h-11 [&::-webkit-details-marker]:hidden">
            <ChevronRight size={12} className="shrink-0 transition-transform group-open:rotate-90" aria-hidden="true" />
            More
          </summary>
          <dl className="mt-1 flex flex-wrap gap-x-5 gap-y-1 max-md:gap-x-4" aria-label="More run facts">
            {items.filter((i) => more.includes(i.k)).map(fact)}
          </dl>
        </details>
      ) : null}
    </div>
  );
}

/**
 * The GPUs a run got (task VM-273, `stamps.gpus`): `gpu0 (nvidia #0), gpu1 (nvidia #1)`; a GPU request not (yet)
 * given says what was asked (`1 nvidia GPU requested`). Null when the run neither asked for nor got one.
 */
export function runGpusText(run: Pick<Run, 'stamps' | 'resources'>): string | null {
  const got = run.stamps?.gpus ?? [];
  if (got.length) {
    return got.map((g) => `${g.label} (${g.vendor}${g.index !== null ? ` #${g.index}` : ''})`).join(', ');
  }
  const req = run.resources?.gpu;
  if (!req) return null;
  const vram = Math.max(req.min_vram_mb ?? 0, req.vram_mb ?? 0);
  return `${req.count} ${req.vendor ? `${req.vendor} ` : ''}GPU${req.count === 1 ? '' : 's'}${vram ? ` ≥ ${vram} MB` : ''} requested`;
}

/** Minutes used against the run's time limit, for live runs with a limit (task 382). */
function TimeBar({ run, project, source: showSource = true }: { run: Run; project: Project; source?: boolean }) {
  const { limit, source: limitSource } = useRunLimit(run, project);
  // Simple mode (VM-2201): no "· config" (where the limit comes from).
  const source = showSource ? limitSource : '';
  if (!LIVE_STATUSES.has(run.status) || !limit || !run.started_at) return null;
  const used = Math.max(0, Math.floor((Date.now() - Date.parse(run.started_at)) / 60_000));
  const pct = Math.min(100, (used / limit) * 100);
  const over = minutesOver(run.started_at, limit);
  const tone = pct >= 90 ? 'var(--red)' : pct >= 75 ? 'var(--yellow)' : 'var(--teal)';
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 pl-10 max-md:pl-0">
      <span
        className="h-1.5 w-48 overflow-hidden rounded-full bg-s3 max-md:flex-1"
        role="meter"
        aria-label="Run time used"
        aria-valuemin={0}
        aria-valuemax={limit}
        aria-valuenow={used}
      >
        <span className="block h-full rounded-full" style={{ width: `${pct}%`, background: tone }} />
      </span>
      <span className="font-mono text-[12px] text-tx2">{`${used} / ${limit} min`}</span>
      {/* Task VM-171: the deadline and where the limit comes from (a later config change applies to the next runs). */}
      {over > 0 ? (
        // Past the deadline (VM-392): say so instead of a past "ends" time.
        <span className="min-w-0 text-[12px] text-red" data-testid="time-over" title={`limit ${limit} min (${source})`}>
          {'over the limit by '}
          <span className="font-mono">{`${over} min`}</span>
          {' (limit '}
          <span className="font-mono">{`${limit} min`}</span>
          {', since '}
          <span className="font-mono">{deadlineText(run.started_at, limit)}</span>
          {source ? `) · ${source}` : ')'}
        </span>
      ) : (
        <span className="min-w-0 text-[12px] text-tx3" title={`limit ${limit} min (${source})`}>
          ends <span className="font-mono text-tx2">{deadlineText(run.started_at, limit)}</span>
          {source ? ` · ${source}` : null}
        </span>
      )}
    </div>
  );
}

/**
 * DESIGN §4 `ReadOnlyBanner`: blue tint + lock, one sentence (VM-2743); Take over is its link when the header offers it
 * (VM-372). A node that is offline is said in the header.
 */
function ReadOnlyBanner({ run, takeover }: { run: Run; takeover: boolean }) {
  return (
    <p
      data-testid="read-only-banner"
      className="flex items-start gap-2 rounded-md border border-blue/30 bg-blue/10 px-3 py-2 text-[12px] text-tx2"
    >
      <Lock size={13} className="mt-0.5 shrink-0 text-blue" aria-hidden="true" />
      <span>
        <b className="font-semibold text-tx">Read only.</b> {readOnlyText(run)}
        {takeover ? (
          <>
            {' '}
            <TakeoverButton run={run} link />
          </>
        ) : null}
      </span>
    </p>
  );
}

/** The read-only banner's words after "Read only.": there is a note field only once the agent can read one. */
export function readOnlyText(run: Run): string {
  return canSteer(run) ? 'A note below reaches the agent at its next turn.' : 'The project loop drives this run.';
}

/** The run's items in the phone status strip (VM-1626): its node offline, read-only. */
function RunStatus({ run, down, readOnly }: { run: Run; down: Node | null; readOnly: boolean }) {
  const mode = useKitMode();
  usePageStatus(`run:${run.id}`, [
    ...(down
      ? [
          {
            key: 'run-node',
            tone: 'red' as const,
            short: `${down.name} offline`,
            text: `${nodeDownText(down, mode)}: nothing new arrives from the agent until the ${plainTerm('node', mode)} reports again`,
            order: STATUS_ORDER.node,
            action: {
              kind: 'link' as const,
              label: `Open ${plainTerm('node', mode)}`,
              to: `/nodes/${encodeURIComponent(down.id)}`,
            },
          },
        ]
      : []),
    ...(readOnly
      ? [
          {
            key: 'run-read-only',
            tone: 'blue' as const,
            short: 'Read only',
            text: `Read only. ${readOnlyText(run)}`,
            order: STATUS_ORDER.readOnly,
          },
        ]
      : []),
  ]);
  return null;
}

/** The run's prompt as the first transcript row: builder blocks and hash (the text itself is not stored). */
/**
 * The run's summary (VM-1925): `vibem summary` or the one VibeMachine generated, kept on the run for dev, test, merge,
 * research and design runs (`GET /runs/:id`). Collapsed to its first line; nothing while the run has none.
 */
export function SummaryRow({ run }: { run: Pick<Run, 'summary'> }) {
  const text = run.summary?.trim();
  if (!text) return null;
  const first = text
    .split('\n')
    .map((l) => l.replace(/^#+\s*|^_|_$/g, '').trim())
    .find(Boolean);
  return (
    <details className="group rounded-md border border-bd bg-s1 text-[12px]">
      <summary className="flex cursor-pointer list-none items-center gap-2 px-3 py-2 max-md:min-h-11">
        <span className="text-tx3 transition-transform group-open:rotate-90" aria-hidden="true">
          ▸
        </span>
        <span className="font-semibold">Summary:</span>
        <span className="min-w-0 flex-1 truncate text-tx2">{first}</span>
      </summary>
      <Markdown text={text} className="border-t border-bd px-3 py-2 text-[13px]" />
    </details>
  );
}

function PromptRow({ run }: { run: Run }) {
  const s = run.stamps;
  if (!s || (!s.prompt_hash && s.prompt_blocks.length === 0)) return null;
  const blocks = s.prompt_blocks;
  return (
    <details className="group rounded-md border border-bd bg-s1 text-[12px]">
      <summary className="flex cursor-pointer list-none items-center gap-2 px-3 py-2 max-md:min-h-11">
        <span className="text-tx3 transition-transform group-open:rotate-90" aria-hidden="true">
          ▸
        </span>
        <span className="font-semibold">Prompt:</span>
        <span className="min-w-0 flex-1 truncate text-tx2">
          {blocks.length ? blocks.map((b) => b.split('@')[0]).join(' + ') : 'assembled by the loop'}
        </span>
        {s.prompt_hash ? (
          <span className="shrink-0 font-mono text-[11px] text-tx3">{s.prompt_hash.slice(0, 12)}</span>
        ) : null}
      </summary>
      {blocks.length ? (
        <ul className="flex flex-wrap gap-1.5 border-t border-bd px-3 py-2">
          {blocks.map((b) => (
            <li key={b} className="rounded bg-s2 px-1.5 font-mono text-[11px] text-tx2">
              {b}
            </li>
          ))}
        </ul>
      ) : null}
    </details>
  );
}

/**
 * Where a chat or controller session continues (VM-393): its chat in Chats, the project's Controller tab. Null for
 * other modes.
 */
export function sessionLink(
  run: Pick<Run, 'id' | 'mode'>,
  project: Pick<Project, 'slug'>,
): { to: string; label: string } | null {
  const base = `/projects/${encodeURIComponent(project.slug)}`;
  if (run.mode === 'chat') return { to: `${base}/chats/${run.id}`, label: 'Open in Chats' };
  if (run.mode === 'controller') return { to: `${base}/controller`, label: 'Open controller' };
  return null;
}

/** The Task card's text when the run links no task, by mode (VM-393): only dev-like runs pick their own work. */
export function noTaskText(mode: Run['mode']): string {
  switch (mode) {
    case 'chat':
      return 'A chat session: it works on what you ask, not on a task.';
    case 'controller':
      return 'The controller session: it manages the board, not one task.';
    case 'test':
      return 'No task verified yet (a test run checks the tasks in review).';
    case 'merge':
      return 'No merge task linked.';
    default:
      return 'No task linked (the agent picked its work).';
  }
}

/**
 * The tasks of a run with several, above the transcript from `md` to `lg` (VM-2207), where the side column with the
 * Tasks card is hidden: key (a link to the board), title and status. One task is the page's heading (VM-2743); phones
 * read the others in "+N more" and on the board.
 */
export function RunTaskStrip({ run, project }: { run: Pick<Run, 'task_ids'>; project: Pick<Project, 'slug'> }) {
  if (run.task_ids.length < 2) return null;
  const board = `/projects/${encodeURIComponent(project.slug)}/board`;
  return (
    <section
      className="flex min-w-0 flex-col rounded-md border border-bd bg-s1 px-2 py-1 max-md:hidden lg:hidden"
      aria-label="Tasks"
      data-testid="run-task-strip"
    >
      <ul className="flex min-w-0 flex-col gap-0.5">
        {run.task_ids.map((id) => (
          <li key={id} className="min-w-0">
            <TaskChip id={id} board={board} />
          </li>
        ))}
      </ul>
    </section>
  );
}

/** Right column of the transcript tab (task 382): linked tasks and the run's branches per repo. */
/** When the run page's side column shows (Tailwind `lg`). */
const SIDE_QUERY = '(min-width: 1024px)';

function RunSide({
  run,
  project,
  top,
  parts = runViewParts('expert'),
}: {
  run: Run;
  project: Project;
  top: ReactNode;
  parts?: RunViewParts;
}) {
  const board = `/projects/${encodeURIComponent(project.slug)}/board`;
  return (
    <aside className="flex min-w-0 flex-col gap-3 max-lg:hidden" aria-label="Run context">
      {top}
      {/* One task is the page's heading already (VM-2743). */}
      {run.task_ids.length === 1 ? null : (
        <Card>
          <CardHeader title={run.task_ids.length > 1 ? 'Tasks' : 'Task'} />
          {run.task_ids.length === 0 ? (
            <p className="px-4 py-3 text-[12px] text-tx3">{noTaskText(run.mode)}</p>
          ) : (
            <ul className="flex flex-col gap-0.5 px-3 py-2">
              {run.task_ids.map((id) => (
                <li key={id}>
                  <TaskChip id={id} board={board} />
                </li>
              ))}
            </ul>
          )}
        </Card>
      )}
      {parts.branches ? <RunBranches run={run} project={project} /> : null}
    </aside>
  );
}

/**
 * The Branches card (task VM-944): per writable repo the run branch, its local commits before the first push and the
 * pushed sha with newer local commits after it. A running run's node is asked through `GET /runs/:id/git` (it freezes
 * the run briefly, so the card polls slowly: the master answers from its last read within 20 s).
 */
function RunBranches({ run, project }: { run: Run; project: Project }) {
  const running = run.status === 'running';
  const q = useQuery({
    queryKey: ['run', run.id, 'git', run.status],
    queryFn: () => api.ops.getRunGit({ params: { id: run.id } }) as Promise<RunGitStatus>,
    refetchInterval: running ? 30_000 : false,
    staleTime: 20_000,
  });
  const lines = q.data ? branchLines(q.data) : [];
  const tone = { ok: 'text-green', warn: 'text-yellow', muted: 'text-tx3' } as const;
  return (
    <Card>
      <CardHeader title="Branches" />
      {q.isPending ? (
        <p className="px-4 py-3 text-[12px] text-tx3">…</p>
      ) : lines.length === 0 ? (
        <p className="px-4 py-3 text-[12px] text-tx3" title={q.data?.error ?? undefined}>
          {q.error ? errorMessage(q.error) : q.data?.error && running ? 'Local commits unknown.' : 'No branch yet.'}
        </p>
      ) : (
        <ul className="flex flex-col gap-2 px-4 py-2.5 text-[12px]" data-testid="run-branches">
          {lines.map((l) => (
            <li key={l.repo} className="flex min-w-0 flex-col gap-0.5">
              <span className="flex min-w-0 items-baseline gap-1.5">
                <span className="shrink-0 text-tx3">{l.repo}</span>
                <span className="min-w-0 truncate font-mono text-tx2" title={l.branch}>
                  {l.branch}
                </span>
                <CiBranchLink project={project} repo={l.repo} branch={l.branch} />
              </span>
              <span className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 text-[11.5px]">
                {l.parts.map((p, i) => (
                  <span
                    key={i}
                    className={`${p.sha ? 'font-mono' : ''} ${p.tone ? tone[p.tone] : 'text-tx2'}`}
                    title={p.sha}
                  >
                    {i > 0 ? <span className="mr-1.5 text-tx3">·</span> : null}
                    {p.text}
                  </span>
                ))}
              </span>
              {l.error ? (
                <span className="min-w-0 truncate text-[11px] text-tx3" title={l.error}>
                  {l.error}
                </span>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      {q.data?.source === 'node' && q.data.at ? (
        <p className="px-4 pb-2 text-[11px] text-tx3" title={fullTime(q.data.at)}>
          {`Read from the session ${ago(q.data.at)}`}
        </p>
      ) : null}
      <TaskMerges run={run} />
    </Card>
  );
}

/**
 * Per-task merges of the run (VM-1648, workflow v2): each task's repo merged into its merge branch on review, with
 * the short sha, the changed path count and when. Nothing for a run that merged no task on review.
 */
function TaskMerges({ run }: { run: Run }) {
  const tasks = useQueries({
    queries: run.task_ids.map((id) => ({
      queryKey: taskKey(id),
      queryFn: () => api.ops.getTask({ params: { id } }) as Promise<Task>,
      staleTime: 60_000,
    })),
  });
  const lines = taskMergeLines(
    run.id,
    tasks.flatMap((q) => (q.data ? [q.data] : [])),
  );
  if (lines.length === 0) return null;
  return (
    <div className="border-t border-bd px-4 py-2.5" data-testid="run-task-merges">
      <p className="mb-1 text-[11px] font-semibold tracking-wide text-tx3 uppercase">Merged per task</p>
      <ul className="flex flex-col gap-1 text-[12px]">
        {lines.map((l) => (
          <li key={`${l.key}:${l.repo}`} className="flex min-w-0 flex-wrap items-baseline gap-x-1.5">
            <span className="font-mono text-tx2">{l.key}</span>
            <span className="text-tx3">{l.repo}</span>
            <span className="text-tx3">→</span>
            <span className="min-w-0 truncate text-tx2">{l.base}</span>
            <span className="font-mono text-green" title={l.sha}>
              {l.sha.slice(0, 7)}
            </span>
            <span className="text-[11.5px] text-tx3" title={fullTime(l.at)}>
              {`${l.paths ? `${l.paths} file${l.paths === 1 ? '' : 's'} · ` : ''}${ago(l.at)}`}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * The run's permissions as fixed at its start (task VM-900): its role, when they were fixed and what differs from the
 * shipped defaults, with the layer that set it; dangerous grants marked.
 */
function RunPermissions({ run }: { run: Run }) {
  const stamp = run.stamps.permissions!;
  const q = useQuery({
    queryKey: ['permissions', 'run', run.id],
    queryFn: () => api.ops.getPermissions({ query: { run: run.id, changed: '1' } }) as Promise<PermissionsView>,
    staleTime: 60_000,
  });
  const role = q.data?.roles[0];
  const changed = role?.entries ?? [];
  return (
    <Card>
      <CardHeader title="Permissions" />
      <dl className="py-2">
        <Row label="Role">{role?.label ?? stamp.role}</Row>
        <Row label="Fixed at start">
          <span title={stamp.at}>{fullTime(stamp.at)}</span>
        </Row>
        <Row label="Changed">
          {q.isPending ? (
            '…'
          ) : q.error ? (
            <span className="-mx-4 -my-3 block">
              <QueryLoadError what="the permissions" q={q} />
            </span>
          ) : changed.length === 0 ? (
            'Shipped defaults'
          ) : (
            <ul className="flex min-w-0 flex-col gap-0.5">
              {changed.map((e) => (
                <li key={e.capability} className="min-w-0" title={e.label}>
                  <span className={mono}>{e.capability}</span>
                  {` ${e.value}`}
                  <span className="text-tx3">{` · ${e.source}${e.until ? ` until ${fullTime(e.until)}` : ''}`}</span>
                  {e.danger && e.value !== 'deny' ? <span className="ml-1 text-red">dangerous</span> : null}
                </li>
              ))}
            </ul>
          )}
        </Row>
      </dl>
    </Card>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[140px_minmax(0,1fr)] gap-2 px-4 py-1.5 text-[13px] max-md:grid-cols-[136px_minmax(0,1fr)]">
      <dt className="text-tx3">{label}</dt>
      <dd className="min-w-0 break-words text-tx2">{children}</dd>
    </div>
  );
}

const mono = 'font-mono text-[12px]';

/** Names like `ui-testing@dec49f…` in mono, one per line and never broken inside a name (VM-623); cut with a tooltip. */
function NameList({ names }: { names: string[] }) {
  return (
    <span className={`flex min-w-0 flex-col ${mono}`}>
      {names.map((n, i) => (
        <span key={`${n}-${i}`} className="truncate" title={n}>
          {n}
        </span>
      ))}
    </span>
  );
}

/**
 * The run's end reason for people (VM-623): a session ended by Fresh context reads as such instead of the master's
 * `refreshed (by owner)`; other reasons are shown as they are.
 */
/**
 * The empty transcript of a failed or lost run (VM-390, VM-1234): what happened, in the run's own word, and why — the
 * reason the header shows too, so the owner is not sent elsewhere to find it.
 */
export function emptyFailedText(run: Pick<Run, 'status' | 'started_at' | 'reason' | 'mode'>): string {
  const what = run.status === 'lost' ? 'was lost' : 'failed';
  const when = run.started_at ? 'before its agent wrote anything' : 'before the agent started';
  const why = run.reason ? `: ${runReasonText(run).replace(/[.\s]+$/, '')}` : '';
  return `The run ${what} ${when}${why}.`;
}

/** The empty transcript of a failed or lost run; only a log with steps is worth a link (VM-1234: an empty one was a dead end). */
export function FailedEmpty({ run, hasLog }: { run: Run; hasLog: boolean }) {
  return (
    <>
      {emptyFailedText(run)}
      {hasLog ? (
        <>
          {' See the '}
          <Link to="?tab=log" className="text-blue hover:underline">
            Log
          </Link>
          .
        </>
      ) : null}
    </>
  );
}

/**
 * A soft stop (VM-1656): while it runs, when the hard stop comes; once ended, how many commits the run saved —
 * `stopped (guard): 2 commits saved`. Null without one.
 */
export function softStopText(run: Pick<Run, 'status'> & Partial<Pick<Run, 'stamps' | 'commits'>>): string | null {
  const soft = run.stamps?.soft_stop;
  if (!soft) return null;
  if (run.status === 'running' || run.status === 'starting') {
    return `stopping (${soft.kind}) at ${clock(soft.until)}: asked to commit and hand off — ${soft.reason}`;
  }
  const n = run.commits?.length ?? 0;
  const saved = `${n} ${n === 1 ? 'commit' : 'commits'} saved`;
  return run.status === 'stopped' ? `stopped (${soft.kind}): ${saved}` : `ended during a ${soft.kind} stop: ${saved}`;
}

export function runReasonText(
  run: Pick<Run, 'reason' | 'mode'> & Partial<Pick<Run, 'status' | 'stamps' | 'commits'>>,
): string {
  // An ended soft stop (VM-1656): `stopped (guard): 2 commits saved — <reason>`.
  const soft = run.status ? softStopText({ ...run, status: run.status }) : null;
  if (soft && run.status !== 'running' && run.status !== 'starting') return `${soft} — ${run.reason ?? ''}`;
  const reason = run.reason ?? '';
  const m = /^refreshed \((.*)\)$/.exec(reason);
  if (!m) return reason;
  const why = m[1]!.replace(/; the message went to a new session$/, '').replace(/^by /, '');
  const who = run.mode === 'controller' ? 'the controller' : run.mode === 'chat' ? 'the chat' : 'the session';
  return `Ended by Fresh context (${why}) — ${who} continues in a new session`;
}

export function RunDetails({ run, project }: { run: Run; project: Project }) {
  const board = `/projects/${encodeURIComponent(project.slug)}/board`;
  const branches = Object.entries(run.branches ?? {});
  const s = run.stamps;
  const none = noUsage(run);
  const manage = runViewParts(useSimple() ? 'simple' : 'expert').manage;
  return (
    <div className="grid grid-cols-2 gap-3 max-lg:grid-cols-1">
      <Card>
        <CardHeader title="Tasks" right={<span className="font-mono">{run.task_ids.length || ''}</span>} />
        {run.task_ids.length === 0 ? (
          <p className="px-4 py-3 text-[13px] text-tx3">{noTaskText(run.mode)}</p>
        ) : (
          <ul className="flex flex-col gap-0.5 px-3 py-2">
            {run.task_ids.map((id) => (
              <li key={id}>
                <TaskChip id={id} board={board} />
              </li>
            ))}
          </ul>
        )}
        {/* Also here (VM-1648): phones show no Branches card. */}
        <TaskMerges run={run} />
      </Card>
      <Card>
        <CardHeader title="Commits" right={<span className="font-mono">{run.commits.length || ''}</span>} />
        {run.commits.length === 0 ? (
          <p className="px-4 py-3 text-[13px] text-tx3">No commits.</p>
        ) : (
          <ul className="flex flex-col gap-1 px-4 py-3">
            {run.commits.map((c) => (
              <li key={`${c.repo}-${c.sha}`} className="flex min-w-0 items-baseline gap-2 text-[13px]">
                <span className={`shrink-0 text-blue ${mono}`} title={c.sha}>
                  {c.sha.slice(0, 7)}
                </span>
                <span className="shrink-0 font-mono text-[11px] text-tx3">{c.repo}</span>
                <span className="min-w-0 truncate text-tx2" title={c.message}>
                  {c.message ?? ''}
                </span>
              </li>
            ))}
          </ul>
        )}
        {branches.length ? (
          <dl className="border-t border-bd py-1.5">
            {branches.map(([repo, branch]) => (
              <Row key={repo} label={`branch · ${repo}`}>
                <span className={mono}>{branch}</span> <CiBranchLink project={project} repo={repo} branch={branch} />
              </Row>
            ))}
          </dl>
        ) : null}
      </Card>
      {manage && LIVE_STATUSES.has(run.status) ? <TestMachinesCard scope={{ run: run.id }} /> : null}
      <Card>
        <CardHeader title="Usage" />
        <dl className="py-2">
          {/* Token counts and cost in mono, like the run meta (DESIGN §6, VM-393). */}
          {/* A run that ended before it started used nothing: "–" as in the runs list, not 0 / 0 (VM-393, VM-1238). */}
          <Row label="Input">
            <span className={mono}>{none ? '–' : tokens(run.usage.input)}</span>
          </Row>
          <Row label="Output">
            <span className={mono}>{none ? '–' : tokens(run.usage.output)}</span>
          </Row>
          <Row label="Cache read / write">
            <span className={mono}>
              {none ? '–' : `${tokens(run.usage.cache_read)} / ${tokens(run.usage.cache_write)}`}
            </span>
          </Row>
          {run.usage.reasoning ? (
            <Row label="Reasoning">
              <span className={mono}>{tokens(run.usage.reasoning)}</span>
            </Row>
          ) : null}
          {run.usage.requests ? (
            <Row label="Requests">
              <span className={mono}>{String(run.usage.requests)}</span>
            </Row>
          ) : null}
          <Row label="Cost">
            <span className={mono}>{run.usage.cost_usd > 0 ? usd(run.usage.cost_usd) : '–'}</span>
          </Row>
        </dl>
      </Card>
      <Card>
        <CardHeader title="Versions" />
        <dl className="py-2">
          <Row label="VibeMachine">
            <span className={mono}>
              {s?.vibem_version || s?.node_version ? `${s.vibem_version ?? '–'} (node ${s.node_version ?? '–'})` : '–'}
            </span>
          </Row>
          <Row label={`${run.provider} CLI`}>
            <span className={mono}>{`${s?.cli_version ?? '–'}${s?.cli_source ? ` · ${s.cli_source}` : ''}`}</span>
          </Row>
          <Row label="Image">
            <span className={mono}>{s?.image ?? '–'}</span>
            {run.image_digest ? (
              <span className={`block truncate text-tx3 ${mono}`} title={run.image_digest}>
                {run.image_digest}
              </span>
            ) : null}
          </Row>
          {s?.skills.length ? (
            <Row label="Skills">
              <NameList names={s.skills} />
            </Row>
          ) : null}
          {s?.mcp.length ? (
            <Row label="MCP">
              <NameList names={s.mcp.map((m) => `${m.name}${m.version ? `@${m.version}` : ''}`)} />
            </Row>
          ) : null}
          {s?.prompt_hash ? (
            <Row label="Prompt">
              <span className={mono}>{`${s.prompt_hash.slice(0, 12)} · ${s.prompt_blocks.length} blocks`}</span>
            </Row>
          ) : null}
          {s?.config_hash ? (
            <Row label="Config">
              <span className={mono}>{s.config_hash.slice(0, 12)}</span>
            </Row>
          ) : null}
        </dl>
      </Card>
      {s?.permissions ? <RunPermissions run={run} /> : null}
      {/* What the run was given rather than which versions it ran (VM-623): model choice, GPUs, a raised limit, setup retries. */}
      {runGpusText(run) || s?.model_reason || s?.account_reason || s?.guard_raise || s?.setup_retry?.attempts.length ? (
        <Card>
          <CardHeader title="Setup" />
          <dl className="py-2">
            {s?.model_reason ? (
              <Row label="Why this model">
                <span className="block break-words">{s.model_reason}</span>
                {/* The task's or lane's run profile (VM-1911): task > lane > rules > the model table's cell. */}
                {s.model_profile ? (
                  <span className="block break-words text-tx2" data-testid="model-profile">
                    {s.model_profile}
                  </span>
                ) : null}
                {/* The deciding rule (VM-1674): its conditions and change, as the settings list it. */}
                {s.model_rule ? (
                  <span className="block font-mono text-[11px] break-words text-tx3" data-testid="model-rule">
                    {s.model_rule}
                  </span>
                ) : null}
              </Row>
            ) : null}
            {s?.account_reason ? (
              <Row label="Account choice">
                {/* One candidate per line (VM-968): `<chosen> by <strategy>: <a> … · <b> …; run ≈ $x`. */}
                {s.account_reason.split(' · ').map((part, i) => (
                  <span key={i} className="block break-words">
                    {part}
                  </span>
                ))}
              </Row>
            ) : null}
            {runGpusText(run) ? (
              <Row label="GPUs">
                <span className={mono}>{runGpusText(run)}</span>
              </Row>
            ) : null}
            {s?.setup_retry?.attempts.length ? (
              <Row label="Setup retries">
                <ul className="flex min-w-0 flex-col gap-0.5" data-testid="run-setup-retries">
                  {setupRetryLines(s.setup_retry.attempts).map((line, i) => (
                    <li key={i} className="break-words">
                      {line}
                    </li>
                  ))}
                </ul>
              </Row>
            ) : null}
            {s?.guard_raise ? (
              <Row label="Tasks it may create">
                <span title={`${s.guard_raise.reason} (${s.guard_raise.at})`}>
                  raised <span className={mono}>{`${s.guard_raise.from} → ${s.guard_raise.to}`}</span>
                  {`: ${s.guard_raise.reason}`}
                </span>
              </Row>
            ) : null}
          </dl>
        </Card>
      ) : null}
    </div>
  );
}

/**
 * The automatic retries of a run's setup failures (VM-1744), one line each: `1. 15:00 UTC: <error> → again at 15:01`.
 */
export function setupRetryLines(attempts: readonly { at: string; reason: string; retry_at: string }[]): string[] {
  return attempts.map(
    (a, i) => `${i + 1}. ${a.at.slice(11, 16)} UTC: ${a.reason} → again at ${a.retry_at.slice(11, 16)}`,
  );
}

/** A linked task: key, title and status (fetched; tasks are cached by id), opening the board drawer. */
export function TaskChip({ id, board }: { id: string; board: string }) {
  const q = useQuery({
    queryKey: taskKey(id),
    queryFn: () => api.ops.getTask({ params: { id } }) as Promise<Task>,
    staleTime: 60_000,
  });
  const t = q.data;
  if (!t)
    return (
      <span className={`text-tx3 ${mono}`} title={q.error ? errorMessage(q.error) : undefined}>
        {!q.error ? id : isNotFound(q.error) ? `${id} (not found)` : `${id} (not loaded)`}
      </span>
    );
  return (
    <Link
      to={`${board}?task=${encodeURIComponent(t.key)}`}
      className="flex min-w-0 items-center gap-2 rounded px-1 py-1 text-[13px] hover:bg-s2 max-md:min-h-11"
    >
      <span className="shrink-0 font-mono text-[12px] text-tx3">{t.key}</span>
      <span className="min-w-0 flex-1 truncate" title={t.title}>
        {t.title}
      </span>
      <StatusPill status={t.status} />
    </Link>
  );
}
