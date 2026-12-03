/**
 * Run page (tasks 65, 66): `/projects/:slug/runs/:id` — run header (mode, status, provider/model, node · account,
 * times, usage), Stop (graceful) / Kill for live runs, run tabs Transcript · Details (tasks, commits, branches, usage
 * breakdown, version stamps) and a Steer input for running Claude sessions; tab Live (task 185, `RunLive.tsx`) for
 * active runs: control bar, processes, ports, child containers; tab Log (VM-55, `RunLog.tsx`: the system log, default
 * for failed runs); tab Artifacts (task 377, `RunArtifacts.tsx`).
 */
import { useQuery } from '@tanstack/react-query';
import type { MessageAttachment, Project, Run, Task } from '@vibem/shared';
import { useComposerAttachments } from '../../ui/Attachments.js';
import { useDraft } from '../../ui/drafts.js';
import { Composer } from '../../ui/Composer.js';
import { ChevronLeft, Lock, SquareTerminal } from 'lucide-react';
import type { ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router';
import { api, errorMessage } from '../../lib/api.js';
import { RunTranscript } from '../../transcript/Transcript.js';
import { ago, fullTime, tokens, usd } from '../../ui/format.js';
import { Card, CardHeader, EmptyState, ModePill, Note, RunPlacePills, StatusPill } from '../../ui/kit.js';
import { taskKey } from '../board/model.js';
import { Segmented } from '../controls.js';
import {
  canSteer,
  canStop,
  deadlineText,
  LIVE_STATUSES,
  oomRetries,
  peakMemoryText,
  runDuration,
  shortRun,
  isFailedLike,
} from './model.js';
import { OomRetryPills } from './OomRetry.js';
import { RunArtifacts, useRunArtifacts } from './RunArtifacts.js';
import { RunLive, useRunLimit } from './RunLive.js';
import { RunLogView, useRunLog } from './RunLog.js';
import { DiagnoseButton } from '../settings/DiagnoseButton.js';
import { runKey, StopButton, StopControls, useRunAction } from './RunStop.js';
import { canTakeover, isTakenOver, ReleaseButton, TakeoverBox, TakeoverButton } from './RunTakeover.js';
import { useRunNames } from './RunsPage.js';
import { BackgroundList, isOpen, useNow, useRunActivity, WaitingLine } from '../../ui/activity.js';

export { runKey, StopButton } from './RunStop.js';

/** The run that retried this one after an OOM kill (task VM-322): looked up only for runs killed for memory. */
function useOomRetry(run: Run | undefined): Run | undefined {
  const killed = run?.status === 'failed' && /^oom\b/i.test(run.reason ?? '');
  const q = useQuery({
    queryKey: ['runs', 'oom-retry', run?.id],
    enabled: killed,
    queryFn: async () =>
      (await api.ops.listRuns({ query: { project: run!.project_id, limit: 25 } as never })).items as Run[],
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

type RunTab = 'transcript' | 'live' | 'log' | 'artifacts' | 'details';

export function RunPage({ project, runId }: { project: Project; runId: string }) {
  const [params, setParams] = useSearchParams();
  const raw = params.get('tab');
  const q = useQuery({
    queryKey: runKey(runId),
    queryFn: async () => (await api.ops.getRun({ params: { id: runId } })) as Run,
  });
  // A failed or lost run opens on its system log (VM-55, VM-400): the step it failed at, the error and the hint —
  // unless it has no log steps, then on its transcript, not on an empty log (VM-390).
  const failedLike = !!q.data && isFailedLike(q.data.status);
  const log = useRunLog(runId, failedLike);
  const fallback: RunTab = failedLike && (log.data?.items.length ?? 0) > 0 ? 'log' : 'transcript';
  const tab: RunTab =
    raw === 'details' || raw === 'live' || raw === 'artifacts' || raw === 'log' || raw === 'transcript'
      ? raw
      : fallback;
  const names = useRunNames();
  const artifacts = useRunArtifacts(runId);
  const retry = useOomRetry(q.data);
  const back = `/projects/${encodeURIComponent(project.slug)}/runs`;
  if (q.error) {
    return (
      <EmptyState title="Run not found">
        {errorMessage(q.error)}{' '}
        <Link className="text-blue hover:underline" to={back}>
          Runs of {project.name}
        </Link>
      </EmptyState>
    );
  }
  if (!q.data || (failedLike && !raw && log.isPending)) return <Note>Loading…</Note>;
  const run = q.data;
  const live = LIVE_STATUSES.has(run.status);
  // A taken-over run is idle: its terminal opens on the kept worktree (task 490).
  const terminal = (live || run.status === 'idle') && !!run.node_id && run.runtime !== 'host';
  const setTab = (t: RunTab) => {
    const next = new URLSearchParams(params);
    if (t === fallback) next.delete('tab');
    else next.set('tab', t);
    setParams(next, { replace: true });
  };
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <header className="flex flex-col gap-1.5">
        <div className="flex flex-wrap items-center gap-2">
          <Link
            to={back}
            aria-label="All runs"
            className="flex size-8 items-center justify-center rounded-md text-tx3 hover:bg-s2 hover:text-tx"
          >
            <ChevronLeft size={16} />
          </Link>
          <h2 className="font-mono text-[15px] font-semibold" title={run.id}>
            {shortRun(run.id)}
          </h2>
          <ModePill mode={run.mode} />
          <StatusPill status={run.status} />
          {run.takeover ? <StatusPill status="takeover" /> : null}
          <RunPlacePills run={run} />
          <OomRetryPills run={run} retry={retry} />
          <OomRetryLink run={run} retry={retry} base={back} />
          {/* The run's actions in one row (task 492): Terminal beside Take over / Stop / Release. */}
          {isFailedLike(run.status) ? (
            <span className="ml-auto max-md:ml-0">
              <DiagnoseButton subject={{ kind: 'run', id: run.id }} />
            </span>
          ) : null}
          {/* Take over stays in the header on every tab (VM-389); only Stop moves into the Live control bar. */}
          {terminal || isTakenOver(run) || canTakeover(run) || (canStop(run) && tab !== 'live') ? (
            <span className="ml-auto flex flex-wrap gap-2 max-md:ml-0">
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
                  {canTakeover(run) ? <TakeoverButton run={run} /> : null}
                  {canStop(run) && tab !== 'live' ? <StopButton run={run} /> : null}
                </>
              )}
            </span>
          ) : null}
        </div>
        <RunMeta run={run} names={names} />
        {run.started_at ? <TimeBar run={run} project={project} /> : null}
        {run.reason ? <p className="pl-10 text-[12px] break-words text-tx2 max-md:pl-0">{run.reason}</p> : null}
        <RunActivityBlock run={run} />
      </header>
      <div>
        <Segmented<RunTab>
          label="Run view"
          value={tab}
          options={
            live ? ['transcript', 'live', 'log', 'artifacts', 'details'] : ['transcript', 'log', 'artifacts', 'details']
          }
          labels={{
            transcript: 'Transcript',
            live: 'Live',
            log: 'Log',
            artifacts: artifacts.data?.length ? `Artifacts · ${artifacts.data.length}` : 'Artifacts',
            details: 'Details',
          }}
          onChange={setTab}
        />
      </div>
      {tab === 'live' ? (
        <RunLive
          run={run}
          project={project}
          steer={canSteer(run) && !run.takeover ? <SteerBox run={run} inline /> : null}
          stop={canStop(run) ? <StopControls run={run} /> : null}
        />
      ) : tab === 'transcript' ? (
        <div className="grid min-w-0 items-start gap-4 lg:grid-cols-[minmax(0,1fr)_280px]">
          <div className="flex min-w-0 flex-col gap-2">
            {live && !run.takeover ? <ReadOnlyBanner run={run} /> : null}
            <PromptRow run={run} />
            <RunTranscript key={run.id} runId={run.id} live={live} />
            {isTakenOver(run) ? <TakeoverBox run={run} /> : canSteer(run) ? <SteerBox run={run} /> : null}
          </div>
          <RunSide run={run} project={project} />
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

/**
 * The session's waiting state and background tasks (task VM-242): "Waiting · wakes at 18:05 (in 12 min) — reason" and
 * a collapsible list of its background tasks (open while one runs). Nothing for a session that started none and is
 * not waiting.
 */
function RunActivityBlock({ run }: { run: Run }) {
  const activity = useRunActivity(run.id, run.status).data;
  const now = useNow();
  if (!activity || (!activity.waiting && activity.background.length === 0)) return null;
  const running = activity.background.filter(isOpen).length;
  return (
    <div data-testid="run-activity" className="flex min-w-0 flex-col gap-1 pl-10 max-md:pl-0">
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

/** "Send a note to the running agent" (`POST /runs/:id/steer`; shown as an owner event in the transcript). */
/** `inline`: below the Live tab's own scrolling transcript box — not sticky, so it never covers the box (task 365). */
function SteerBox({ run, inline = false }: { run: Run; inline?: boolean }) {
  const [text, setText] = useDraft(`steer:${run.id}`);
  const att = useComposerAttachments(`steer:${run.id}`);
  const steer = useRunAction<{ text: string; attachments?: MessageAttachment[] }>(run, (body) =>
    api.ops.steerRun({ params: { id: run.id }, body }),
  );
  const send = () => {
    const attachments = att.payload();
    steer.mutate(
      { text: text.trim(), ...(attachments.length ? { attachments } : {}) },
      {
        onSuccess: () => {
          setText('');
          att.clear();
        },
      },
    );
  };
  return (
    // Phone: the shell's main keeps 76 px for the bottom nav below the sticky box; a page-coloured shadow fills that
    // strip so transcript text never shows between the box and the nav (task 355).
    <Composer
      className={
        inline
          ? 'border-t border-bd bg-bg pt-2 pb-1'
          : 'sticky bottom-0 z-10 border-t border-bd bg-bg pt-2 pb-1 max-md:shadow-[0_28px_0_0_var(--bg)]'
      }
      label="Steer"
      value={text}
      onChange={setText}
      onSend={send}
      att={att}
      busy={steer.isPending}
      accent
      rows={1}
      maxLength={4000}
      placeholder="Send a note to the running agent"
      note="Delivered at the agent's next turn as an owner note — no takeover"
      error={steer.error ? errorMessage(steer.error) : null}
    />
  );
}

/** Labelled run facts under the title (task 382): node, account, model · effort, image, tokens, cost, time, commits. */
function RunMeta({ run, names }: { run: Run; names: ReturnType<typeof useRunNames> }) {
  const dur = runDuration(run);
  const image = run.stamps?.image ?? null;
  const items: { k: string; v: ReactNode; title?: string | undefined }[] = [
    { k: 'node', v: names.node(run.node_id) },
    { k: 'account', v: names.account(run.account_id) },
    { k: 'model', v: `${run.model} · effort ${run.effort}`, title: run.provider },
  ];
  if (image || run.image_digest) {
    const digest = run.image_digest ? `@${run.image_digest.slice(0, 19)}…` : '';
    items.push({ k: 'image', v: `${image ?? ''}${digest}`, title: run.image_digest ?? undefined });
  }
  const gpus = runGpusText(run);
  if (gpus) items.push({ k: 'gpu', v: gpus, title: (run.stamps?.gpus ?? []).map((g) => g.path).join(', ') });
  items.push({
    k: 'tokens',
    v: `in ${tokens(run.usage.input)} · out ${tokens(run.usage.output)} · cache ${tokens(run.usage.cache_read)}`,
  });
  if (run.usage.cost_usd > 0) items.push({ k: 'cost', v: usd(run.usage.cost_usd) });
  // Peak memory against the limit (task VM-441), once the run ended.
  const peak = peakMemoryText(run);
  if (peak) {
    items.push({
      k: 'peak memory',
      v: peak.replace(/^peak /, ''),
      title: run.resources_used?.oom ? 'Killed for using too much memory' : 'Peak memory of the run and its limit',
    });
  }
  items.push({
    k: run.started_at ? 'started' : 'queued',
    v: `${ago(run.started_at ?? run.created_at)}${dur ? ` · ${dur}` : ''}`,
    title: fullTime(run.started_at ?? run.created_at),
  });
  if (run.ended_at) items.push({ k: 'ended', v: ago(run.ended_at), title: fullTime(run.ended_at) });
  if (run.commits.length) items.push({ k: 'commits', v: String(run.commits.length) });
  return (
    <dl className="flex flex-wrap gap-x-5 gap-y-1 pl-10 text-[12px] max-md:gap-x-4 max-md:pl-0" aria-label="Run facts">
      {items.map(({ k, v, title }) => (
        <div key={k} className="flex min-w-0 items-baseline gap-1.5">
          <dt className="text-tx3">{k}</dt>
          <dd className="min-w-0 truncate font-mono text-tx2" title={title}>
            {v}
          </dd>
        </div>
      ))}
    </dl>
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
function TimeBar({ run, project }: { run: Run; project: Project }) {
  const { limit, source } = useRunLimit(run, project);
  if (!LIVE_STATUSES.has(run.status) || !limit || !run.started_at) return null;
  const used = Math.max(0, Math.floor((Date.now() - Date.parse(run.started_at)) / 60_000));
  const pct = Math.min(100, (used / limit) * 100);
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
      <span className="min-w-0 text-[12px] text-tx3" title={`limit ${limit} min (${source})`}>
        ends <span className="font-mono text-tx2">{deadlineText(run.started_at, limit)}</span> · {source}
      </span>
    </div>
  );
}

/**
 * DESIGN §4 `ReadOnlyBanner`: blue tint + lock. It names Take over only when the header offers it (VM-372); before
 * the agent's session has started it says when Take over becomes available.
 */
function ReadOnlyBanner({ run }: { run: Run }) {
  const takeover = canTakeover(run);
  const work = ['dev', 'test', 'merge'].includes(run.mode);
  return (
    <p
      data-testid="read-only-banner"
      className="flex items-start gap-2 rounded-md border border-blue/30 bg-blue/10 px-3 py-2 text-[12px] text-tx2"
    >
      <Lock size={13} className="mt-0.5 shrink-0 text-blue" aria-hidden="true" />
      <span>
        <b className="font-semibold text-tx">Read-only:</b> this run is driven by the project loop. Send a note below to
        steer it (the agent reads it at its next turn)
        {takeover
          ? ', or Take over to continue its session yourself.'
          : work && run.status !== 'running'
            ? '. Take over becomes available once the run is running and its agent session has started.'
            : work
              ? '. Take over becomes available once the agent session has started.'
              : '.'}
      </span>
    </p>
  );
}

/** The run's prompt as the first transcript row: builder blocks and hash (the text itself is not stored). */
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

/** Right column of the transcript tab (task 382): linked tasks and the run's branches per repo. */
function RunSide({ run, project }: { run: Run; project: Project }) {
  const board = `/projects/${encodeURIComponent(project.slug)}/board`;
  const branches = Object.entries(run.branches ?? {});
  const commits = (repo: string) => run.commits.filter((c) => c.repo === repo).length;
  return (
    <aside className="flex min-w-0 flex-col gap-3 max-lg:hidden" aria-label="Run context">
      <Card>
        <CardHeader title={run.task_ids.length > 1 ? 'Tasks' : 'Task'} />
        {run.task_ids.length === 0 ? (
          <p className="px-4 py-3 text-[12px] text-tx3">No task linked (the agent picked its work).</p>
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
      <Card>
        <CardHeader title="Branches" />
        {branches.length === 0 ? (
          <p className="px-4 py-3 text-[12px] text-tx3">No branch yet.</p>
        ) : (
          <ul className="flex flex-col gap-1 px-4 py-2.5 text-[12px]">
            {branches.map(([repo, branch]) => (
              <li key={repo} className="flex min-w-0 items-baseline gap-1.5">
                <span className="shrink-0 text-tx3">{repo}</span>
                <span className="min-w-0 truncate font-mono text-tx2" title={branch}>
                  {branch}
                </span>
                {commits(repo) ? <span className="shrink-0 font-mono text-green">{`+${commits(repo)}`}</span> : null}
              </li>
            ))}
          </ul>
        )}
      </Card>
    </aside>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[140px_minmax(0,1fr)] gap-2 px-4 py-1.5 text-[13px] max-md:grid-cols-[110px_minmax(0,1fr)]">
      <dt className="text-tx3">{label}</dt>
      <dd className="min-w-0 break-words text-tx2">{children}</dd>
    </div>
  );
}

const mono = 'font-mono text-[12px]';

export function RunDetails({ run, project }: { run: Run; project: Project }) {
  const board = `/projects/${encodeURIComponent(project.slug)}/board`;
  const branches = Object.entries(run.branches ?? {});
  const s = run.stamps;
  return (
    <div className="grid grid-cols-2 gap-3 max-lg:grid-cols-1">
      <Card>
        <CardHeader title="Tasks" right={<span className="font-mono">{run.task_ids.length || ''}</span>} />
        {run.task_ids.length === 0 ? (
          <p className="px-4 py-3 text-[13px] text-tx3">No task linked (the agent picked its work).</p>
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
                <span className={mono}>{branch}</span>
              </Row>
            ))}
          </dl>
        ) : null}
      </Card>
      <Card>
        <CardHeader title="Usage" />
        <dl className="py-2">
          <Row label="Input">{tokens(run.usage.input)}</Row>
          <Row label="Output">{tokens(run.usage.output)}</Row>
          <Row label="Cache read / write">{`${tokens(run.usage.cache_read)} / ${tokens(run.usage.cache_write)}`}</Row>
          {run.usage.reasoning ? <Row label="Reasoning">{tokens(run.usage.reasoning)}</Row> : null}
          {run.usage.requests ? <Row label="Requests">{String(run.usage.requests)}</Row> : null}
          <Row label="Cost">{run.usage.cost_usd > 0 ? usd(run.usage.cost_usd) : 'n/a'}</Row>
        </dl>
      </Card>
      <Card>
        <CardHeader title="Versions" />
        <dl className="py-2">
          <Row label="VibeMachine">
            {s?.vibem_version || s?.node_version ? `${s.vibem_version ?? '–'} (node ${s.node_version ?? '–'})` : '–'}
          </Row>
          <Row
            label={`${run.provider} CLI`}
          >{`${s?.cli_version ?? '–'}${s?.cli_source ? ` · ${s.cli_source}` : ''}`}</Row>
          <Row label="Image">
            <span className={mono}>{s?.image ?? '–'}</span>
            {run.image_digest ? (
              <span className={`block truncate text-tx3 ${mono}`} title={run.image_digest}>
                {run.image_digest}
              </span>
            ) : null}
          </Row>
          {runGpusText(run) ? (
            <Row label="GPUs">
              <span className={mono}>{runGpusText(run)}</span>
            </Row>
          ) : null}
          {s?.model_reason ? <Row label="Model choice">{s.model_reason}</Row> : null}
          {s?.guard_raise ? (
            <Row label="Task limit">
              <span title={`${s.guard_raise.reason} (${s.guard_raise.at})`}>
                {`raised ${s.guard_raise.from} → ${s.guard_raise.to}: ${s.guard_raise.reason}`}
              </span>
            </Row>
          ) : null}
          {s?.skills.length ? <Row label="Skills">{s.skills.join(', ')}</Row> : null}
          {s?.mcp.length ? (
            <Row label="MCP">{s.mcp.map((m) => `${m.name}${m.version ? `@${m.version}` : ''}`).join(', ')}</Row>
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
    </div>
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
  if (!t) return <span className={`text-tx3 ${mono}`}>{q.error ? `${id} (not found)` : id}</span>;
  return (
    <Link
      to={`${board}?task=${encodeURIComponent(t.key)}`}
      className="flex min-w-0 items-center gap-2 rounded px-1 py-1 text-[13px] hover:bg-s2"
    >
      <span className="shrink-0 font-mono text-[12px] text-tx3">{t.key}</span>
      <span className="min-w-0 flex-1 truncate">{t.title}</span>
      <StatusPill status={t.status} />
    </Link>
  );
}
