/**
 * Jobs (task 375, mockups `Jobs.dc.html` / `JobsPhone.dc.html`, SPEC §17.20): background jobs (image builds, MCP and
 * tool installs, prunes, gc, exports, …) newest first with status and kind chips, a table on desktop and cards on the
 * phone; a job opens a drawer with progress, error, attempts, its log (per attempt, polled while it runs) and
 * Cancel / Retry / Download log. VM-1129: the table's headers sort it (`?sort=`, default newest start first, status
 * live work first); phone cards get the same sort as a row of fields above them. VM-1240: a job shows a human title
 * beside its kind tag (a pipeline run: the pipeline's name), and a pipeline run links to its run page. VM-2774: the cards
 * also stand in for the table when it would be under 900 px wide, the short id is in the name's hover title (the drawer
 * has the whole id) and the attempts show only for a job tried more than once. VM-2537: the counts are of all jobs
 * (`GET /jobs/stats`), queued and running jobs show however old they are, and older pages load on demand.
 */
import { keepPreviousData, useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  JOB_TERMINAL,
  jobFailedItems,
  type Job,
  type JobLogLine,
  type JobStats,
  type Node,
  type Project,
} from '@vibem/shared';
import { ArrowUpRight, Download, RotateCcw } from 'lucide-react';
import { useEffect, useRef, type ReactNode } from 'react';
import { Link } from 'react-router';
import { api, errorMessage, isNotFound } from '../lib/api.js';
import { readJobLog } from '../lib/jobLog.js';
import { ago, fullTime, until } from '../ui/format.js';
import {
  Pill,
  type Tone,
  Card,
  Chip,
  EmptyState,
  ErrorLine,
  Note,
  QueryRefreshError,
  SCROLL_FADE,
  QueryLoadError,
} from '../ui/kit.js';
import { LoadOlder, nextCursor, pageItems, refreshOf, type ListPage } from '../ui/LoadOlder.js';
import { useProjects } from '../ui/projects.js';
import { useFollowEnd } from '../ui/useFollowEnd.js';
import { ROW, RowButton, rowProps } from '../ui/rowlink.js';
import { SortBar, SortTh, statusRank, useTableSort, type SortColumns } from '../ui/sort.js';
import { Button } from './controls.js';
import { pipelinesBase } from './pipelines/model.js';
import { useNodeList } from './NodesPage.js';
import { DiagnoseButton } from './settings/DiagnoseButton.js';
import { useLiveSearchParams } from '../ui/searchParams.js';
import { EntityLink, actorEntity } from '../ui/EntityLink.js';
import { latestError } from '../lib/latestError.js';
import { DrawerFrame } from '../ui/frames.js';

export const JOBS_KEY = ['jobs', 'list'] as const;
export const jobsListKey = (status: JobStatusFilter, kind: string | null) => [...JOBS_KEY, status, kind] as const;
export const ACTIVE_JOBS_KEY = ['jobs', 'active'] as const;
export const JOB_STATS_KEY = ['jobs', 'stats'] as const;
export const jobKey = (id: string) => ['jobs', 'one', id] as const;
export const jobLogsKey = (id: string) => ['jobs', 'logs', id] as const;

export const JOB_STATUS_FILTERS = ['all', 'running', 'queued', 'failed', 'done'] as const;
export type JobStatusFilter = (typeof JOB_STATUS_FILTERS)[number];

export function matchesStatus(job: Pick<Job, 'status'>, f: JobStatusFilter): boolean {
  if (f === 'all') return true;
  if (f === 'done') return job.status === 'succeeded' || job.status === 'cancelled';
  return job.status === f;
}

/** `1 running · 2 queued · 1 failed today`, of all jobs (the stats count failures since the start of the day). */
export function jobsSummary(stats: Pick<JobStats, 'by_status' | 'failed_since'>): string {
  return `${stats.by_status.running} running · ${stats.by_status.queued} queued · ${stats.failed_since} failed today`;
}

/** All jobs behind a status chip. */
export function statusCount(stats: Pick<JobStats, 'total' | 'by_status'>, f: JobStatusFilter): number {
  if (f === 'all') return stats.total;
  if (f === 'done') return stats.by_status.succeeded + stats.by_status.cancelled;
  return stats.by_status[f];
}

/** How many jobs the filters match, when the counts can tell (they do not combine status and kind). */
export function filteredTotal(stats: JobStats | undefined, f: JobStatusFilter, kind: string | null) {
  if (!stats) return undefined;
  if (!kind) return statusCount(stats, f);
  return f === 'all' ? (stats.kinds.find((k) => k.kind === kind)?.total ?? 0) : undefined;
}

