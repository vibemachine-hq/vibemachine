/**
 * Completed CI workflow runs as events (task VM-1421): `git.workflow_run {repo_id, repo, workflow, branch, sha,
 * conclusion, url, completed_at, failed_jobs, host_run_id, attempt?, source}` — what `ci:<workflow>[@<branch>]` follow-ups wait
 * for. Two sources: the `workflow_run` webhook (completed) and, for follow-ups still waiting, a poll of the host's
 * Actions API (no webhook needed; every {@link CI_POLL_MS}). One event per attempt of a host run: one seen by both is recorded once,
 * a rerun (same run id, next attempt) is another completion (VM-2469).
 */
import type { ChatRequestFollowUpSpec, Repo, WorkflowRunInfo } from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import type { EventBus } from '../events/bus.js';
import { repoGit, type ProjectGit } from './providers.js';
import { ciRunTrust, protectedRefs } from './ci-trust.js';
import { workflowFileOf, workflowOrigin } from './github.js';
import { remoteName } from './provider-sync.js';

export const WORKFLOW_RUN_EVENT = 'git.workflow_run';
/** How often waiting `ci:` follow-ups poll the host (the acceptance: within ~5 min without a webhook). */
export const CI_POLL_MS = 2.5 * 60_000;
/**
 * How far back a project with a `ci` pipeline trigger is polled (VM-1845): runs completed since the pipeline's last
 * change, at most this long ago — a master that was down that long misses older runs (the trigger's cron fallback).
 */
export const CI_TRIGGER_LOOKBACK_MS = 6 * 3_600_000;

/** Failed reads of a run in a row after which its recorded completion counts, when none ever worked (VM-2893). */
export const RERUN_READ_TRIES = 3;

/** `running`: queued or running again; `unread`: the host could not be asked, try again later. */
export type RerunState = 'running' | 'unread';

export interface CiWorkflowRunsDeps {
  repos: Pick<Repositories, 'repos' | 'events' | 'chatRequests' | 'runs'> & Partial<Pick<Repositories, 'pipelines'>>;
  events?: Pick<EventBus, 'publish'>;
  gitFor: Pick<ProjectGit, 'forProject' | 'forRepo'>;
  log?: (msg: string, data?: Record<string, unknown>) => void;
  now?: () => number;
}

/** The stored data of a `git.workflow_run` event. */
export interface WorkflowRunEventData {
  /** Absent on legacy events, which did not check the run's source. */
  trusted?: true;
  repo_id: string;
  repo: string;
  workflow: string;
  /** The workflow's file name (`nightly.yml`), when the host said (VM-1710; absent on runs recorded before). */
  workflow_file?: string;
  branch: string;
  sha: string;
  conclusion: string;
  url: string;
  completed_at: string;
  failed_jobs: string[];
  host_run_id: string;
  /** The run's attempt, when the host said (VM-2469; absent on runs recorded before). */
  attempt?: number;
  source: 'webhook' | 'poll';
}

/**
 * Whether a stored workflow run is the one a follow-up waits for: the workflow by its name (`Nightly`) or its file
 * (`nightly.yml`, also `.github/workflows/nightly.yml`; VM-1710: `vibem ci` names workflows by file), case-insensitive;
 * any branch when unset; only the pinned run when `ci_run` is set.
 */
export function matchesWorkflow(
  data: Pick<WorkflowRunEventData, 'workflow' | 'branch'> &
    Partial<Pick<WorkflowRunEventData, 'workflow_file' | 'host_run_id'>>,
  want: { workflow: string; branch?: string | undefined; ci_run?: string | undefined },
): boolean {
  const name = want.workflow.trim().toLowerCase();
  const file = name.split('/').pop() ?? name;
  const byName = data.workflow.trim().toLowerCase() === name;
  const byFile = !!data.workflow_file && data.workflow_file.toLowerCase() === file;
  return (
    (byName || byFile) &&
    (!want.branch || data.branch === want.branch) &&
    (!want.ci_run || data.host_run_id === want.ci_run)
  );
}

