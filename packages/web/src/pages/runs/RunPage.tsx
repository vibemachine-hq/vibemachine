/**
 * Run page (tasks 65, 66): `/projects/:slug/runs/:id` — run header (mode, status, provider/model, node · account,
 * times, usage), Stop (graceful) / Kill for live runs, run tabs Transcript · Details (tasks, commits, branches, usage
 * breakdown, version stamps) and a Steer input for running Claude sessions; tab Live (task 185, `RunLive.tsx`) for
 * active runs: control bar, processes, ports, child containers; tab Artifacts (task 377, `RunArtifacts.tsx`).
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Project, Run, Task } from '@vibem/shared';
import { ChevronLeft, Send, Square } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router';
import { api, errorMessage } from '../../lib/api.js';
import { RunTranscript } from '../../transcript/Transcript.js';
import { ago, fullTime, tokens, usd } from '../../ui/format.js';
import { Card, CardHeader, EmptyState, ModePill, Note, StatusPill } from '../../ui/kit.js';
import { taskKey } from '../board/model.js';
import { Button, Dialog, Segmented } from '../controls.js';
import { canSteer, canStop, LIVE_STATUSES, runDuration, shortRun } from './model.js';
import { RunArtifacts, useRunArtifacts } from './RunArtifacts.js';
import { RunLive } from './RunLive.js';
import { useRunNames } from './RunsPage.js';

export const runKey = (id: string) => ['runs', 'one', id] as const;

type RunTab = 'transcript' | 'live' | 'artifacts' | 'details';

export function RunPage({ project, runId }: { project: Project; runId: string }) {
  const [params, setParams] = useSearchParams();
  const raw = params.get('tab');
  const tab: RunTab = raw === 'details' || raw === 'live' || raw === 'artifacts' ? raw : 'transcript';
  const q = useQuery({
    queryKey: runKey(runId),
    queryFn: async () => (await api.ops.getRun({ params: { id: runId } })) as Run,
  });
  const names = useRunNames();
  const artifacts = useRunArtifacts(runId);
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
  if (!q.data) return <Note>Loading…</Note>;
  const run = q.data;
  const live = LIVE_STATUSES.has(run.status);
  const dur = runDuration(run);
  const setTab = (t: RunTab) => {
    const next = new URLSearchParams(params);
    if (t === 'transcript') next.delete('tab');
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
          {canStop(run) ? (
            <span className="ml-auto max-md:ml-0">
              <StopButton run={run} />
            </span>
          ) : null}
        </div>
        <p className="flex flex-wrap gap-x-3 gap-y-0.5 pl-10 font-mono text-[12px] text-tx3 max-md:pl-0">
          <span>{`${run.provider} · ${run.model} · ${run.effort}`}</span>
          <span>{`${names.node(run.node_id)} · ${names.account(run.account_id)}`}</span>
          <span title={fullTime(run.started_at ?? run.created_at)}>
            {run.started_at ? `started ${ago(run.started_at)}` : `queued ${ago(run.created_at)}`}
          </span>
          {run.ended_at ? <span title={fullTime(run.ended_at)}>{`ended ${ago(run.ended_at)}`}</span> : null}
          {dur ? <span>{dur}</span> : null}
          <span>{`${tokens(run.usage.input)} in · ${tokens(run.usage.output)} out`}</span>
          {run.usage.cost_usd > 0 ? <span>{usd(run.usage.cost_usd)}</span> : null}
          {run.commits.length ? (
            <span>{`${run.commits.length} commit${run.commits.length === 1 ? '' : 's'}`}</span>
          ) : null}
        </p>
        {run.reason ? <p className="pl-10 text-[12px] break-words text-tx2 max-md:pl-0">{run.reason}</p> : null}
      </header>
      <div>
        <Segmented<RunTab>
          label="Run view"
          value={tab}
          options={live ? ['transcript', 'live', 'artifacts', 'details'] : ['transcript', 'artifacts', 'details']}
          labels={{
            transcript: 'Transcript',
            live: 'Live',
            artifacts: artifacts.data?.length ? `Artifacts · ${artifacts.data.length}` : 'Artifacts',
            details: 'Details',
          }}
          onChange={setTab}
        />
      </div>
      {tab === 'live' ? (
        <RunLive run={run} project={project} steer={canSteer(run) ? <SteerBox run={run} inline /> : null} />
      ) : tab === 'transcript' ? (
        <>
          <RunTranscript key={run.id} runId={run.id} live={live} />
          {canSteer(run) ? <SteerBox run={run} /> : null}
        </>
      ) : tab === 'artifacts' ? (
        <RunArtifacts run={run} project={project} />
      ) : (
        <RunDetails run={run} project={project} />
      )}
    </div>
  );
}

function useRunAction<B>(run: Run, call: (body: B) => Promise<unknown>) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: call,
    onSuccess: (updated) => {
      if (updated && typeof updated === 'object' && 'id' in updated) qc.setQueryData(runKey(run.id), updated);
      void qc.invalidateQueries({ queryKey: ['runs'] });
    },
  });
}

/** Stop: graceful (interrupt + grace period) or Kill at once, confirmed in a dialog. */
export function StopButton({ run }: { run: Run }) {
  const [open, setOpen] = useState(false);
  const stop = useRunAction<{ kill: boolean }>(run, (body) => api.ops.stopRun({ params: { id: run.id }, body }));
  const queued = run.status === 'queued';
  return (
    <>
      <Button kind="danger" onClick={() => setOpen(true)}>
        <Square size={12} aria-hidden="true" />
        Stop
      </Button>
      {open ? (
        <Dialog
          title={`Stop ${shortRun(run.id)}?`}
          onClose={() => setOpen(false)}
          actions={
            <>
              {queued ? null : (
                <Button
                  kind="danger"
                  disabled={stop.isPending}
                  onClick={() => stop.mutate({ kill: true }, { onSuccess: () => setOpen(false) })}
                >
                  Kill now
                </Button>
              )}
              <Button
                kind="primary"
                disabled={stop.isPending}
                onClick={() => stop.mutate({ kill: false }, { onSuccess: () => setOpen(false) })}
              >
                {queued ? 'Stop' : 'Stop gracefully'}
              </Button>
            </>
          }
        >
          {queued ? (
            <p>The run has not started yet; it ends as stopped right away.</p>
          ) : (
            <p>
              Stop gracefully interrupts the agent and gives it a grace period to commit and hand off. Kill ends the
              container at once; uncommitted work is lost.
            </p>
          )}
          {stop.error ? <p className="mt-2 text-red">{errorMessage(stop.error)}</p> : null}
        </Dialog>
      ) : null}
    </>
  );
}

