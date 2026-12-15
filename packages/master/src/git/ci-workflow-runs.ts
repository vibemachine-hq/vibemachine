/**
 * Completed CI workflow runs as events (task VM-1421): `git.workflow_run {repo_id, repo, workflow, branch, sha,
 * conclusion, url, completed_at, failed_jobs, host_run_id, source}` — what `ci:<workflow>[@<branch>]` follow-ups wait
 * for. Two sources: the `workflow_run` webhook (completed) and, for follow-ups still waiting, a poll of the host's
 * Actions API (no webhook needed; every {@link CI_POLL_MS}). One event per host run: a run seen by both is recorded once.
 */
import type { ChatRequestFollowUpSpec, Repo, WorkflowRunInfo } from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import type { EventBus } from '../events/bus.js';
import type { ProjectGit } from './providers.js';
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

export interface CiWorkflowRunsDeps {
  repos: Pick<Repositories, 'repos' | 'events' | 'chatRequests' | 'runs'> & Partial<Pick<Repositories, 'pipelines'>>;
  events?: Pick<EventBus, 'publish'>;
  gitFor: Pick<ProjectGit, 'forProject'>;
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
  return `${d.workflow} on ${d.branch || 'its branch'} finished: ${d.conclusion}${d.url ? ` (${d.url})` : ''}${jobs}`;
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

export class CiWorkflowRuns {
  private timer: ReturnType<typeof setInterval> | undefined;
  private polling = false;

  constructor(private readonly deps: CiWorkflowRunsDeps) {}

  /** Why the project's CI runs cannot be watched, or null: a repo on a host whose workflow runs can be read. */
  problem(projectId: string): string | null {
    const git = this.deps.gitFor.forProject(projectId);
    const repos = this.deps.repos.repos.list(projectId).filter((r) => r.provider_access && remoteName(r));
    if (repos.length === 0) return 'it has no repo on its git provider';
    if (!git.workflowRuns) return `its git provider (${git.name}) does not report workflow runs; GitHub does`;
    return null;
  }

  /**
   * Publishes a completed run once (a run already recorded for the project is skipped); returns whether it did. A run
   * recorded without its workflow file (by a master before VM-1710) is recorded again once the host reports the file
   * (VM-1791): events are not edited, and `ci:<file>` follow-ups match only a stored file.
   */
  record(repo: Repo, run: WorkflowRunInfo, source: 'webhook' | 'poll'): boolean {
    // Both pipelines and chat follow-ups consume this event, including on replay (VM-2016).
    if (!ciRunTrust(run, protectedRefs(repo)).trusted) return false;
    const stored = this.deps.repos.events
      .list({ type: WORKFLOW_RUN_EVENT, project_id: repo.project_id, limit: 500 })
      .map((e) => e.data as Partial<WorkflowRunEventData> | null)
      .filter((d) => d?.host_run_id === run.id && d.repo_id === repo.id);
    if (stored.length && (!run.file || stored.some((d) => d?.workflow_file))) return false;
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

  /** A `workflow_run` webhook delivery (completed): recorded with the failed jobs asked of the host. */
  async fromWebhook(repo: Repo, payload: Record<string, unknown>): Promise<boolean> {
    const run = workflowRunOf(payload);
    if (!run || !ciRunTrust(run, protectedRefs(repo)).trusted) return false;
    let failed: string[] = [];
    if (run.conclusion === 'failure') {
      const git = this.deps.gitFor.forProject(repo.project_id) as {
        failedJobs?: (r: string, id: string) => Promise<string[]>;
      };
      const remote = remoteName(repo);
      if (git.failedJobs && remote) failed = await git.failedJobs(remote, run.id).catch(() => []);
    }
    return this.record(repo, { ...run, failed_jobs: failed }, 'webhook');
  }

  /**
   * Polls the host for every waiting `ci:` follow-up (once per project, repo and branch): completed runs since the
   * follow-up was set are recorded — also ones queued or running when it was set (VM-1710) — and, for a follow-up
   * pinned to one run, since a day earlier; the follow-ups' own check then fires them. Also for every enabled project
   * pipeline with a `ci` trigger (VM-1845): runs since its last change, at most {@link CI_TRIGGER_LOOKBACK_MS} ago; the
   * pipelines' event consumer then starts them. Returns how many runs were recorded.
   */
  async poll(): Promise<number> {
    if (this.polling) return 0;
    this.polling = true;
    let recorded = 0;
    try {
      const wanted = new Map<string, { projectId: string; branch: string | undefined; since: string }>();
      for (const req of this.deps.repos.chatRequests.listPending('follow_up')) {
        const w = (req.spec as ChatRequestFollowUpSpec).when;
        if (w.on !== 'ci_finished') continue;
        const projectId = w.project_id ?? this.deps.repos.runs.get(req.run_id)?.project_id;
        if (!projectId) continue;
        const key = `${projectId} ${w.branch ?? ''}`;
        const prev = wanted.get(key);
        const since = w.ci_run ? new Date(Date.parse(req.created_at) - 86_400_000).toISOString() : req.created_at;
        if (!prev || since < prev.since) wanted.set(key, { projectId, branch: w.branch, since });
      }
      const earliest = new Date((this.deps.now ?? Date.now)() - CI_TRIGGER_LOOKBACK_MS).toISOString();
      for (const p of this.deps.repos.pipelines?.list() ?? []) {
        if (!p.enabled || !p.project_id) continue;
        for (const t of p.triggers) {
          if (t.type !== 'ci') continue;
          const key = `${p.project_id} ${t.branch ?? ''}`;
          const prev = wanted.get(key);
          const since = p.updated_at > earliest ? p.updated_at : earliest;
          if (!prev || since < prev.since) wanted.set(key, { projectId: p.project_id, branch: t.branch, since });
        }
      }
      for (const { projectId, branch, since } of wanted.values()) {
        const git = this.deps.gitFor.forProject(projectId);
        if (!git.workflowRuns) continue;
        for (const repo of this.deps.repos.repos.list(projectId)) {
          const remote = remoteName(repo);
          if (!remote || !repo.provider_access) continue;
          try {
            const runs = await git.workflowRuns(remote, { ...(branch ? { branch } : {}), since });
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