/** `Nightly on develop finished: failure (https://…); failed jobs: gate, e2e`. */
export function workflowRunNote(d: WorkflowRunEventData): string {
  const jobs = d.failed_jobs.length ? `; failed jobs: ${d.failed_jobs.slice(0, 10).join(', ')}` : '';
  return `${d.workflow} on ${d.branch || 'its branch'} finished: ${d.conclusion}${(d.attempt ?? 1) > 1 ? ` on attempt ${d.attempt}` : ''}${d.url ? ` (${d.url})` : ''}${jobs}`;
}

/** The completed run a GitHub `workflow_run` webhook delivery reports, or null (not completed, no run). */
export function workflowRunOf(payload: Record<string, unknown>): Omit<WorkflowRunInfo, 'failed_jobs'> | null {
  const str = (v: unknown) => (typeof v === 'string' ? v : '');
  if (str(payload.action) !== 'completed') return null;
  const run = (payload.workflow_run ?? {}) as Record<string, unknown>;
  const id = typeof run.id === 'number' || typeof run.id === 'string' ? String(run.id) : '';
  if (!id || !str(run.conclusion)) return null;
  const file = workflowFileOf(str(run.path));
  return {
    id,
    ...(typeof run.run_attempt === 'number' ? { attempt: run.run_attempt } : {}),
    event: str(run.event),
    ...workflowOrigin(
      (run.head_repository as { full_name?: unknown } | null)?.full_name,
      (payload.repository as { full_name?: unknown } | null)?.full_name ??
        (run.repository as { full_name?: unknown } | null)?.full_name,
    ),
    name: str(run.name) || str(run.display_title) || 'workflow',
    ...(file ? { file } : {}),
    branch: str(run.head_branch),
    sha: str(run.head_sha),
    conclusion: str(run.conclusion),
    url: str(run.html_url),
    completed_at: str(run.updated_at) || new Date().toISOString(),
  };
}

type StoredRun = Partial<WorkflowRunEventData> | null;
type WantedRun = Parameters<typeof matchesWorkflow>[1];

/** One read of the host's runs per repo of the project, for everything that waits for a run it can hold. */
interface HostRead {
  projectId: string;
  branch: string | undefined;
  /** The workflow's file; unset: the runs of all workflows. */
  file: string | undefined;
  /** The pinned run. */
  run: string | undefined;
  since: string;
  wants: WantedRun[];
}

/**
 * Recorded already: this attempt of the run or a later one (VM-2469; a late delivery of an older attempt is no news).
 * Where either side has no attempt the conclusion tells a rerun apart, not the time, which hosts also change for other
 * reasons. Without its workflow file a run counts only until the host reports the file (VM-1791).
 */
function isRecorded(
  stored: StoredRun[],
  run: Pick<WorkflowRunInfo, 'id' | 'attempt' | 'conclusion' | 'file'>,
): boolean {
  const same = stored.filter(
    (d) =>
      d?.host_run_id === run.id &&
      (d.attempt !== undefined && run.attempt !== undefined
        ? d.attempt >= run.attempt
        : d.conclusion === run.conclusion),
  );
  return same.length > 0 && (!run.file || same.some((d) => d?.workflow_file));
}

export class CiWorkflowRuns {
  private timer: ReturnType<typeof setInterval> | undefined;
  private polling = false;
  /** Runs asked about by {@link rerun} that are not settled: the last answer, when, and the failed reads in a row. */
  private readonly reruns = new Map<string, { state: RerunState; at: number; failures: number }>();

  constructor(private readonly deps: CiWorkflowRunsDeps) {}

  /** Why the project's CI runs cannot be watched, or null: a repo on a host whose workflow runs can be read. */
  problem(projectId: string): string | null {
    const repos = this.deps.repos.repos.list(projectId).filter((r) => r.provider_access && remoteName(r));
    if (repos.length === 0) return 'it has no repo on its git provider';
    const gits = repos.map((r) => repoGit(this.deps.gitFor, r));
    const git = gits[0]!;
    if (!gits.some((g) => g.workflowRuns))
      return `its git provider (${git.name}) does not report workflow runs; GitHub does`;
    return null;
  }