/** "Send a note to the running agent" (`POST /runs/:id/steer`; shown as an owner event in the transcript). */
/** `inline`: below the Live tab's own scrolling transcript box — not sticky, so it never covers the box (task 365). */
function SteerBox({ run, inline = false }: { run: Run; inline?: boolean }) {
  const [text, setText] = useState('');
  const steer = useRunAction<{ text: string }>(run, (body) => api.ops.steerRun({ params: { id: run.id }, body }));
  const send = () => {
    const t = text.trim();
    if (!t) return;
    steer.mutate({ text: t }, { onSuccess: () => setText('') });
  };
  return (
    <form
      // Phone: the shell's main keeps 76 px for the bottom nav below the sticky box; a page-coloured shadow fills that
      // strip so transcript text never shows between the box and the nav (task 355).
      className={
        inline
          ? 'flex flex-col gap-1 border-t border-bd bg-bg pt-2 pb-1'
          : 'sticky bottom-0 z-10 flex flex-col gap-1 border-t border-bd bg-bg pt-2 pb-1 max-md:shadow-[0_28px_0_0_var(--bg)]'
      }
      onSubmit={(e) => {
        e.preventDefault();
        send();
      }}
    >
      <div className="flex gap-2">
        <input
          aria-label="Steer"
          value={text}
          maxLength={4000}
          onChange={(e) => setText(e.target.value)}
          placeholder="Send a note to the running agent"
          className="h-9 min-w-0 flex-1 rounded-md border border-ac bg-s1 px-2.5 text-[13px] text-tx placeholder:text-tx3 max-md:h-11"
        />
        <Button type="submit" kind="primary" disabled={!text.trim() || steer.isPending} label="Send">
          <Send size={14} aria-hidden="true" />
        </Button>
      </div>
      {steer.error ? (
        <p className="text-[12px] text-red">{errorMessage(steer.error)}</p>
      ) : (
        <p className="text-[11px] text-tx3">Delivered at the agent&apos;s next turn as an owner note — no takeover.</p>
      )}
    </form>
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
          {s?.model_reason ? <Row label="Model choice">{s.model_reason}</Row> : null}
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
