/**
 * CI on the Repos & Git page (VM-2838, expert mode; CLI: `vibem ci`): a card per repo with the workflow runs of its
 * repo host, the jobs of a run, a job's log from its first error, and "Run workflow…". Everything goes through the
 * `ci.*` operations of the project's `repo_host` integration, so the master checks the rights and the repo. Names and
 * logs come from outside: they are shown as text, without terminal codes (`plainText`).
 */
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  CiDispatchResult,
  CiJobInfo,
  CiJobLog,
  CiRunInfo,
  IntegrationOp,
  IntegrationOpResult,
  Project,
  Repo,
} from '@vibem/shared';
import { ApiError, plainText } from '@vibem/shared/light';
import { ArrowUpRight, ChevronDown, ChevronRight, Download, Play } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router';
import { api, errorMessage } from '../../lib/api.js';
import { safeHref } from '../../transcript/markdown.js';
import { ago, fullTime } from '../../ui/format.js';
import { Card, CardHeader, ErrorLine, LoadError, Note, Pill, type Tone } from '../../ui/kit.js';
import { useKitMode } from '../../ui/simple.js';
import { AREA, Button, Dialog, INPUT } from '../controls.js';

/** Runs per page. */
export const CI_PAGE = 20;
/** Lines of a job's log the page asks for (the operation's maximum). */
const LOG_LINES = 2000;
/** While a run is under way, or a workflow was just started. */
const POLL_MS = 30_000;

export const ciOpsKey = (projectId: string) => ['ci', 'ops', projectId] as const;
export const ciRunsKey = (projectId: string, repo: string, branch: string) =>
  ['ci', 'runs', projectId, repo, branch] as const;
export const ciJobsKey = (projectId: string, repo: string, run: string) =>
  ['ci', 'jobs', projectId, repo, run] as const;
export const ciLogKey = (projectId: string, repo: string, run: string, job: string) =>
  ['ci', 'log', projectId, repo, run, job] as const;

async function ciOp<T>(project: string, op: string, args: Record<string, string | number | boolean>): Promise<T> {
  const r = (await api.ops.callIntegrationOp({
    params: { ref: 'repo_host', op },
    body: { args, project },
  })) as IntegrationOpResult;
  return r.result as T;
}

type CiOps = Pick<IntegrationOp, 'name' | 'allowed'>[];

/** The operations of the project's repo host; [] when the project has none. */
function useCiOps(projectId: string, enabled = true) {
  return useQuery({
    queryKey: ciOpsKey(projectId),
    enabled,
    staleTime: 5 * 60_000,
    queryFn: async (): Promise<CiOps> => {
      try {
        return (await api.ops.getIntegrationOps({ params: { ref: 'repo_host' }, query: { project: projectId } }))
          .items as CiOps;
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) return [];
        throw err;
      }
    },
  });
}

/** Expert mode, and the repo host lists CI runs to the reader: pages that only link to the CI card show the link. */
export function useCiOffered(projectId: string): boolean {
  const expert = useKitMode() !== 'simple';
  const ops = useCiOps(projectId, expert).data;
  return expert && !!ops?.some((o) => o.name === 'ci.runs' && o.allowed);
}

/** Why the project's repos show no CI card; null when they do. */
export function ciUnavailable(ops: CiOps): string | null {
  const runs = ops.find((o) => o.name === 'ci.runs');
  if (!ops.length) return 'This project has no git provider that VibeMachine can ask for CI runs.';
  if (!runs) return "This project's git provider offers no CI runs to VibeMachine; GitHub does.";
  return runs.allowed ? null : 'You may not read CI runs here (permission integrations.ops_read).';
}

export const ciHref = (project: Pick<Project, 'slug'>, repo: string, branch: string) =>
  `/projects/${encodeURIComponent(project.slug)}/settings?${new URLSearchParams({ section: 'repos', ci_repo: repo, ci: branch })}`;