/** The loaded rows and every queued or running job, also one older than the loaded pages; the live copy wins. */
export function withActive<J extends Pick<Job, 'id'>>(rows: readonly J[], active: readonly J[]): J[] {
  const live = new Set(active.map((j) => j.id));
  return [...active, ...rows.filter((j) => !live.has(j.id))];
}

/** `3m 41s`, `1h 2m`, `12s`; null before the start. */
export function jobDuration(job: Pick<Job, 'started_at' | 'ended_at'>, now = Date.now()): string | null {
  if (!job.started_at) return null;
  const s = Math.max(
    0,
    Math.round(((job.ended_at ? Date.parse(job.ended_at) : now) - Date.parse(job.started_at)) / 1000),
  );
  if (s >= 3600) return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
  if (s >= 60) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${s}s`;
}

/** Yellow: the job succeeded, but not for every item (VM-3076). */
function jobTone(job: Pick<Job, 'status' | 'result'>): Tone {
  const { status } = job;
  if (jobFailedItems(job).length) return 'yellow';
  return status === 'running' ? 'blue' : status === 'failed' ? 'red' : status === 'succeeded' ? 'green' : 'tx2';
}

/** Where the job belongs: project slug, node name or "global". */
function target(job: Job, projects: Project[], nodes: Node[]): string {
  const parts: string[] = [];
  if (job.project_id) parts.push(projects.find((p) => p.id === job.project_id)?.slug ?? job.project_id.slice(-6));
  if (job.node_id) parts.push(nodes.find((n) => n.id === job.node_id)?.name ?? job.node_id.slice(-6));
  return parts.length ? parts.join(' · ') : 'global';
}

/**
 * Where the job belongs as links (VM-2161): its project and its node, each to its page; an id whose project or node is
 * gone stays plain text (its short id); "global" without either.
 */
function JobScope({ job, projects, nodes }: { job: Job; projects: Project[]; nodes: Node[] }) {
  const project = job.project_id ? projects.find((p) => p.id === job.project_id) : undefined;
  const node = job.node_id ? nodes.find((n) => n.id === job.node_id) : undefined;
  if (!job.project_id && !job.node_id) return <>global</>;
  return (
    <>
      {job.project_id ? (
        <EntityLink to={project ? { kind: 'project', slug: project.slug } : null}>
          {project?.slug ?? job.project_id.slice(-6)}
        </EntityLink>
      ) : null}
      {job.project_id && job.node_id ? ' · ' : null}
      {job.node_id ? (
        <EntityLink to={{ kind: 'node', id: job.node_id }} exists={!!node}>
          {node?.name ?? job.node_id.slice(-6)}
        </EntityLink>
      ) : null}
    </>
  );
}

/** A string param of a job, or null. */
function stringParam(job: Pick<Job, 'params'>, key: string): string | null {
  const v = (job.params as Record<string, unknown> | null)?.[key];
  return typeof v === 'string' && v.trim() !== '' ? v : null;
}

/**
 * The human title of a job beside its kind tag (DESIGN §4 JobRow, VM-1240): a pipeline run's pipeline name, an MCP
 * install's server name; null when the job has none (the kind alone then).
 */
export function jobTitle(job: Pick<Job, 'kind' | 'params'>): string | null {
  if (job.kind === 'pipeline_run') return stringParam(job, 'pipeline');
  return stringParam(job, 'name');
}

/** The hover title of a job's name: the name (it may be cut) and the last six characters of the id, lower case. */
export function jobHover(job: Pick<Job, 'id' | 'kind' | 'params'>): string {
  return `${jobTitle(job) ?? job.kind} · ${job.id.slice(-6).toLowerCase()}`;
}

/**
 * The run page of a pipeline run job (`/projects/<slug>/pipelines/<name>/runs/<id>`, global ones under `/pipelines`);
 * null for other jobs or while the job's project is unknown.
 */
export function jobRunHref(job: Pick<Job, 'kind' | 'params' | 'project_id'>, projects: Project[]): string | null {
  if (job.kind !== 'pipeline_run') return null;
  const name = stringParam(job, 'pipeline');
  const runId = stringParam(job, 'run_id');
  if (!name || !runId) return null;
  let slug: string | null = null;
  if (job.project_id) {
    slug = projects.find((p) => p.id === job.project_id)?.slug ?? null;
    if (!slug) return null;
  }
  return `${pipelinesBase(slug)}/${encodeURIComponent(name)}/runs/${runId}`;
}

/** A pipeline run is not retried as a job (VM-2240): Rerun on the run's page, linked beside it, starts a new run. */
export function canRetry(job: Pick<Job, 'kind' | 'status'>): boolean {
  return (job.status === 'failed' || job.status === 'cancelled') && job.kind !== 'pipeline_run';
}

/** The status pill, with the attempts (`2/3`) of a job tried more than once (VM-2774). */
function JobStatus({ job }: { job: Job }) {
  return (
    <span className="flex shrink-0 items-center gap-1.5">
      <Pill tone={jobTone(job)}>{job.status}</Pill>
      {job.attempts > 1 ? (
        <span
          className="font-mono text-[11px] text-tx2"
          title={`Attempt ${job.attempts} of ${job.max_attempts}`}
        >{`${job.attempts}/${job.max_attempts}`}</span>
      ) : null}
    </span>
  );
}

/** The kind as a small outlined mono tag. */
function KindTag({ kind }: { kind: string }) {
  return (
    <span className="shrink-0 rounded border border-bd px-1 font-mono text-[11px] leading-[16px] text-tx2">{kind}</span>
  );
}

/** Running first, then queued, then the rest; newest first within each group (task 392). */
export function sortJobs<J extends Pick<Job, 'status' | 'created_at' | 'started_at'>>(jobs: readonly J[]): J[] {
  const rank = (j: J) => (j.status === 'running' ? 0 : j.status === 'queued' ? 1 : 2);
  const at = (j: J) => j.started_at ?? j.created_at;
  return [...jobs].sort((a, b) => rank(a) - rank(b) || (at(a) < at(b) ? 1 : at(a) > at(b) ? -1 : 0));
}

/** Sort columns of the jobs list (VM-1129); the time is the start, else the queueing. */
export function jobSortColumns(projects: Project[], nodes: Node[]): SortColumns<Job> {
  return {
    job: { value: (j) => `${j.kind} ${jobTitle(j) ?? ''}` },
    scope: { value: (j) => target(j, projects, nodes) },
    status: { value: (j) => statusRank(j.status) },
    progress: { value: (j) => (j.status === 'succeeded' ? 100 : j.progress.percent), first: 'desc' },
    time: { value: (j) => j.started_at ?? j.created_at, first: 'desc' },
  };
}

const JOB_SORT_FIELDS = [
  { k: 'time', label: 'Started' },
  { k: 'status', label: 'Status' },
  { k: 'job', label: 'Job' },
  { k: 'scope', label: 'Scope' },
  { k: 'progress', label: 'Progress' },
] as const;

const isActive = (j: Pick<Job, 'status'>) => !JOB_TERMINAL.includes(j.status);

/** Live enough without a job event subscription: every 5 s while something is queued or running. */
const pollMs = (active: boolean) => (active ? 5000 : 30_000);

/** The jobs of the filters, newest first, a page at a time. */
function useJobs(status: JobStatusFilter, kind: string | null) {
  return useInfiniteQuery({
    queryKey: jobsListKey(status, kind),
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam }) =>
      (await api.ops.listJobs({
        query: {
          limit: 200,
          ...(status === 'all' ? {} : { 'filter[status]': status === 'done' ? 'succeeded,cancelled' : status }),
          ...(kind ? { kind } : {}),
          ...(pageParam ? { cursor: pageParam } : {}),
        } as never,
      })) as ListPage<Job>,
    getNextPageParam: nextCursor,
    // Another chip filters the rows at hand until its own arrive.
    placeholderData: keepPreviousData,
    // A refresh reads every loaded page again: only the first one is polled fast.
    refetchInterval: (q) =>
      pollMs(q.state.data?.pages.length === 1 && q.state.data.pages.some((p) => p.items.some(isActive))),
  });
}

function useActiveJobs() {
  return useQuery({
    queryKey: ACTIVE_JOBS_KEY,
    queryFn: async () =>
      (await api.ops.listJobs({ query: { 'filter[status]': 'queued,running', limit: 500 } as never })).items as Job[],
    refetchInterval: (q) => pollMs((q.state.data?.length ?? 0) > 0),
  });
}

function useJobStats() {
  return useQuery({
    queryKey: JOB_STATS_KEY,
    queryFn: async () => {
      const day = new Date();
      day.setHours(0, 0, 0, 0);
      return (await api.ops.getJobStats({ query: { since: day.toISOString() } })) as JobStats;
    },
    refetchInterval: (q) =>
      pollMs(!!q.state.data && q.state.data.by_status.queued + q.state.data.by_status.running > 0),
  });
}

export function JobsPage() {
  const [params, setParams] = useLiveSearchParams();
  const status = (JOB_STATUS_FILTERS as readonly string[]).includes(params.get('status') ?? '')
    ? (params.get('status') as JobStatusFilter)
    : 'all';
  const kind = params.get('kind');
  const open = params.get('job');
  const q = useJobs(status, kind);
  const active = useActiveJobs().data ?? [];
  const counts = useJobStats();
  const stats = counts.data;
  const projects = useProjects().data ?? [];
  const nodes = useNodeList().data ?? [];
  const table = useTableSort(jobSortColumns(projects, nodes));
  const sortProps = { sort: table.sort, onSort: table.toggle };
  const set = (k: string, v: string | null) => {
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (v === null) next.delete(k);
        else next.set(k, v);
        return next;
      },
      { replace: k !== 'job' },
    );
  };
  const jobs = withActive(pageItems(q.data), active);
  // A linked job that is not among the rows (older, or hidden by a filter) is read by itself.
  const listed = open ? jobs.find((j) => j.id === open) : undefined;
  const one = useQuery({
    queryKey: jobKey(open ?? ''),
    queryFn: async () => (await api.ops.getJob({ params: { id: open! } })) as Job,
    enabled: !!open && !!q.data && !listed,
    refetchInterval: (r) => (r.state.data && isActive(r.state.data) ? 5000 : false),
  });
  if (q.error && !q.data) return <QueryLoadError what="the jobs" q={q} />;
  if (!q.data) return <Note>Loading…</Note>;
  const kinds = [...new Set([...(stats?.kinds.map((k) => k.kind) ?? []), ...jobs.map((j) => j.kind)])].sort();
  // Ties keep the live-first order of `sortJobs` (task 392).
  const shown = table.sorted(sortJobs(jobs.filter((j) => matchesStatus(j, status) && (!kind || j.kind === kind))));
  const selected = open ? (listed ?? one.data ?? null) : null;
  // No job yet (VM-2742): nothing to count or filter.
  const blank = jobs.length === 0 && status === 'all' && !kind;
  return (
    <div className="mx-auto flex max-w-[1240px] min-w-0 flex-col gap-3">
      <QueryRefreshError what="the jobs" q={refreshOf(q)} />
      {/* Above the list (VM-2548): below its rows nobody sees why the linked job did not open. */}
      {open && !selected && one.error ? (
        <ErrorLine>{isNotFound(one.error) ? `Job ${open} not found.` : errorMessage(one.error)}</ErrorLine>
      ) : null}
      {blank ? null : (
        <>
          <p className="text-[13px] text-tx2" aria-label="Jobs summary">
            {stats ? jobsSummary(stats) : counts.error ? 'Could not count the jobs' : 'Counting the jobs…'}
          </p>
          <div className={`flex min-w-0 items-center gap-1.5 overflow-x-auto max-md:pb-1 ${SCROLL_FADE}`}>
            {JOB_STATUS_FILTERS.map((f) => (
              <Chip
                key={f}
                active={status === f}
                onClick={() => set('status', f === 'all' ? null : f)}
                count={stats ? statusCount(stats, f) : undefined}
              >
                {f === 'all' ? 'All' : f[0]!.toUpperCase() + f.slice(1)}
              </Chip>
            ))}
            {kinds.length > 1 ? <span className="mx-1 h-5 w-px shrink-0 bg-bd" aria-hidden="true" /> : null}
            {kinds.length > 1
              ? kinds.map((k) => (
                  <Chip key={k} active={kind === k} onClick={() => set('kind', kind === k ? null : k)}>
                    <span className="font-mono">{k}</span>
                  </Chip>
                ))
              : null}
          </div>
        </>
      )}
      {blank ? (
        <EmptyState title="No jobs yet">
          Image builds, MCP and tool installs, prunes and exports run as background jobs and show up here with their
          logs.
        </EmptyState>
      ) : shown.length === 0 ? (
        <Note>{q.isPlaceholderData ? 'Loading…' : 'No jobs with these filters.'}</Note>
      ) : (
        <Card>
          <div className="@container">
            <table className="w-full table-fixed text-[13px] @max-[900px]:hidden">
              <colgroup>
                {/* The name takes what the others leave: at least 200 px of text at the 900 px the table needs (VM-2774). */}
                <col />
                <col className="w-[140px]" />
                {/* Fits 'succeeded' with its attempts. */}
                <col className="w-[132px]" />
                {/* Room for a whole step message (VM-432) where the name keeps its 200 px. */}
                <col className="w-[27%] @min-[980px]:w-[34%]" />
                {/* Fits 'queued 59 min ago' with its padding (VM-1818: 120 px let it touch the card border). */}
                <col className="w-[144px]" />
              </colgroup>
              <thead>
                {/* Sentence-case headers like the Nodes, Accounts and Usage tables (VM-432). */}
                <tr className="border-b border-bd text-[12px] text-tx3">
                  <SortTh className="px-4 py-2 font-normal" label="Job" k="job" {...sortProps} />
                  <SortTh className="px-2 py-2 font-normal" label="Scope" k="scope" {...sortProps} />
                  <SortTh className="px-2 py-2 font-normal" label="Status" k="status" {...sortProps} />
                  <SortTh className="px-2 py-2 font-normal" label="Progress" k="progress" {...sortProps} />
                  <SortTh className="px-4 py-2 text-right font-normal" label="Started" k="time" right {...sortProps} />
                </tr>
              </thead>
              <tbody>
                {shown.map((j) => (
                  <tr
                    key={j.id}
                    data-status={j.status}
                    {...rowProps()}
                    className={`${ROW} border-b border-bd last:border-0 ${open === j.id ? 'bg-s2' : ''}`}
                  >
                    <td className="px-4 py-2">
                      <JobName job={j} runHref={jobRunHref(j, projects)} onOpen={() => set('job', j.id)} />
                    </td>
                    <td className="truncate px-2 py-2 text-tx2" title={target(j, projects, nodes)}>
                      <JobScope job={j} projects={projects} nodes={nodes} />
                    </td>
                    <td className="px-2 py-2">
                      <JobStatus job={j} />
                    </td>
                    <td className="px-2 py-2">
                      <ProgressCell job={j} />
                    </td>
                    <td
                      className="px-4 py-2 text-right text-[12px] whitespace-nowrap text-tx3"
                      title={fullTime(j.started_at ?? j.created_at)}
                    >
                      {j.started_at ? ago(j.started_at) : `queued ${ago(j.created_at)}`}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <SortBar
              className="border-b border-bd px-3 py-1 @min-[900px]:hidden"
              fields={JOB_SORT_FIELDS}
              {...sortProps}
            />
            <ul className="divide-y divide-bd @min-[900px]:hidden">
              {shown.map((j) => (
                <li key={j.id} data-status={j.status} className="flex flex-col">
                  {/* The row pattern (task 534), not a whole-card button: the scope links keep their own click (VM-2161). */}
                  <div
                    {...rowProps()}
                    className={`${ROW} flex w-full min-w-0 flex-col gap-1.5 px-3 pt-3 pb-2 text-start`}
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      {jobTitle(j) ? <KindTag kind={j.kind} /> : null}
                      <RowButton
                        onClick={() => set('job', j.id)}
                        title={jobHover(j)}
                        className={`min-w-0 flex-1 truncate text-start text-[13px] font-semibold ${jobTitle(j) ? '' : 'font-mono'}`}
                      >
                        {jobTitle(j) ?? j.kind}
                      </RowButton>
                      <JobStatus job={j} />
                    </span>
                    <span className="flex min-w-0 items-center gap-2 text-[12px]">
                      <span className="min-w-0 flex-1 truncate text-tx2">
                        <JobScope job={j} projects={projects} nodes={nodes} />
                      </span>
                      <span className="shrink-0 text-tx3" title={fullTime(j.started_at ?? j.created_at)}>
                        {j.started_at ? ago(j.started_at) : `queued ${ago(j.created_at)}`}
                      </span>
                    </span>
                    <ProgressCell job={j} />
                  </div>
                  <JobCardActions job={j} runHref={jobRunHref(j, projects)} onLogs={() => set('job', j.id)} />
                </li>
              ))}
            </ul>
          </div>
        </Card>
      )}
      {q.isPlaceholderData ? null : (
        <LoadOlder q={q} shown={shown.length} what="jobs" total={filteredTotal(stats, status, kind)} />
      )}
      {selected ? (
        <JobDrawer
          key={selected.id}
          job={selected}
          where={<JobScope job={selected} projects={projects} nodes={nodes} />}
          creator={projects.find((p) => p.id === selected.project_id)}
          runHref={jobRunHref(selected, projects)}
          onClose={() => set('job', null)}
        />
      ) : null}
    </div>
  );
}

/**
 * Phone job card actions (DESIGN §5 JobsPhone, VM-432): Logs always; Cancel while it runs or waits; Retry after a
 * failure or a cancel.
 */
function JobCardActions({ job, runHref, onLogs }: { job: Job; runHref: string | null; onLogs: () => void }) {
  const qc = useQueryClient();
  const refresh = () => void qc.invalidateQueries({ queryKey: ['jobs'] });
  const cancel = useMutation({ mutationFn: () => api.ops.cancelJob({ params: { id: job.id } }), onSuccess: refresh });
  const retry = useMutation({ mutationFn: () => api.ops.retryJob({ params: { id: job.id } }), onSuccess: refresh });
  const live = !JOB_TERMINAL.includes(job.status);
  const error = latestError(cancel, retry);
  return (
    <div className="flex flex-wrap items-center gap-2 px-3 pb-3" aria-label={`Actions of ${job.kind}`} role="group">
      <Button onClick={onLogs}>Logs</Button>
      {runHref ? <RunLink href={runHref} /> : null}
      {live ? (
        <Button kind="danger" disabled={cancel.isPending || job.cancel_requested} onClick={() => cancel.mutate()}>
          {job.cancel_requested ? 'Cancelling…' : 'Cancel'}
        </Button>
      ) : null}
      {canRetry(job) ? (
        <Button disabled={retry.isPending} onClick={() => retry.mutate()}>
          <RotateCcw size={14} aria-hidden="true" />
          Retry
        </Button>
      ) : null}
      {error ? (
        <span role="alert" className="basis-full text-[12px] text-red">
          {errorMessage(error)}
        </span>
      ) : null}
    </div>
  );
}

/**
 * The Job cell of the table. A job with a title: the title (opens the drawer) and, for a pipeline run, its run link on
 * the first line, the kind tag below. A job without one: the kind alone.
 */
function JobName({ job, runHref, onOpen }: { job: Job; runHref: string | null; onOpen: () => void }) {
  const title = jobTitle(job);
  if (!title) {
    return (
      <span className="flex min-w-0 items-center gap-2">
        <RowButton
          className="min-w-0 truncate text-start font-mono text-[12px] font-semibold hover:underline"
          title={jobHover(job)}
          onClick={onOpen}
        >
          {job.kind}
        </RowButton>
      </span>
    );
  }
  return (
    <span className="flex min-w-0 flex-col gap-0.5">
      <span className="flex min-w-0 items-center gap-1">
        <RowButton
          className="min-w-0 truncate text-start text-[13px] font-semibold hover:underline"
          title={jobHover(job)}
          onClick={onOpen}
        >
          {title}
        </RowButton>
        {runHref ? (
          <Link
            to={runHref}
            aria-label={`Open pipeline run of ${title}`}
            title="Open the pipeline run"
            className="flex size-6 shrink-0 items-center justify-center rounded text-blue hover:bg-s3"
          >
            <ArrowUpRight size={14} aria-hidden="true" />
          </Link>
        ) : null}
      </span>
      <span className="flex min-w-0">
        <KindTag kind={job.kind} />
      </span>
    </span>
  );
}

/** A secondary-button-looking link to a pipeline run page. */
function RunLink({ href }: { href: string }) {
  return (
    <Link
      to={href}
      className="inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-md border border-bd bg-s2 px-3 text-[12px] text-tx hover:bg-s3 max-md:h-11"
    >
      <ArrowUpRight size={14} aria-hidden="true" />
      Pipeline run
    </Link>
  );
}

function ProgressCell({ job }: { job: Job }) {
  const pct = job.status === 'succeeded' ? 100 : Math.round(job.progress.percent);
  const tone = jobTone(job);
  const failed = jobFailedItems(job);
  const text = failed.length
    ? `${failed.length} ${failed.length === 1 ? 'item' : 'items'} failed: ${failed[0]!.name}: ${failed[0]!.error}`
    : job.status === 'failed' && job.error
      ? job.error
      : job.progress.message || `${pct}%`;
  return (
    <span className="flex min-w-0 items-center gap-2">
      <span className="h-1.5 w-16 shrink-0 overflow-hidden rounded bg-s3" aria-hidden="true">
        <span
          className="block h-full rounded"
          style={{ width: `${pct}%`, background: `var(--${tone === 'tx2' ? 'tx3' : tone})` }}
        />
      </span>
      <span className="min-w-0 truncate text-[12px] text-tx2" title={failed.length ? text : job.progress.message}>
        {text}
      </span>
    </span>
  );
}

function JobDrawer({
  job,
  where,
  creator,
  runHref,
  onClose,
}: {
  job: Job;
  /** The job's scope, its project and node linked (VM-2161). */
  where: ReactNode;
  /** The project a `run:<id>` creator belongs to, so it links to that run. */
  creator?: Project | undefined;
  runHref: string | null;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const live = !JOB_TERMINAL.includes(job.status);
  const logs = useQuery({
    queryKey: jobLogsKey(job.id),
    queryFn: () => readJobLog(job.id, qc.getQueryData<JobLogLine[]>(jobLogsKey(job.id))),
    refetchInterval: live ? 3000 : false,
  });
  // The last lines (why it failed) come with the end of the job, after the last poll (VM-2536).
  const wasLive = useRef(live);
  const { refetch } = logs;
  useEffect(() => {
    if (wasLive.current && !live) void refetch();
    wasLive.current = live;
  }, [live, refetch]);
  const refresh = () => void qc.invalidateQueries({ queryKey: ['jobs'] });
  const cancel = useMutation({ mutationFn: () => api.ops.cancelJob({ params: { id: job.id } }), onSuccess: refresh });
  const retry = useMutation({ mutationFn: () => api.ops.retryJob({ params: { id: job.id } }), onSuccess: refresh });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  const lines = logs.data ?? [];
  const follow = useFollowEnd<HTMLPreElement>(lines.length);
  const download = () => {
    const text = lines.map((l) => `${l.at} [#${l.attempt}] ${l.line}`).join('\n');
    const url = URL.createObjectURL(new Blob([`${text}\n`], { type: 'text/plain' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `job-${job.kind}-${job.id}.log`;
    a.click();
    URL.revokeObjectURL(url);
  };
  const duration = jobDuration(job);
  const failed = jobFailedItems(job);
  return (
    <DrawerFrame
      aria-label="Job details"
      title={jobTitle(job) ?? job.kind}
      mark={jobTitle(job) ? <KindTag kind={job.kind} /> : null}
      aside={
        // A long pipeline name truncates; the scope keeps up to a third of the header (VM-1240).
        <>
          <Pill tone={jobTone(job)}>{job.status}</Pill>
          <span className="max-w-[33%] shrink-0 truncate text-[12px] text-tx2">{where}</span>
        </>
      }
      onClose={onClose}
      wide
    >
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-4">
        <p className="font-mono text-[11px] text-tx3">
          {`${job.id} · by `}
          <EntityLink to={actorEntity(job.created_by, creator)}>{job.created_by}</EntityLink>
          {` · runs on ${job.runs_on}${duration ? ` · ${duration}` : ''}`}
        </p>
        <div className="flex flex-col gap-1">
          <span className="flex items-center justify-between text-[12px] text-tx2">
            <span className="min-w-0 truncate">{job.progress.message || '—'}</span>
            <span className="font-mono">{`${job.status === 'succeeded' ? 100 : Math.round(job.progress.percent)}%`}</span>
          </span>
          <span className="h-1.5 overflow-hidden rounded bg-s3" aria-hidden="true">
            <span
              className="block h-full rounded"
              style={{
                width: `${job.status === 'succeeded' ? 100 : job.progress.percent}%`,
                background: `var(--${jobTone(job) === 'tx2' ? 'tx3' : jobTone(job)})`,
              }}
            />
          </span>
        </div>
        {/* Flush with the drawer's other blocks (a Note's own padding indented it 16 px, VM-432). */}
        {job.error ? <p className="text-[13px] [overflow-wrap:anywhere] text-red">{job.error}</p> : null}
        {failed.length ? (
          <section aria-label="Failed items" className="flex flex-col gap-1 text-[12px]">
            <h3 className="text-[13px] text-yellow">
              {`${failed.length} ${failed.length === 1 ? 'item' : 'items'} failed`}
            </h3>
            <ul className="flex max-h-[30vh] flex-col gap-1.5 overflow-y-auto">
              {failed.map((f, n) => (
                <li key={n} className="[overflow-wrap:anywhere]">
                  <span className="font-mono text-tx">{f.name}</span>
                  <span className="block text-red">{f.error}</span>
                </li>
              ))}
            </ul>
          </section>
        ) : null}
        <dl className="grid grid-cols-[110px_minmax(0,1fr)] gap-x-3 gap-y-1 text-[12px]">
          {runHref ? (
            <>
              <dt className="text-tx3">Pipeline run</dt>
              <dd className="min-w-0 truncate">
                <Link to={runHref} className="text-blue hover:underline" title={jobTitle(job) ?? undefined}>
                  {`${jobTitle(job) ?? 'pipeline'} · ${stringParam(job, 'run_id')!.slice(-6).toLowerCase()}`}
                </Link>
              </dd>
            </>
          ) : null}
          <dt className="text-tx3">Attempts</dt>
          <dd className="font-mono">{`${job.attempts} of ${job.max_attempts}`}</dd>
          <dt className="text-tx3">Created</dt>
          <dd title={fullTime(job.created_at)}>{ago(job.created_at)}</dd>
          {job.started_at ? (
            <>
              <dt className="text-tx3">Started</dt>
              <dd title={fullTime(job.started_at)}>{ago(job.started_at)}</dd>
            </>
          ) : null}
          {job.ended_at ? (
            <>
              <dt className="text-tx3">Ended</dt>
              <dd title={fullTime(job.ended_at)}>{ago(job.ended_at)}</dd>
            </>
          ) : null}
          {job.next_attempt_at && job.status === 'queued' ? (
            <>
              <dt className="text-tx3">Next attempt</dt>
              <dd title={fullTime(job.next_attempt_at)}>{until(job.next_attempt_at)}</dd>
            </>
          ) : null}
        </dl>
        <section aria-label="Job log" className="flex min-h-[160px] flex-col">
          <h3 className="mb-1 text-[11px] font-semibold tracking-[.06em] text-tx3 uppercase">Log</h3>
          <QueryRefreshError what="the log" q={logs} />
          {logs.error && !logs.data ? (
            <QueryLoadError what="the log" q={logs} />
          ) : (
            // The terminal surface in both themes, the latest line with the orange cursor (DESIGN §2, §4 LogViewer;
            // VM-432), like the node log (VM-706).
            <pre
              {...follow}
              data-surface="terminal"
              className="min-h-0 flex-1 overflow-auto rounded-md bg-[#0B0D10] p-2 font-mono text-[11px] leading-[17px] whitespace-pre-wrap text-[#D7DBE0] [overflow-wrap:anywhere]"
            >
              {!logs.data ? (
                <span className="text-[#8B94A1]">Loading…</span>
              ) : lines.length === 0 ? (
                <span className="text-[#8B94A1]">No log lines yet.</span>
              ) : (
                <>
                  {lines.map((l) => `${job.attempts > 1 ? `#${l.attempt} ` : ''}${l.line}`).join('\n')}
                  <span
                    aria-hidden="true"
                    data-log-cursor=""
                    className={`ml-1 inline-block h-[1.1em] w-[0.55em] bg-[#FF8C42] align-[-0.15em] ${live ? 'animate-pulse' : ''}`}
                  />
                </>
              )}
            </pre>
          )}
        </section>
        {latestError(cancel, retry) ? (
          <ErrorLine className="text-[12px]">{errorMessage(latestError(cancel, retry))}</ErrorLine>
        ) : null}
      </div>
      <footer className="flex shrink-0 flex-wrap items-center gap-2 border-t border-bd px-4 py-3">
        {live ? (
          <Button kind="danger" disabled={cancel.isPending || job.cancel_requested} onClick={() => cancel.mutate()}>
            {job.cancel_requested ? 'Cancelling…' : 'Cancel job'}
          </Button>
        ) : null}
        {canRetry(job) ? (
          <Button disabled={retry.isPending} onClick={() => retry.mutate()}>
            <RotateCcw size={14} aria-hidden="true" />
            Retry
          </Button>
        ) : null}
        {job.status === 'failed' ? <DiagnoseButton compact subject={{ kind: 'job', id: job.id }} /> : null}
        <Button disabled={lines.length === 0} onClick={download}>
          <Download size={14} aria-hidden="true" />
          Download log
        </Button>
        <span className="text-[11px] text-tx3">
          {/* One attempt means no automatic retry (task 436). */}
          {job.max_attempts > 1
            ? `Retries use backoff (at most ${job.max_attempts} attempts).`
            : 'No automatic retries.'}
        </span>
      </footer>
    </DrawerFrame>
  );
}