  /**
   * Publishes a completed run once per attempt (one already recorded for the project is skipped); returns whether it did. A run
   * recorded without its workflow file (by a master before VM-1710) is recorded again once the host reports the file
   * (VM-1791): events are not edited, and `ci:<file>` follow-ups match only a stored file.
   */
  record(repo: Repo, run: WorkflowRunInfo, source: 'webhook' | 'poll'): boolean {
    // Both pipelines and chat follow-ups consume this event, including on replay (VM-2016).
    if (!ciRunTrust(run, protectedRefs(repo)).trusted) return false;
    if (isRecorded(this.stored(repo, { host_run_id: run.id }), run)) return false;
    const data: WorkflowRunEventData = {
      trusted: true,
      repo_id: repo.id,
      repo: repo.name,
      workflow: run.name,
      ...(run.file ? { workflow_file: run.file } : {}),
      branch: run.branch,
      sha: run.sha,
      conclusion: run.conclusion,
      url: run.url,
      completed_at: run.completed_at,
      failed_jobs: run.failed_jobs,
      host_run_id: run.id,
      ...(run.attempt !== undefined ? { attempt: run.attempt } : {}),
      source,
    };
    this.deps.events?.publish({
      type: WORKFLOW_RUN_EVENT,
      actor: 'system',
      project_id: repo.project_id,
      summary: `${repo.name}: ${workflowRunNote(data)}`,
      data: data as unknown as Record<string, unknown> as never,
    });
    return true;
  }

  /** The recorded runs of a repo: one run, or those recorded since a time. */
  private stored(repo: Repo, filter: { host_run_id: string } | { since: string }): StoredRun[] {
    return this.deps.repos.events
      .list({ type: WORKFLOW_RUN_EVENT, project_id: repo.project_id, ...filter })
      .map((e) => e.data as StoredRun)
      .filter((d) => d?.repo_id === repo.id);
  }

  /** A `workflow_run` webhook delivery (completed): recorded with the failed jobs asked of the host. */
  async fromWebhook(repo: Repo, payload: Record<string, unknown>): Promise<boolean> {
    const run = workflowRunOf(payload);
    if (!run || !ciRunTrust(run, protectedRefs(repo)).trusted) return false;
    let failed: string[] = [];
    if (run.conclusion === 'failure') {
      const git = repoGit(this.deps.gitFor, repo) as {
        failedJobs?: (r: string, id: string) => Promise<string[]>;
      };
      const remote = remoteName(repo);
      if (git.failedJobs && remote) failed = await git.failedJobs(remote, run.id).catch(() => []);
    }
    return this.record(repo, { ...run, failed_jobs: failed }, 'webhook');
  }

  /**
   * Whether a run recorded as completed is being run again (VM-2893): the host is asked, at most every
   * {@link CI_POLL_MS} per run. Null: it is not, or nobody can tell (the run or repo is gone, a host that cannot say,
   * {@link RERUN_READ_TRIES} failed reads and none that worked). A newer attempt that completed is recorded first.
   */
  async rerun(repoId: string, runId: string): Promise<RerunState | null> {
    const repo = this.deps.repos.repos.get(repoId);
    const remote = repo?.provider_access ? remoteName(repo) : null;
    const git = repo && remote ? repoGit(this.deps.gitFor, repo) : undefined;
    if (!repo || !remote || !git?.ciRun) return null;
    const key = `${repoId}:${runId}`;
    const now = (this.deps.now ?? Date.now)();
    const last = this.reruns.get(key);
    if (last && now - last.at < CI_POLL_MS) return last.state;
    try {
      const run = await git.ciRun(remote, runId);
      if (run && run.status !== 'completed') {
        this.reruns.set(key, { state: 'running', at: now, failures: 0 });
        return 'running';
      }
      this.reruns.delete(key);
      if (run?.conclusion) {
        const file = workflowFileOf(run.path);
        const completed: WorkflowRunInfo = {
          id: run.id,
          attempt: run.attempt,
          event: run.event,
          ...(run.head_repo !== undefined ? { head_repo: run.head_repo } : {}),
          ...(run.fork !== undefined ? { fork: run.fork } : {}),
          name: run.workflow,
          ...(file ? { file } : {}),
          branch: run.branch,
          sha: run.sha,
          conclusion: run.conclusion,
          url: run.url,
          completed_at: run.updated_at,
          failed_jobs: run.failed_jobs,
        };
        this.record(repo, completed, 'poll');
      }
      return null;
    } catch (err) {
      this.deps.log?.('CI run not read', {
        project_id: repo.project_id,
        repo: repo.name,
        run: runId,
        error: err instanceof Error ? err.message : String(err),
      });
      const failures = (last?.failures ?? 0) + 1;
      // Known to run again: a host that is away does not make the old attempt the answer.
      const state = last?.state ?? 'unread';
      if (state === 'unread' && failures >= RERUN_READ_TRIES) {
        this.reruns.delete(key);
        return null;
      }
      this.reruns.set(key, { state, at: now, failures });
      return state;
    }
  }