/** "CI" beside a run branch: opens the card of that repo with the runs of the branch. */
export function CiBranchLink({
  project,
  repo,
  branch,
}: {
  project: Pick<Project, 'id' | 'slug'>;
  repo: string;
  branch: string;
}) {
  if (!useCiOffered(project.id)) return null;
  return (
    <Link
      to={ciHref(project, repo, branch)}
      className="shrink-0 text-blue hover:underline max-md:inline-flex max-md:min-h-11 max-md:items-center"
      aria-label={`CI runs of ${branch} in ${repo}`}
    >
      CI runs
    </Link>
  );
}

const BAD = new Set(['failure', 'timed_out', 'startup_failure', 'action_required']);
type Outcome = Pick<CiJobInfo, 'status' | 'conclusion'>;

export const ciFailed = (r: Outcome) => r.conclusion !== null && BAD.has(r.conclusion);

export function ciState(r: Outcome): { text: string; tone: Tone } {
  const text = plainText(r.conclusion ?? r.status).replaceAll('_', ' ');
  if (r.conclusion === null) return { text, tone: 'blue' };
  return { text, tone: ciFailed(r) ? 'red' : r.conclusion === 'success' ? 'green' : 'gray' };
}

export function ciDuration(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds) || seconds < 0) return '';
  const s = Math.round(seconds);
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m} min ${s % 60} s` : `${Math.floor(m / 60)} h ${m % 60} min`;
}

const jobSeconds = (j: CiJobInfo) =>
  j.started_at && j.completed_at ? (Date.parse(j.completed_at) - Date.parse(j.started_at)) / 1000 : null;

/** The pages as one list: a run started meanwhile moves the others, so one may come twice. */
export function mergeRuns(pages: readonly (readonly CiRunInfo[])[]): CiRunInfo[] {
  return [...new Map(pages.flat().map((r) => [r.id, r])).values()];
}

/** `name=value` per line as the workflow's inputs; the first line that is none is the problem. */
export function parseInputs(text: string): { inputs: Record<string, string>; problem: string | null } {
  const inputs: Record<string, string> = {};
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const at = line.indexOf('=');
    const name = line.slice(0, Math.max(at, 0)).trim();
    if (!name) return { inputs, problem: `Write each input as name=value: "${line.trim()}" is not.` };
    inputs[name] = line.slice(at + 1).trim();
  }
  return { inputs, problem: null };
}

/** A link to the provider; an address that is no http(s) link is left out. */
function ProviderLink({ url, what }: { url: string; what: string }) {
  const href = /^https?:/i.test(url.trim()) ? safeHref(url) : null;
  if (!href) return null;
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      aria-label={`Open ${what} on the git provider`}
      className="inline-flex shrink-0 items-center gap-0.5 text-[12px] text-blue hover:underline max-md:min-h-11"
    >
      Provider
      <ArrowUpRight size={12} aria-hidden="true" />
    </a>
  );
}

const WRAP = 'min-w-0 [overflow-wrap:anywhere]';

export function CiSection({ project, repos }: { project: Project; repos: readonly Repo[] }) {
  const ops = useCiOps(project.id);
  const own = repos.filter((r) => r.role !== 'reference');
  if (!own.length || ops.isPending) return null;
  if (!ops.data) {
    return (
      <Card>
        <CardHeader title="CI" />
        <LoadError
          what="the CI operations"
          error={ops.error}
          onRetry={() => void ops.refetch()}
          retrying={ops.isFetching}
        />
      </Card>
    );
  }
  const why = ciUnavailable(ops.data);
  if (why) return <p className="text-[12px] text-tx3" data-testid="ci-unavailable">{`CI: ${why}`}</p>;
  const dispatch = ops.data.find((o) => o.name === 'ci.dispatch');
  return own.map((r) => (
    <CiCard key={r.id} project={project} repo={r} start={dispatch ? (dispatch.allowed ? 'yes' : 'refused') : 'no'} />
  ));
}

/** Whether "Run workflow…" is there: offered, refused for the reader, or not known to the provider. */
export type CiStart = 'yes' | 'refused' | 'no';

function CiCard({ project, repo, start }: { project: Project; repo: Repo; start: CiStart }) {
  const qc = useQueryClient();
  const [params] = useSearchParams();
  const linked = params.get('ci_repo') === repo.name;
  const [branch, setBranch] = useState(linked ? (params.get('ci') ?? '') : '');
  const [starting, setStarting] = useState(false);
  const [started, setStarted] = useState<(CiDispatchResult & { at: number }) | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const runs = useInfiniteQuery({
    queryKey: ciRunsKey(project.id, repo.name, branch),
    queryFn: ({ pageParam }) =>
      ciOp<CiRunInfo[]>(project.id, 'ci.runs', {
        repo: repo.name,
        limit: CI_PAGE,
        page: pageParam,
        ...(branch ? { branch } : {}),
      }),
    initialPageParam: 1,
    getNextPageParam: (last, _all, page) => (last.length === CI_PAGE ? page + 1 : undefined),
    refetchInterval: (q) =>
      (started && Date.now() - started.at < 120_000) ||
      q.state.data?.pages.some((p) => p.some((r) => r.conclusion === null))
        ? POLL_MS
        : false,
  });
  // A link from a task or run page names this repo: its card comes into view once its runs give it its height.
  const settled = !runs.isPending;
  useEffect(() => {
    if (linked && settled) box.current?.scrollIntoView({ block: 'start' });
  }, [linked, settled]);
  const list = runs.data ? mergeRuns(runs.data.pages) : null;
  return (
    <div ref={box} className="min-w-0 scroll-mt-20">
      <CiCardView
        repo={repo.name}
        branch={branch}
        onBranch={setBranch}
        runs={list}
        error={runs.error}
        onRetry={() => void runs.refetch()}
        busy={runs.isFetching}
        more={runs.hasNextPage ? (runs.isFetchingNextPage ? 'loading' : 'yes') : 'no'}
        onMore={() => void runs.fetchNextPage()}
        start={start}
        onStart={() => setStarting(true)}
        started={started}
        renderJobs={(run) => <RunJobs project={project} repo={repo.name} run={run} />}
      />
      {starting ? (
        <RunWorkflowDialog
          project={project}
          repo={repo}
          workflows={workflowFiles(list ?? [])}
          onClose={() => setStarting(false)}
          onStarted={(r) => {
            setStarting(false);
            setStarted({ ...r, at: Date.now() });
            void qc.invalidateQueries({ queryKey: ['ci', 'runs', project.id, repo.name] });
          }}
        />
      ) : null}
    </div>
  );
}

/** The repo is not on this provider, or its address was not confirmed: a fact to state, not a failure to retry. */
export function notHosted(error: unknown): string | null {
  const reason = error instanceof ApiError ? (error.details as { reason?: string } | undefined)?.reason : undefined;
  return reason === 'not_project_resource' ? errorMessage(error) : null;
}

export function CiCardView({
  repo,
  branch,
  onBranch,
  runs,
  error,
  onRetry,
  busy,
  more,
  onMore,
  start,
  onStart,
  started,
  renderJobs,
  opened = null,
}: {
  repo: string;
  /** Only the runs of this branch; empty = all. */
  branch: string;
  onBranch: (branch: string) => void;
  /** null while they load. */
  runs: readonly CiRunInfo[] | null;
  error: unknown;
  onRetry: () => void;
  busy: boolean;
  /** Whether there are older runs; `loading` = they are on their way. */
  more: 'no' | 'yes' | 'loading';
  onMore: () => void;
  start: CiStart;
  onStart: () => void;
  started: Pick<CiDispatchResult, 'workflow' | 'ref' | 'run' | 'runs_url'> | null;
  renderJobs: (run: CiRunInfo) => ReactNode;
  /** The run that is open at first. */
  opened?: string | null;
}) {
  const [open, setOpen] = useState<string | null>(opened);
  const [typed, setTyped] = useState(branch);
  const away = notHosted(error);
  if (away) return <p className={`text-[12px] text-tx3 ${WRAP}`}>{`CI of ${repo}: ${away}`}</p>;
  return (
    <Card>
      <CardHeader
        title={<span className={WRAP}>{`CI · ${repo}`}</span>}
        right={
          start === 'no' ? null : (
            <Button disabled={start === 'refused'} onClick={onStart}>
              <Play size={13} aria-hidden="true" />
              Run workflow…
            </Button>
          )
        }
      />
      <div className="flex min-w-0 flex-col gap-3 px-4 py-3" aria-label={`CI of ${repo}`} role="group">
        {start === 'refused' ? (
          <p className="text-[12px] text-tx3">You may not start workflows here (permission integrations.ops_write).</p>
        ) : null}
        <form
          className="flex min-w-0 flex-wrap items-end gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            onBranch(typed.trim());
          }}
        >
          <label className="flex min-w-0 flex-1 flex-col gap-1 text-[12px] sm:max-w-[360px]">
            Branch
            <input
              className={`${INPUT} font-mono`}
              value={typed}
              placeholder="all branches"
              onChange={(e) => setTyped(e.target.value)}
            />
          </label>
          <Button type="submit">Show</Button>
          {branch ? (
            <Button
              onClick={() => {
                setTyped('');
                onBranch('');
              }}
            >
              All branches
            </Button>
          ) : null}
        </form>
        {started ? (
          <p role="status" className={`flex flex-wrap items-center gap-x-2 text-[12px] text-green ${WRAP}`}>
            {`Started ${plainText(started.workflow)} on ${plainText(started.ref)}. The run appears here in a moment.`}
            <ProviderLink url={started.run?.url || started.runs_url} what="the started workflow" />
          </p>
        ) : null}
        {error ? <LoadError what="the CI runs" error={error} onRetry={onRetry} retrying={busy} /> : null}
        {runs === null ? (
          error ? null : (
            <Note>Loading…</Note>
          )
        ) : runs.length === 0 ? (
          <p className={`text-[13px] text-tx3 ${WRAP}`}>
            {branch ? `No CI run on ${branch}.` : 'No CI run in this repo yet.'}
          </p>
        ) : (
          <ul className="flex min-w-0 flex-col divide-y divide-bd rounded-md border border-bd" aria-label="CI runs">
            {runs.map((r) => (
              <RunRow
                key={r.id}
                run={r}
                open={open === r.id}
                onToggle={() => setOpen(open === r.id ? null : r.id)}
                renderJobs={renderJobs}
              />
            ))}
          </ul>
        )}
        {more !== 'no' ? (
          <div>
            <Button disabled={more === 'loading'} onClick={onMore}>
              {more === 'loading' ? 'Loading…' : 'Show older runs'}
            </Button>
          </div>
        ) : null}
      </div>
    </Card>
  );
}

function RunRow({
  run,
  open,
  onToggle,
  renderJobs,
}: {
  run: CiRunInfo;
  open: boolean;
  onToggle: () => void;
  renderJobs: (run: CiRunInfo) => ReactNode;
}) {
  const state = ciState(run);
  const Icon = open ? ChevronDown : ChevronRight;
  const workflow = plainText(run.workflow);
  return (
    <li className="min-w-0 px-3 py-1.5" data-testid="ci-run">
      <div className="flex min-w-0 items-center gap-2">
        <button
          type="button"
          aria-expanded={open}
          onClick={onToggle}
          className="flex min-h-11 min-w-0 flex-1 items-center gap-2 text-left text-[13px] md:min-h-8"
        >
          <Icon size={14} aria-hidden="true" className="shrink-0 text-tx3" />
          <span className={`flex-1 ${WRAP}`}>
            <span className="font-semibold text-tx">{workflow}</span>{' '}
            <span className="text-tx2">{plainText(run.title)}</span>
          </span>
          <Pill tone={state.tone}>{state.text}</Pill>
        </button>
        <ProviderLink url={run.url} what={`run ${run.id} of ${workflow}`} />
      </div>
      <p className="flex min-w-0 flex-wrap gap-x-3 gap-y-0.5 pl-[22px] text-[12px] text-tx3">
        {run.branch ? <span className={`font-mono text-tx2 ${WRAP}`}>{plainText(run.branch)}</span> : null}
        {run.sha ? <span className="font-mono">{plainText(run.sha).slice(0, 7)}</span> : null}
        {run.duration_s !== null ? <span>{ciDuration(run.duration_s)}</span> : null}
        <span title={fullTime(run.created_at)}>{ago(run.created_at)}</span>
      </p>
      {open ? <div className="mt-2 mb-1.5 min-w-0 md:pl-[22px]">{renderJobs(run)}</div> : null}
    </li>
  );
}

function RunJobs({ project, repo, run }: { project: Project; repo: string; run: CiRunInfo }) {
  const [shown, setShown] = useState<string | null>(null);
  const jobs = useQuery({
    // A run that ended has other job states than the running one had.
    queryKey: [...ciJobsKey(project.id, repo, run.id), run.attempt, run.conclusion],
    queryFn: () =>
      ciOp<{ run: CiRunInfo | null; jobs: CiJobInfo[] }>(project.id, 'ci.jobs', { repo, id: run.id }).then(
        (r) => r.jobs,
      ),
    refetchInterval: run.conclusion === null ? POLL_MS : false,
  });
  return (
    <CiJobsView
      jobs={jobs.data ?? null}
      error={jobs.error}
      onRetry={() => void jobs.refetch()}
      busy={jobs.isFetching}
      shown={shown}
      onShow={setShown}
      renderLog={(job) => <JobLog project={project} repo={repo} run={run} job={job} />}
    />
  );
}

export function CiJobsView({
  jobs,
  error,
  onRetry,
  busy,
  shown,
  onShow,
  renderLog,
}: {
  /** null while they load. */
  jobs: readonly CiJobInfo[] | null;
  error: unknown;
  onRetry: () => void;
  busy: boolean;
  /** The job whose log is open. */
  shown: string | null;
  onShow: (job: string | null) => void;
  renderLog: (job: CiJobInfo) => ReactNode;
}) {
  if (error && !jobs) return <LoadError what="the jobs" error={error} onRetry={onRetry} retrying={busy} />;
  if (!jobs) return <Note>Loading…</Note>;
  if (!jobs.length) return <p className="text-[12px] text-tx3">The git provider lists no jobs for this run.</p>;
  return (
    <ul className="flex min-w-0 flex-col gap-1.5" aria-label="Jobs">
      {jobs.map((j) => {
        const state = ciState(j);
        const name = plainText(j.name);
        return (
          <li key={j.id} className="min-w-0 text-[12px]" data-testid="ci-job">
            <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
              <Pill tone={state.tone}>{state.text}</Pill>
              <span className={`text-tx ${WRAP}`}>{name}</span>
              {j.failed_step ? (
                <span className={`text-tx3 ${WRAP}`}>{`failed at: ${plainText(j.failed_step)}`}</span>
              ) : null}
              <span className="text-tx3">{ciDuration(jobSeconds(j))}</span>
              <span className="grow" />
              {j.status === 'completed' && j.conclusion !== 'skipped' ? (
                <Button
                  onClick={() => onShow(shown === j.id ? null : j.id)}
                  label={`${shown === j.id ? 'Hide' : 'Show'} the log of ${name}`}
                >
                  {shown === j.id ? 'Hide log' : 'Show log'}
                </Button>
              ) : null}
            </div>
            {shown === j.id ? <div className="mt-1.5 min-w-0">{renderLog(j)}</div> : null}
          </li>
        );
      })}
    </ul>
  );
}

function JobLog({ project, repo, run, job }: { project: Project; repo: string; run: CiRunInfo; job: CiJobInfo }) {
  const log = useQuery({
    queryKey: ciLogKey(project.id, repo, run.id, job.id),
    // The log of a finished job does not change.
    staleTime: Infinity,
    queryFn: async () => {
      const r = await ciOp<{ jobs: CiJobLog[] }>(project.id, 'ci.logs', {
        repo,
        id: run.id,
        job: job.id,
        tail: LOG_LINES,
        first_error: true,
      });
      return r.jobs.find((j) => j.id === job.id) ?? null;
    },
  });
  if (log.error) {
    return <LoadError what="the log" error={log.error} onRetry={() => void log.refetch()} retrying={log.isFetching} />;
  }
  if (log.isPending) return <Note>Loading…</Note>;
  return <CiLogView log={log.data} name={plainText(job.name)} file={`ci-${run.id}-${job.id}.log`} />;
}

/** Red of the terminal surface, the same in both themes (as `LogCard`). */
const LOG_RED = '#FF7B72';

export function CiLogView({
  log,
  name,
  file,
}: {
  log: Pick<CiJobLog, 'log' | 'lines' | 'tail' | 'from' | 'error_line'> | null;
  name: string;
  file: string;
}) {
  const box = useRef<HTMLDivElement>(null);
  const error = useRef<HTMLLIElement>(null);
  const text = log?.log === 'ok' ? log.tail : null;
  useEffect(() => {
    if (!box.current) return;
    // Scrolls the box alone, not the page; a few lines before the error stay in sight.
    box.current.scrollTop = error.current ? error.current.offsetTop - 60 : box.current.scrollHeight;
  }, [text]);
  if (!log || text === null) {
    return <p className="text-[12px] text-tx3">The git provider has no log of this job: it may have expired.</p>;
  }
  if (!text) return <p className="text-[12px] text-tx3">The log is empty.</p>;
  const lines = plainText(text).split('\n');
  const from = log.from ?? Math.max(1, log.lines - lines.length + 1);
  const whole = lines.length >= log.lines;
  const download = () => {
    const url = URL.createObjectURL(new Blob([`${lines.join('\n')}\n`], { type: 'text/plain;charset=utf-8' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = file;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <span className="min-w-0 flex-1 text-tx3">
          {(whole ? `${log.lines} lines` : `Lines ${from}–${from + lines.length - 1} of ${log.lines}`) +
            (log.error_line ? `, first error at line ${log.error_line}` : ', no error found')}
        </span>
        <Button onClick={download} label={whole ? `Download the log of ${name}` : 'Download the shown lines'}>
          <Download size={14} aria-hidden="true" />
          {whole ? 'Download' : 'Download shown lines'}
        </Button>
      </div>
      <div
        ref={box}
        role="log"
        aria-live="off"
        aria-label={`Log of ${name}`}
        // Scrollable by keyboard.
        tabIndex={0}
        data-surface="terminal"
        className="relative max-h-[50vh] overflow-y-auto rounded-md bg-[#0B0D10] py-2 font-mono text-[11.5px] leading-[1.5] text-[#D7DBE0]"
      >
        <ol>
          {lines.map((l, i) => {
            const bad = from + i === log.error_line;
            return (
              <li
                key={i}
                ref={bad ? error : undefined}
                data-first-error={bad || undefined}
                className="flex min-w-0 gap-2 px-3"
                style={bad ? { color: LOG_RED, background: 'rgb(255 123 114 / 0.12)' } : undefined}
              >
                <span aria-hidden="true" className="w-9 shrink-0 text-right text-[#8B94A1] select-none">
                  {from + i}
                </span>
                <span className="min-w-0 flex-1 whitespace-pre-wrap [overflow-wrap:anywhere]">{l}</span>
              </li>
            );
          })}
        </ol>
      </div>
    </div>
  );
}

/** The workflow files the listed runs name, for the suggestions of "Run workflow…". */
export function workflowFiles(runs: readonly CiRunInfo[]): string[] {
  return [...new Set(runs.map((r) => plainText(r.path).split('/').at(-1) ?? '').filter(Boolean))].sort();
}

function RunWorkflowDialog({
  project,
  repo,
  workflows,
  onClose,
  onStarted,
}: {
  project: Project;
  repo: Repo;
  workflows: readonly string[];
  onClose: () => void;
  onStarted: (r: CiDispatchResult) => void;
}) {
  const [form, setForm] = useState<WorkflowForm>({
    workflow: workflows.length === 1 ? workflows[0]! : '',
    ref: repo.default_branch,
    inputs: '',
  });
  const run = useMutation({
    mutationFn: () => {
      const { inputs } = parseInputs(form.inputs);
      return ciOp<CiDispatchResult>(project.id, 'ci.dispatch', {
        repo: repo.name,
        workflow: form.workflow.trim(),
        ref: form.ref.trim(),
        ...(Object.keys(inputs).length ? { inputs: JSON.stringify(inputs) } : {}),
      });
    },
    onSuccess: onStarted,
  });
  const ready = form.workflow.trim() && form.ref.trim() && !parseInputs(form.inputs).problem;
  return (
    <Dialog
      title={`Run a workflow of ${repo.name}`}
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button kind="primary" disabled={!ready || run.isPending} onClick={() => run.mutate()}>
            {run.isPending ? 'Starting…' : 'Run workflow'}
          </Button>
        </>
      }
    >
      <RunWorkflowForm
        form={form}
        workflows={workflows}
        busy={run.isPending}
        error={run.error ? errorMessage(run.error) : null}
        onChange={setForm}
      />
    </Dialog>
  );
}

export interface WorkflowForm {
  workflow: string;
  ref: string;
  inputs: string;
}

export function RunWorkflowForm({
  form,
  workflows,
  busy,
  error,
  onChange,
}: {
  form: WorkflowForm;
  workflows: readonly string[];
  busy: boolean;
  error: string | null;
  onChange: (f: WorkflowForm) => void;
}) {
  const { problem } = parseInputs(form.inputs);
  const label = 'flex min-w-0 flex-col gap-1 text-[12px]';
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <label className={label}>
        Workflow file
        <input
          className={`${INPUT} font-mono`}
          list="ci-workflows"
          value={form.workflow}
          placeholder="nightly.yml"
          disabled={busy}
          onChange={(e) => onChange({ ...form, workflow: e.target.value })}
        />
        <datalist id="ci-workflows">
          {workflows.map((w) => (
            <option key={w} value={w} />
          ))}
        </datalist>
        <span className="text-tx3">It needs a manual trigger (workflow_dispatch).</span>
      </label>
      <label className={label}>
        Branch or tag
        <input
          className={`${INPUT} font-mono`}
          value={form.ref}
          disabled={busy}
          onChange={(e) => onChange({ ...form, ref: e.target.value })}
        />
      </label>
      <label className={label}>
        Inputs, one name=value per line
        <textarea
          className={`${AREA} font-mono`}
          rows={3}
          value={form.inputs}
          disabled={busy}
          aria-invalid={problem !== null}
          onChange={(e) => onChange({ ...form, inputs: e.target.value })}
        />
        {problem ? <span className={`text-red ${WRAP}`}>{problem}</span> : null}
      </label>
      {error ? <ErrorLine className="[overflow-wrap:anywhere]">{error}</ErrorLine> : null}
    </div>
  );
}
