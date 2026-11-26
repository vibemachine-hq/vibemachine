/**
 * Minimal run view (task 65): `/projects/:slug/runs/:id` shows the run's header line and its transcript, so links to
 * runs from the dashboard, board and activity land somewhere. Task 66 replaces it with the full run page (control
 * bar, tabs, right panel) and the runs list.
 */
import { useQuery } from '@tanstack/react-query';
import type { Project, Run } from '@vibem/shared';
import { ChevronLeft } from 'lucide-react';
import { Link } from 'react-router';
import { api, errorMessage } from '../../lib/api.js';
import { RunTranscript } from '../../transcript/Transcript.js';
import { ago, tokens, usd } from '../../ui/format.js';
import { EmptyState, ModePill, Note, StatusPill } from '../../ui/kit.js';

export const runKey = (id: string) => ['runs', 'one', id] as const;

/** Statuses in which a run still produces transcript entries. */
export const LIVE_STATUSES: ReadonlySet<string> = new Set(['queued', 'starting', 'running']);

export function RunPage({ project, runId }: { project: Project; runId: string }) {
  const q = useQuery({
    queryKey: runKey(runId),
    queryFn: async () => (await api.ops.getRun({ params: { id: runId } })) as Run,
  });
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
          <h2
            className="font-mono text-[15px] font-semibold"
            title={run.id}
          >{`run ${run.id.slice(-8).toLowerCase()}`}</h2>
          <ModePill mode={run.mode} />
          <StatusPill status={run.status} />
          {run.takeover ? <StatusPill status="takeover" /> : null}
        </div>
        <p className="flex flex-wrap gap-x-3 gap-y-0.5 pl-10 font-mono text-[12px] text-tx3 max-md:pl-0">
          <span>{`${run.provider} · ${run.model} · ${run.effort}`}</span>
          <span title={run.started_at ?? run.created_at}>
            {run.started_at ? `started ${ago(run.started_at)}` : `queued ${ago(run.created_at)}`}
          </span>
          {run.ended_at ? <span title={run.ended_at}>{`ended ${ago(run.ended_at)}`}</span> : null}
          <span>{`${tokens(run.usage.input)} in · ${tokens(run.usage.output)} out`}</span>
          {run.usage.cost_usd > 0 ? <span>{usd(run.usage.cost_usd)}</span> : null}
          {run.commits.length ? (
            <span>{`${run.commits.length} commit${run.commits.length === 1 ? '' : 's'}`}</span>
          ) : null}
        </p>
        {run.reason ? <p className="pl-10 text-[12px] text-tx2 max-md:pl-0">{run.reason}</p> : null}
      </header>
      <RunTranscript key={run.id} runId={run.id} live={live} />
    </div>
  );
}