  /**
   * Polls the host for every waiting `ci:` follow-up: completed runs since the follow-up was set are recorded — also
   * ones queued or running when it was set (VM-1710) — and a run a follow-up is pinned to, whenever it completed; the
   * follow-ups' own check then fires them. Also for every enabled project pipeline with a `ci` trigger (VM-1845): runs
   * since its last change, at most {@link CI_TRIGGER_LOOKBACK_MS} ago; the pipelines' event consumer then starts them.
   * One read per project, repo and branch for each pinned run and each workflow named by its file, and one for all
   * workflows named otherwise (VM-2394). Returns how many runs were recorded.
   */
  async poll(): Promise<number> {
    if (this.polling) return 0;
    this.polling = true;
    let recorded = 0;
    try {
      const reads = new Map<string, HostRead>();
      const want = (projectId: string, w: WantedRun, since: string) => {
        const file = !w.ci_run && /\.ya?ml$/i.test(w.workflow.trim()) ? w.workflow.trim() : undefined;
        const key = JSON.stringify(w.ci_run ? [projectId, w.ci_run] : [projectId, w.branch ?? '', file ?? '']);
        const read = reads.get(key) ?? { projectId, branch: w.branch, file, run: w.ci_run, since, wants: [] };
        if (since < read.since) read.since = since;
        read.wants.push(w);
        reads.set(key, read);
      };
      for (const req of this.deps.repos.chatRequests.listPending('follow_up')) {
        const w = (req.spec as ChatRequestFollowUpSpec).when;
        if (w.on !== 'ci_finished') continue;
        const projectId = w.project_id ?? this.deps.repos.runs.get(req.run_id)?.project_id;
        if (projectId) want(projectId, w, req.created_at);
      }
      const earliest = new Date((this.deps.now ?? Date.now)() - CI_TRIGGER_LOOKBACK_MS).toISOString();
      for (const p of this.deps.repos.pipelines?.list() ?? []) {
        if (!p.enabled || !p.project_id) continue;
        for (const t of p.triggers) {
          if (t.type === 'ci') want(p.project_id, t, p.updated_at > earliest ? p.updated_at : earliest);
        }
      }
      for (const { projectId, branch, file, run: pinned, since, wants } of reads.values()) {
        for (const repo of this.deps.repos.repos.list(projectId)) {
          const remote = remoteName(repo);
          if (!remote || !repo.provider_access) continue;
          const git = repoGit(this.deps.gitFor, repo);
          if (!git.workflowRuns) continue;
          let stored: StoredRun[] | undefined;
          const wanted = (run: Omit<WorkflowRunInfo, 'failed_jobs'>) =>
            wants.some((w) =>
              matchesWorkflow(
                { workflow: run.name, workflow_file: run.file, branch: run.branch, host_run_id: run.id },
                w,
              ),
            ) &&
            ciRunTrust(run, protectedRefs(repo)).trusted &&
            !isRecorded((stored ??= this.stored(repo, pinned ? { host_run_id: pinned } : { since })), run);
          try {
            const runs = await git.workflowRuns(
              remote,
              pinned
                ? { run: pinned, wanted }
                : { ...(branch ? { branch } : {}), ...(file ? { workflow: file } : {}), since, wanted },
            );
            for (const run of runs) if (this.record(repo, run, 'poll')) recorded++;
          } catch (err) {
            this.deps.log?.('CI workflow runs not polled', {
              project_id: projectId,
              repo: repo.name,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
      }
    } finally {
      this.polling = false;
    }
    return recorded;
  }

  start(intervalMs = CI_POLL_MS): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.poll(), intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }
}
