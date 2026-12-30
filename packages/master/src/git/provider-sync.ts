/**
 * Pull request and issue sync with the git provider (SPEC §17.13, task VM-21). Every `git.poll_minutes` (and on
 * demand: `POST /projects/:id/git/sync`) the master looks at
 * - the open pull requests it opened for runs (integration `pull_request`): new conversation comments and reviews are
 *   appended to the tasks' handoffs as notes (`git.comment`); a "request changes" review sends the waiting tasks back
 *   to `ready` for a dev run; a merged pull request completes the tasks (`git.pr_merged`), one closed without a merge
 *   sends them back to `ready` (`git.pr_closed`); one opened again within {@link REOPEN_WINDOW_MS} is followed again
 *   and takes back the tasks its close sent to `ready` (`git.pr_reopened`, VM-2317);
 * - the issues of repos with `issue_sync`: a new open issue goes through the intake rules (task VM-1227,
 *   `integrations.issue_intake`, {@link decideIssueIntake}): `auto` makes it a task (labels mapped to priority, type,
 *   status and task labels), `confirm` raises an inbox card (gate {@link ISSUE_INTAKE_GATE}: create / merge into a task /
 *   decline), `ignore` and issues over the author's daily limit are only recorded (link without a task, never a task).
 *   The task key is commented on the issue (`comment_task_key`). Comments become notes, closing the issue cancels a
 *   task nobody started, reopening it reopens a cancelled task; a synced task that is done or cancelled is reported on
 *   its issue, which is closed with it unless `close_on_done` is off (`git.issue_synced`).
 * - the CI checks of each provider repo's `merge_to` and default branch head (task VM-1356; providers with
 *   `branchChecks`, GitHub): a master webhooks cannot reach still files the CI bug task of a failed check (the
 *   webhook path's rules, `ci-failures.ts`: one open task per repo, branch and check, a failure at a new commit is a
 *   note) and closes it once the check passes again (`git.ci_passed`).
 * Comments VibeMachine writes itself carry {@link VIBEM_MARK} and are never read back.
 */
import {
  quoteUntrusted,
  resolveConfig,
  UNTRUSTED_RULE,
  type Config,
  type InboxItem,
  type ConfigOverrides,
  type GitLink,
  type GitProvider,
  type JsonObject,
  type ProviderCheck,
  type ProviderComment,
  type ProviderIssue,
  type PullRequestInfo,
  type Repo,
  type Task,
  type TaskStatus,
  type TaskType,
  type TrackerSource,
} from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import { OPEN_TASK_STATUSES } from '../db/repositories/tasks.js';
import type { EventBus } from '../events/index.js';
import type { InboxService } from '../inbox/service.js';
import {
  decideIssueIntake,
  ISSUE_INTAKE_GATE,
  issueAuthorLookup,
  type IssueIntakeDecision,
} from '../integrations/issue-intake.js';
import { trackerRepo, unconfirmedName } from '../integrations/tracker-scope.js';
import { VIBEM_MARK } from '../runs/merge.js';
import { projectConfigOf } from '../runs/side-modes.js';
import { findDuplicates } from '../tasks/duplicates.js';
import type { TaskActor, TaskService } from '../tasks/service.js';
import { fileCiFailure, noteTask, openCiTask, type CiFailure } from './ci-failures.js';
import { closeIntakeCards, dropLinks, foreignLinks, INTAKE_ACTOR, intakeCards, ISSUE_INTAKE_KEY } from './links.js';
import { GitProviderError } from './provider.js';
import { repoGit, type ProjectGit } from './providers.js';
import { remotePath } from './remote-path.js';

const SYSTEM: TaskActor = { kind: 'controller', actor: 'system' };
const OPEN_TASK = new Set(['backlog', 'ready', 'in_progress', 'review', 'verified', 'blocked', 'waiting']);
/** Task statuses an issue closed on the provider cancels (work nobody started). */
const CANCEL_ON_CLOSE = new Set(['backlog', 'ready', 'blocked']);
/** Handoff notes are capped so a busy pull request cannot grow a task without bound. */
const HANDOFF_MAX = 60_000;

/** Options of a confirm card; `merge:<KEY>` merges into the suggested duplicate, `merge` into the key in the note. */
export const INTAKE_CREATE = 'create';
export const INTAKE_MERGE = 'merge';
export const INTAKE_DECLINE = 'decline';
const DAY_MS = 24 * 60 * 60_000;
/** How long a closed pull request is still looked at (one request per pass): somebody may open it again (VM-2317). */
export const REOPEN_WINDOW_MS = 14 * DAY_MS;

type IntakeAuthor = ReturnType<typeof issueAuthorLookup>;
/**
 * Where a synced repo's issues come from: the repo host's issues, or the project's tracker (role `issue_sources`, task
 * VM-846), which also syncs statuses both ways (`setTaskStatus`, `ProviderIssue.taskStatus`).
 */
type IssueSource = Pick<
  GitProvider,
  'name' | 'listIssues' | 'getIssue' | 'listComments' | 'issueAuthor' | 'commentIssue'
> &
  Partial<Pick<TrackerSource, 'setTaskStatus'>>;
/** Task statuses a tracker issue's status is applied to the task as (the rest belong to runs and reviews). */
const FROM_TRACKER = new Set<TaskStatus>(['backlog', 'ready', 'done', 'cancelled']);
type IntakeSettings = Config['integrations']['issue_intake'];

export interface ProviderSyncOptions {
  repos: Pick<Repositories, 'repos' | 'gitLinks' | 'tasks' | 'config' | 'projects' | 'inbox'>;
  gitFor: Pick<ProjectGit, 'forProject' | 'forRepo'>;
  tasks: Pick<TaskService, 'act' | 'handoff' | 'create' | 'addNote' | 'update' | 'rejoinPullRequest'>;
  /**
   * The inbox for the intake's confirm cards (task VM-1227; resolved lazily: the inbox service starts later). Without
   * it a `confirm` issue is recorded as pending and raised on a later pass.
   */
  inbox?: () => Pick<InboxService, 'raiseInternalApproval'> | undefined;
  /**
   * The project's issue tracker (task VM-846: the first tracker integration its `issue_sources` role names); null = its
   * repos' issues come from the repo host. Throws when the role names one that cannot be used now (the issues wait).
   */
  trackerFor?: (projectId: string) => TrackerSource | null | Promise<TrackerSource | null>;
  events?: EventBus;
  now?: () => number;
  /** How long a webhook-requested pass waits for more deliveries (default 2 s). */
  webhookDelayMs?: number;
  /** How often the sync checks whether a pass is due (default 30 s). */
  tickMs?: number;
  log?: (msg: string, data?: Record<string, unknown>) => void;
}

/** What one pass did (API answer of `POST /projects/:id/git/sync`). */
export interface ProviderSyncReport {
  pull_requests: number;
  issues: number;
  comments: number;
  merged: number;
  closed: number;
  tasks_created: number;
  tasks_done: number;
  tasks_reopened: number;
  tasks_cancelled: number;
  issues_closed: number;
  issues_ignored: number;
  issues_pending: number;
  statuses_synced: number;
  /** Failed CI checks on merge branches that filed a task or a note on it (task VM-1356). */
  ci_failed: number;
  /** CI tasks closed because their check passes again. */
  ci_fixed: number;
  errors: string[];
}

const emptyReport = (): ProviderSyncReport => ({
  pull_requests: 0,
  issues: 0,
  comments: 0,
  merged: 0,
  closed: 0,
  tasks_created: 0,
  tasks_done: 0,
  tasks_reopened: 0,
  tasks_cancelled: 0,
  issues_closed: 0,
  issues_ignored: 0,
  issues_pending: 0,
  statuses_synced: 0,
  ci_failed: 0,
  ci_fixed: 0,
  errors: [],
});

export class ProviderSync {
  private timer: NodeJS.Timeout | undefined;
  private last = 0;
  private running: Promise<unknown> | undefined;
  /** One pass per project at a time (the timer and the API may overlap). */
  private readonly projects = new Map<string, Promise<unknown>>();
  /** Passes requested by webhooks that have not started yet. */
  private readonly pending = new Map<string, Promise<ProviderSyncReport>>();

  /**
   * Links of reported issues whose close was refused (VM-2427): the next pass tries the close alone again. Not kept over
   * a restart: the task's note asks for a close by hand.
   */
  private readonly unclosed = new Set<string>();

  constructor(private readonly opts: ProviderSyncOptions) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), this.opts.tickMs ?? 30_000);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Syncs every project when `git.poll_minutes` has passed since the last pass. */
  tick(): Promise<unknown> {
    const minutes = this.pollMinutes();
    const now = this.now();
    if (!minutes || this.running || now - this.last < minutes * 60_000) return this.running ?? Promise.resolve();
    this.last = now;
    const projects = new Set([
      ...this.candidates().map((r) => r.project_id),
      // Merge branches' CI checks (VM-1356): every project with a provider repo; the pass asks its provider.
      ...this.opts.repos.repos
        .listAll()
        .filter((r) => r.provider_access && remoteName(r))
        .map((r) => r.project_id),
      // Issues of any synced repo may come from a tracker (VM-846); the pass finds out.
      ...this.opts.repos.repos
        .listAll()
        .filter((r) => r.issue_sync)
        .map((r) => r.project_id),
    ]);
    const running = (async () => {
      for (const id of projects) await this.syncProject(id);
    })().finally(() => (this.running = undefined));
    this.running = running;
    return running;
  }

  /**
   * A pass soon (webhooks, task VM-14): deliveries within `delayMs` share one pass, which starts after the delay so a
   * burst (issue + label + comment) is read once.
   */
  soon(projectId: string, delayMs = this.opts.webhookDelayMs ?? 2_000): Promise<ProviderSyncReport> {
    const pending = this.pending.get(projectId);
    if (pending) return pending;
    const next = new Promise<void>((resolve) => {
      const t = setTimeout(resolve, delayMs);
      t.unref?.();
    }).then(() => {
      this.pending.delete(projectId);
      return this.syncProject(projectId);
    });
    this.pending.set(projectId, next);
    return next;
  }

  /** One pass over a project's pull requests and synced issues (queued behind a pass already running). */
  syncProject(projectId: string): Promise<ProviderSyncReport> {
    return this.queue(projectId, () => this.pass(projectId));
  }

  /** Runs `fn` after the project's pass or answer in flight (one at a time per project). */
  private queue<T>(projectId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.projects.get(projectId);
    const next = (prev ?? Promise.resolve()).catch(() => undefined).then(fn);
    this.projects.set(projectId, next);
    void next
      .finally(() => {
        if (this.projects.get(projectId) === next) this.projects.delete(projectId);
      })
      .catch(() => undefined);
    return next;
  }

  /** Pull request links a pass looks at: the open ones and those closed a short time ago (VM-2317). */
  private pullLinks(filter: { project_id?: string; repo_id?: string }): GitLink[] {
    const since = this.now() - REOPEN_WINDOW_MS;
    return this.opts.repos.gitLinks
      .list({ ...filter, kind: 'pull_request', state: ['open', 'closed'] })
      .filter((l) => l.state === 'open' || Date.parse(l.updated_at) >= since);
  }

  /**
   * Repos the sync looks at: provider repos with a pull request to look at ({@link pullLinks}) or issue sync on (any
   * repo with a tracker).
   */
  private candidates(projectId?: string, tracker = false): Repo[] {
    const { repos } = this.opts;
    const linked = new Set(this.pullLinks(projectId ? { project_id: projectId } : {}).map((l) => l.repo_id));
    const all = projectId ? repos.repos.list(projectId) : repos.repos.listAll();
    return all.filter(
      (r) => (tracker && r.issue_sync) || (r.provider_access && remoteName(r) && (r.issue_sync || linked.has(r.id))),
    );
  }

  /** The project's tracker (VM-846); `error` = its role names one that cannot be used now. */
  private async trackerOf(projectId: string): Promise<{ tracker: TrackerSource | null; error?: string }> {
    try {
      return { tracker: (await this.opts.trackerFor?.(projectId)) ?? null };
    } catch (err) {
      return { tracker: null, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /** Where a repo's issues come from and their scope there (the repo name on the host, the tracker's project). */
  private async issueSource(repo: Repo): Promise<{ src: IssueSource; scope: string } | null> {
    const { tracker, error } = await this.trackerOf(repo.project_id);
    if (error) throw new Error(`the issue tracker: ${error}`);
    if (tracker) {
      const { scope } = tracker.scope(trackerRepo(this.opts.repos.projects.get(repo.project_id), repo));
      return scope ? { src: tracker, scope } : null;
    }
    const remote = remoteName(repo);
    return remote ? { src: repoGit(this.opts.gitFor, repo), scope: remote } : null;
  }

  private async pass(projectId: string): Promise<ProviderSyncReport> {
    const report = emptyReport();
    const { tracker, error } = await this.trackerOf(projectId);
    if (error) report.errors.push(`issues: the project's issue tracker cannot be used: ${error}`);
    for (const repo of this.opts.repos.repos.list(projectId)) {
      const git = repoGit(this.opts.gitFor, repo);
      const remote = remoteName(repo);
      if (git.branchChecks && repo.provider_access && remote)
        await this.guard(report, repo, 'CI checks', () => this.syncChecks(git, repo, remote, report));
    }
    // One lookup per host and pass (each remembers whom it asked about).
    const lookups = new Map<unknown, IntakeAuthor>();
    const authorOf = (src: Parameters<typeof issueAuthorLookup>[0]) => {
      const known = lookups.get(src) ?? issueAuthorLookup(src);
      lookups.set(src, known);
      return known;
    };
    for (const repo of this.candidates(projectId, !!tracker)) {
      const git = repoGit(this.opts.gitFor, repo);
      const pulls = git.capabilities.pullRequests;
      if (!pulls && !tracker) continue;
      const author = authorOf(tracker ?? git);
      // Review comments are trusted only from the repo's owner and collaborators (VM-1305).
      const gitAuthor = authorOf(git);
      const remote = remoteName(repo);
      if (remote && !(await this.dropForeign(git, repo, remote, !tracker && !error, report))) continue;
      if (pulls && remote) {
        for (const link of this.pullLinks({ repo_id: repo.id })) {
          if (link.state === 'open') report.pull_requests++;
          await this.guard(report, repo, `pull request #${link.number}`, () =>
            this.syncPull(git, repo, remote, link, report, gitAuthor),
          );
        }
      }
      if (!repo.issue_sync || error) continue;
      if (tracker) {
        // A tracker replaces the repo host's issues (VM-846); a repo it holds no project for has none.
        const asked = trackerRepo(this.opts.repos.projects.get(projectId), repo);
        const { scope, unconfirmed } = tracker.scope(asked);
        if (unconfirmed) {
          const { message, hint } = unconfirmedName(asked, tracker.name);
          report.errors.push(`${repo.name}: issues: ${message}; ${hint}`);
        }
        if (scope)
          await this.guard(report, repo, 'issues', () => this.syncIssues(tracker, repo, scope, report, author));
      } else if (pulls && remote && git.listIssues) {
        await this.guard(report, repo, 'issues', () => this.syncIssues(git, repo, remote, report, author));
      }
    }
    return report;
  }

  /**
   * Links of another repository the repo pointed at before (VM-2312: moved by an older version, or while a pull request
   * was being opened) are dropped before a number is looked up. False when the provider could not say: the repo waits
   * for the next pass. `issues`: they come from the repo host, not from a tracker.
   */
  private async dropForeign(
    git: GitProvider,
    repo: Repo,
    remote: string,
    issues: boolean,
    report: ProviderSyncReport,
  ): Promise<boolean> {
    let ok = false;
    await this.guard(report, repo, 'links', async () => {
      const links = this.opts.repos.gitLinks.list({
        repo_id: repo.id,
        ...(issues ? {} : { kind: 'pull_request' as const }),
      });
      const foreign = await foreignLinks(git, remote, links);
      if (foreign.length && !this.moved(repo)) {
        const drop = () => dropLinks(this.opts, repo, foreign);
        const { removed, reopened } = this.opts.events ? this.opts.events.atomic(drop) : drop();
        report.tasks_reopened += reopened.length;
        this.opts.log?.('links of another repository dropped', { repo_id: repo.id, removed });
      }
      ok = true;
    });
    return ok;
  }

  /** Was the repo pointed elsewhere (or removed) since the pass read it? What it read then is not the repo's any more. */
  private moved(repo: Repo): boolean {
    return this.opts.repos.repos.get(repo.id)?.remote !== repo.remote;
  }

  /**
   * The CI checks of the heads of `merge_to` and the default branch (task VM-1356): a failed check files or notes its
   * bug task (once per commit), a passing one closes the open task of that check.
   */
  private async syncChecks(git: GitProvider, repo: Repo, remote: string, report: ProviderSyncReport): Promise<void> {
    const deps = { repos: this.opts.repos, tasks: this.opts.tasks, events: this.opts.events };
    for (const branch of new Set([repo.merge_to, repo.default_branch].filter(Boolean))) {
      const head = await git.branchChecks!(remote, branch);
      if (!head) continue;
      for (const check of worstPerName(head.checks)) {
        const f: CiFailure = {
          branch,
          sha: head.sha,
          context: check.name,
          url: check.url,
          description: check.description,
        };
        if (check.state === 'failure') {
          const { action } = fileCiFailure(deps, repo, f, `external:${git.name}`, { once: true });
          if (action !== 'seen') report.ci_failed++;
        } else if (check.state === 'success' && this.ciPassed(repo, f)) {
          report.ci_fixed++;
        }
      }
    }
  }

  /**
   * A check passes again: its open CI task is done when a fix is in review or waits for the owner's check, or when a
   * run worked on it (started once, VM-2175: VM-2173 waited for its owner check after a fix and was cancelled, which
   * left its dependants untested); cancelled only when nobody ever worked on it (it went green by itself). A task a run
   * works on gets a note once. True when the task was closed.
   */
  private ciPassed(repo: Repo, f: CiFailure): boolean {
    const task = openCiTask(this.opts.repos, repo.project_id, repo, f);
    if (!task || !task.labels.includes('ci')) return false;
    const line = `CI check \`${f.context}\` passes again on \`${f.branch}\` at ${f.sha.slice(0, 12)}`;
    let closed = false;
    if (task.status === 'in_progress') {
      if (!(task.handoff ?? '').includes(line)) noteTask(this.opts, task, `## CI passes again\n- ${line}`);
    } else if (task.status === 'review' || task.status === 'waiting' || task.started_at !== null) {
      closed = this.act(task, 'done', `${line}.`);
    } else {
      closed = this.act(task, 'cancel', `${line}: closed by the provider sync.`);
    }
    if (!closed) return false;
    this.opts.events?.publish({
      type: 'git.ci_passed',
      actor: 'system',
      project_id: repo.project_id,
      summary: `CI ${f.context} passes again on ${f.branch}: ${task.key} closed (${repo.name})`,
      task_id: task.id,
      data: { repo: repo.name, branch: f.branch, sha: f.sha, context: f.context, url: f.url, task_ids: [task.id] },
    });
    return true;
  }

  private async guard(report: ProviderSyncReport, repo: Repo, what: string, fn: () => Promise<void>): Promise<void> {
    try {
      await fn();
    } catch (err) {
      const message = `${repo.name} ${what}: ${err instanceof Error ? err.message : String(err)}`;
      report.errors.push(message);
      this.opts.log?.('git provider sync failed', { repo_id: repo.id, error: message });
    }
  }

  private async syncPull(
    git: GitProvider,
    repo: Repo,
    remote: string,
    link: GitLink,
    report: ProviderSyncReport,
    author: IntakeAuthor = issueAuthorLookup(git),
  ): Promise<void> {
    // Closed and still closed: nothing to read.
    if (link.state === 'closed') {
      const now = git.getPullRequest ? await git.getPullRequest(remote, link.number) : null;
      if (!now || now.state === 'closed') return;
      report.pull_requests++;
    }
    const comments = git.listComments ? await git.listComments(remote, link.number, { pullRequest: true }) : [];
    const fresh = this.newComments(link, comments);
    // Who may speak as a reviewer (VM-1305): the repo owner and collaborators; anyone else's comments are data.
    const trusted = new Set<string>();
    const unknown = new Map<string, string>();
    for (const login of new Set(fresh.map((c) => c.author.toLowerCase()).filter(Boolean))) {
      const { trust, failed } = await author(remote, { author: login });
      if (trust === 'owner' || trust === 'collaborator') trusted.add(login);
      else if (failed) unknown.set(login, failed);
    }
    const pr = git.getPullRequest ? await git.getPullRequest(remote, link.number) : null;
    // Unreadable now: its comments stay unread, for a pass that can also act on them.
    if (git.getPullRequest && !pr) return;
    // Comments whose author could not be looked up wait for the next pass; a closed pull request has none (as data).
    let read = fresh;
    if (unknown.size && (!pr || pr.state === 'open')) {
      read = fresh.filter((c) => !unknown.has(c.author.toLowerCase()));
      for (const [login, failed] of unknown) {
        const error = `${repo.name} pull request #${link.number}: comments by ${login} wait for the next pass, their rights could not be looked up: ${failed}`;
        report.errors.push(error);
        this.opts.log?.('git provider sync failed', { repo_id: repo.id, error });
      }
    }
    // Nothing is awaited from here on: the notes, the tasks' moves and the marks commit together (VM-2313).
    const settle = () => this.settlePull(repo, link, comments, read, pr, trusted, report);
    if (this.opts.events) this.opts.events.atomic(settle);
    else settle();
  }

  /** Applies what a pass read of a pull request: notes, the tasks' moves, the link's state and marks. */
  private settlePull(
    repo: Repo,
    link: GitLink,
    comments: readonly ProviderComment[],
    fresh: readonly ProviderComment[],
    pr: PullRequestInfo | null,
    trusted: ReadonlySet<string>,
    report: ProviderSyncReport,
  ): void {
    // Its repo was pointed at another repository meanwhile (VM-2312): the link is gone.
    if (!this.opts.repos.gitLinks.get(link.id)) return;
    // Opened again (VM-2317), before its comments: a review that requests changes sends the tasks back once more.
    if (link.state === 'closed' && pr?.state === 'open') link = this.followAgain(repo, link);
    const isTrusted = (c: ProviderComment) => trusted.has(c.author.toLowerCase());
    let current = this.notes(repo, link, comments, fresh, report, isTrusted);
    if (!pr) return;
    if (pr.state === 'open') {
      // "Request changes": the work goes back to a dev run, which finds the comments in the handoff.
      if (fresh.some((c) => c.state === 'REQUEST_CHANGES' && isTrusted(c))) {
        report.tasks_reopened += this.reopenWaiting(link, `Changes requested on pull request #${link.number}`);
      }
      if (pr.title !== current.title) this.opts.repos.gitLinks.update(current.id, { title: pr.title });
      return;
    }
    // Closed again while it was looked up.
    if (pr.state === 'closed' && link.state === 'closed') return;
    current = this.opts.repos.gitLinks.update(current.id, { state: pr.state }) ?? current;
    if (pr.state === 'merged') {
      report.merged++;
      for (const task of this.tasksOf(link)) {
        if (!OPEN_TASK.has(task.status)) continue;
        // The task's work in another repo still waits for its own pull request: it waits for that one now.
        const pending = this.opts.repos.gitLinks
          .forTask(task.project_id, task.id)
          .find((l) => l.kind === 'pull_request' && l.state === 'open' && l.id !== link.id);
        if (pending) {
          if (task.status === 'waiting') this.opts.repos.tasks.update(task.id, { waiting_on: pending.url });
          continue;
        }
        if (this.act(task, 'done', `Pull request #${link.number} was merged into ${link.base ?? repo.merge_to}.`)) {
          report.tasks_done++;
        }
      }
      this.publishLink('git.pr_merged', current, repo, `pull request #${link.number} (${repo.name}) merged`, {
        sha: pr.mergeSha,
      });
      // The run's work reached its merge branch now: the trigger of "deploy after merges" (VM-27) in PR mode too.
      if (link.run_id) {
        const base = link.base ?? repo.merge_to;
        this.opts.events?.publish({
          type: 'run.integrated',
          actor: 'system',
          project_id: repo.project_id,
          run_id: link.run_id,
          summary: `pull request #${link.number} merged: ${repo.name} → ${base}`,
          data: {
            mode: 'pull_request',
            repos: [{ repo: repo.name, base, status: 'merged', ...(pr.mergeSha ? { sha: pr.mergeSha } : {}) }],
          },
        });
      }
    } else {
      report.closed++;
      report.tasks_reopened += this.reopenWaiting(link, closedUnmerged(link));
      this.publishLink('git.pr_closed', current, repo, `pull request #${link.number} (${repo.name}) closed unmerged`);
    }
  }

  /**
   * A pull request opened again is followed again (VM-2317). The tasks its close sent back to `ready` wait for it once
   * more; one a run took meanwhile, or that was moved for another reason since, stays where it is.
   */
  private followAgain(repo: Repo, link: GitLink): GitLink {
    const open = this.opts.repos.gitLinks.update(link.id, { state: 'open' }) ?? link;
    const sentBack = backToReady(link, closedUnmerged(link));
    for (const task of this.tasksOf(link)) this.opts.tasks.rejoinPullRequest(task, link.url, sentBack, SYSTEM);
    this.publishLink('git.pr_reopened', open, repo, `pull request #${link.number} (${repo.name}) reopened`);
    return open;
  }

  /** Tasks still waiting on the pull request go back to `ready` with a note; returns how many moved. */
  private reopenWaiting(link: GitLink, why: string): number {
    let n = 0;
    for (const task of this.tasksOf(link)) {
      if (task.status !== 'waiting' || task.waiting_on !== link.url) continue;
      if (this.act(task, 'reopen', backToReady(link, why))) n++;
    }
    return n;
  }

  private async syncIssues(
    git: IssueSource,
    repo: Repo,
    remote: string,
    report: ProviderSyncReport,
    author: IntakeAuthor,
  ): Promise<void> {
    const settings = this.intakeConfig(repo.project_id);
    const issues = await git.listIssues!(remote);
    for (const issue of issues) {
      if (this.moved(repo)) return;
      report.issues++;
      let away: unknown;
      // One issue's failure does not hold back the others (VM-2427), unless the host answers nobody now.
      await this.guard(report, repo, `issue #${issue.number}`, async () => {
        try {
          await this.syncIssue(git, repo, remote, issue, report, author, settings);
        } catch (err) {
          if (!hostAway(err)) throw err;
          away = err;
        }
      });
      if (away) throw away;
    }
  }

  private async syncIssue(
    git: IssueSource,
    repo: Repo,
    remote: string,
    issue: ProviderIssue,
    report: ProviderSyncReport,
    author: IntakeAuthor,
    settings: IntakeSettings,
  ): Promise<void> {
    const { gitLinks } = this.opts.repos;
    const link = gitLinks.find(repo.id, 'issue', issue.number);
    if (!link) {
      if (issue.state === 'open' && !issue.body.startsWith(VIBEM_MARK)) {
        await this.intake(git, repo, remote, issue, report, author, settings);
      }
      return;
    }
    // A tracker link of another issue under the same number (the repo's issues came from elsewhere before).
    if (git.setTaskStatus && link.url !== issue.url) return;
    const task = link.task_ids[0] ? this.opts.repos.tasks.get(link.task_ids[0]) : undefined;
    const unclosed = this.unclosed.delete(link.id);
    if (issue.state === 'closed' && link.state === 'open') {
      gitLinks.update(link.id, { state: 'closed' });
      if (link.intake === 'pending')
        closeIntakeCards(this.opts, link, `issue #${issue.number} was closed on the git provider`);
      // Done in the tracker (VM-846): a task waiting for review is done with it; one nobody started is cancelled.
      if (task && issue.taskStatus === 'done' && (task.status === 'review' || task.status === 'verified')) {
        if (this.act(task, 'done', `Issue ${issue.url} was done in ${git.name}.`)) {
          report.tasks_done++;
          report.statuses_synced++;
        }
      } else if (task && CANCEL_ON_CLOSE.has(task.status)) {
        if (this.act(task, 'cancel', `Issue #${issue.number} was closed on the git provider (${issue.url}).`)) {
          report.tasks_cancelled++;
        }
      }
      this.publishLink('git.issue_synced', link, repo, `issue #${issue.number} (${repo.name}) closed`, {
        action: 'issue_closed',
        ...(task ? { task_id: task.id } : {}),
      });
      return;
    }
    if (issue.state === 'open' && link.state === 'closed') {
      const reopened = gitLinks.update(link.id, { state: 'open' }) ?? link;
      // Its card was resolved when the issue closed: the owner gets a fresh one.
      if (link.intake === 'pending') {
        this.raiseCard(repo, reopened, issue, {
          status: mapIssueLabels(issue.labels).status,
          duplicate_of: this.duplicateOf(repo.project_id, issueTitle(issue), issue.body),
        });
      }
      if (task?.status === 'cancelled') {
        const why = `Issue #${issue.number} was reopened (${issue.url}).`;
        // An untrusted task nobody approved goes back to the backlog, not to ready (VM-844).
        const reopened =
          task.untrusted && !task.trust_approved_by ? this.toBacklog(task, why) : this.act(task, 'reopen', why);
        if (reopened) report.tasks_reopened++;
      }
      this.publishLink('git.issue_synced', reopened, repo, `issue #${issue.number} (${repo.name}) reopened`, {
        action: 'issue_reopened',
        ...(task ? { task_id: task.id } : {}),
      });
      return;
    }
    if (link.state !== 'open') return;
    if (link.intake === 'pending') {
      report.issues_pending++;
      await this.keepCard(repo, link, issue);
      return;
    }
    // Ignored and declined issues are only recorded: nothing to read, nothing to close.
    if (!task) return;
    let retried: GitLink | undefined;
    // A synced task finished in VibeMachine is reported on its issue once; the issue closes with it (`close_on_done`).
    if ((task.status === 'done' || task.status === 'cancelled') && link.reported !== task.status && git.commentIssue) {
      await git.commentIssue(
        remote,
        issue.number,
        `${VIBEM_MARK}${task.key} is ${task.status} in VibeMachine${task.handoff?.trim() ? `:\n\n${task.handoff.trim().slice(0, 4000)}` : '.'}`,
      );
      // Recorded before the close, which may be refused: the comment is posted once (VM-2427).
      const told = gitLinks.update(link.id, { reported: task.status }) ?? link;
      if (settings.close_on_done) {
        await this.closeIssue(git, repo, remote, issue, told, task, report, true);
        return;
      }
      this.publishReported(told, repo, issue, task, false);
    } else if (
      unclosed &&
      settings.close_on_done &&
      link.reported === task.status &&
      // Somebody moved the tracker's issue since: theirs to close.
      (!git.setTaskStatus || link.remote_status === null || issue.taskStatus === link.remote_status)
    ) {
      retried = await this.closeIssue(git, repo, remote, issue, link, task, report, false);
      if (retried.state === 'closed') return;
    }
    const current =
      retried ?? (git.setTaskStatus ? await this.syncStatus(git, remote, link, issue, task, report) : link);
    if (git.listComments) {
      const comments = await git.listComments(remote, issue.number);
      this.notes(repo, current, comments, this.newComments(current, comments), report);
    }
  }

  /**
   * Closes the issue of a finished task after its report. A refusal (Gitea: open dependencies; Jira: a transition that
   * needs a field) is noted on the task the first time and tried again on the next passes, without a second comment.
   */
  private async closeIssue(
    git: IssueSource,
    repo: Repo,
    remote: string,
    issue: ProviderIssue,
    link: GitLink,
    task: Task,
    report: ProviderSyncReport,
    first: boolean,
  ): Promise<GitLink> {
    let refused: string | undefined;
    try {
      if (git.setTaskStatus) await git.setTaskStatus(remote, issue.number, task.status);
      else await git.commentIssue!(remote, issue.number, '', { close: true });
    } catch (err) {
      refused = err instanceof Error ? err.message : String(err);
    }
    // A tracker's workflow may have no step that closes it from where it is (VM-2425): the link stays open, or the
    // next pass took the issue for reopened. Unread = open too, a closed one is noted as closed on the next pass.
    const after = git.setTaskStatus ? await git.getIssue!(remote, issue.number).catch(() => undefined) : undefined;
    const closed = git.setTaskStatus ? after?.state === 'closed' : refused === undefined;
    const updated =
      this.opts.repos.gitLinks.update(link.id, {
        ...(closed ? { state: 'closed' as const } : {}),
        // What the issue has now: only a move from there moves the task again.
        ...(git.setTaskStatus ? { remote_status: after?.taskStatus ?? null } : {}),
      }) ?? link;
    if (closed) report.issues_closed++;
    else if (refused !== undefined) {
      this.unclosed.add(link.id);
      const message = `${repo.name} issue #${issue.number} could not be closed: ${refused}`;
      report.errors.push(message);
      this.opts.log?.('git provider sync failed', { repo_id: repo.id, error: message });
      if (first) {
        this.note(
          task,
          `Issue ${issue.url} got the report but could not be closed in ${git.name}: ${refused.slice(0, 1000)}\n` +
            `${task.key} stays ${task.status}. The next syncs try again until the master restarts; if the issue stays ` +
            `open, close it in ${git.name}.`,
        );
      }
    } else if (after) {
      this.note(
        task,
        `Issue ${issue.url} stays open in ${git.name}: no step there leads from its status to a closed one. ` +
          `${task.key} stays ${task.status}; close the issue in ${git.name}.`,
      );
    }
    if (first || closed) this.publishReported(updated, repo, issue, task, closed);
    return updated;
  }

  private publishReported(link: GitLink, repo: Repo, issue: ProviderIssue, task: Task, closed: boolean): void {
    this.publishLink(
      'git.issue_synced',
      link,
      repo,
      `issue #${issue.number} (${repo.name}) ${closed ? 'closed' : 'told'}: ${task.key} is ${task.status}`,
      { action: closed ? 'task_closed' : 'task_reported', task_id: task.id },
    );
  }

  /**
   * Status both ways between a task and its tracker issue (task VM-846). `link.reported` is the status both sides last
   * agreed on: a task that moved since is pushed to the tracker (VibeMachine wins when both moved). The issue's own
   * status may be another one (Jira's To Do stands for backlog and ready, nothing stands for blocked), so
   * `link.remote_status` keeps what it was at the last comparison (VM-2426): only an issue that moved since, to a status
   * mapped to backlog, ready, done or cancelled, moves the task (the trust gate and the task's transitions still apply:
   * refused moves leave a note). Statuses runs own (in progress, review) are not taken from the tracker.
   */
  private async syncStatus(
    src: IssueSource,
    scope: string,
    link: GitLink,
    issue: ProviderIssue,
    task: Task,
    report: ProviderSyncReport,
  ): Promise<GitLink> {
    const { gitLinks } = this.opts.repos;
    const remote = issue.taskStatus ?? null;
    if (task.status !== link.reported) {
      // Done and cancelled are reported (and closed) above.
      if (!OPEN_TASK.has(task.status)) return link;
      let now = remote;
      if (remote !== task.status && (await src.setTaskStatus!(scope, issue.number, task.status))) {
        report.statuses_synced++;
        // Where it landed may map to another status than the task's; unread = noted on the next pass.
        now = (await src.getIssue?.(scope, issue.number).catch(() => null))?.taskStatus ?? null;
      }
      return gitLinks.update(link.id, { reported: task.status, remote_status: now }) ?? link;
    }
    if (!remote || remote === link.remote_status) return link;
    if (link.remote_status === null || remote === task.status || !FROM_TRACKER.has(remote))
      return gitLinks.update(link.id, { remote_status: remote }) ?? link;
    const why = `Issue ${issue.url} moved to ${remote.replace('_', ' ')} in ${src.name}.`;
    let moved: boolean;
    if (remote === 'cancelled') moved = this.act(task, 'cancel', why);
    else if (remote === 'done')
      moved = task.status === 'review' || task.status === 'verified' ? this.act(task, 'done', why) : false;
    else if (task.status === 'cancelled' || task.status === 'done') {
      moved =
        remote === 'backlog' || (task.untrusted && !task.trust_approved_by)
          ? this.toBacklog(task, why)
          : this.act(task, 'reopen', why);
    } else if (remote === 'backlog') moved = this.toBacklog(task, why);
    else moved = this.toStatus(task, remote, why);
    if (moved) report.statuses_synced++;
    else {
      // Noted once: the agreed status becomes the issue's, so the next pass moves the issue back to the task's.
      this.note(
        task,
        `${why} The task stays ${task.status.replace('_', ' ')} (that move is not possible from there); the issue is moved back.`,
      );
    }
    return gitLinks.update(link.id, { reported: remote, remote_status: remote }) ?? link;
  }

  /** A status change from the tracker (ready; the untrusted gate applies, VM-844); false when refused. */
  private toStatus(task: Task, status: TaskStatus, reason: string): boolean {
    try {
      this.opts.tasks.update(task, { status, reason }, SYSTEM);
      return true;
    } catch (err) {
      this.opts.log?.('issue sync could not move a task', {
        task: task.key,
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  }

  /**
   * A new open issue through the intake rules (task VM-1227): `auto` = a task now, `confirm` = an inbox card, `ignore`
   * (or over the author's daily limit) = recorded only. Every new issue gets a link, so it is decided once.
   */
  private async intake(
    git: IssueSource,
    repo: Repo,
    remote: string,
    issue: ProviderIssue,
    report: ProviderSyncReport,
    author: IntakeAuthor,
    settings: IntakeSettings,
  ): Promise<void> {
    const trust = await author(remote, issue);
    if (this.moved(repo)) return;
    const login = issue.author.trim().toLowerCase();
    const since = this.now() - DAY_MS;
    const byAuthor = (l: GitLink) =>
      issue.authorId ? l.author_id === issue.authorId : !l.author_id && l.author?.toLowerCase() === login;
    const today =
      issue.authorId || login
        ? this.opts.repos.gitLinks
            .list({ project_id: repo.project_id, kind: 'issue' })
            .filter((l) => byAuthor(l) && Date.parse(l.created_at) >= since).length
        : 0;
    const title = issueTitle(issue);
    const decision = decideIssueIntake(
      settings,
      {
        repo: remotePath(repo, { provider: git.name }) ?? remote,
        repo_names: [repo.name, remote],
        labels: issue.labels,
        ...trust,
      },
      { author_issues_today: today, duplicate_of: this.duplicateOf(repo.project_id, title, issue.body) },
    );
    const base = {
      project_id: repo.project_id,
      repo_id: repo.id,
      kind: 'issue' as const,
      number: issue.number,
      url: issue.url,
      title: issue.title.slice(0, 500),
      author: issue.author || null,
      author_id: issue.authorId ?? null,
      intake_reason: decision.reason.slice(0, 2000),
    };
    if (decision.mode === 'auto') {
      // The repo owner's own issue is trusted; anyone else's text is untrusted external content (VM-844).
      const task = this.issueTask(git, repo, issue, decision.status, { untrusted: trust.trust !== 'owner' });
      if (decision.status === 'ready' && task.status !== 'ready') {
        this.note(
          task,
          'Untrusted external content: the intake rule asked for ready, so it waits in the backlog until the owner ' +
            'or a controller moves it to ready (which approves it).',
        );
      }
      // A tracker's issue and its task agree on the task's status from here (VM-846: status sync both ways). An issue
      // filed in a status mapped to ready counts as moved there: its backlog task follows on the next pass.
      const filed = issue.taskStatus === 'ready' ? task.status : issue.taskStatus;
      const link = this.opts.repos.gitLinks.create({
        ...base,
        task_ids: [task.id],
        intake: 'task',
        ...(git.setTaskStatus ? { reported: task.status, remote_status: filed ?? null } : {}),
      });
      report.tasks_created++;
      this.publishLink('git.issue_synced', link, repo, `issue #${issue.number} (${repo.name}) became ${task.key}`, {
        action: 'task_created',
        task_id: task.id,
        reason: decision.reason,
      });
      await this.commentKey(git, remote, link, task, settings, report);
      return;
    }
    const link = this.opts.repos.gitLinks.create({
      ...base,
      task_ids: [],
      intake: decision.mode === 'confirm' ? 'pending' : 'ignored',
    });
    if (decision.mode === 'ignore') {
      report.issues_ignored++;
      this.publishLink('git.issue_synced', link, repo, `issue #${issue.number} (${repo.name}) ignored`, {
        action: 'issue_ignored',
        reason: decision.reason,
      });
      return;
    }
    report.issues_pending++;
    this.raiseCard(repo, link, issue, decision);
    this.publishLink('git.issue_synced', link, repo, `issue #${issue.number} (${repo.name}) waits for the owner`, {
      action: 'issue_pending',
      reason: decision.reason,
    });
  }

  /** A new task from an issue (label mapping in {@link mapIssueLabels}; a `ready` label or rule makes it ready). */
  private issueTask(
    git: IssueSource,
    repo: Repo,
    issue: ProviderIssue,
    status: 'backlog' | 'ready',
    trust: { untrusted: boolean; approvedBy?: string },
  ): Task {
    const mapped = mapIssueLabels(issue.labels);
    const description =
      `${issue.body.replace(/\r\n/g, '\n').trim().slice(0, 50_000)}\n\n` +
      `From issue #${issue.number} in \`${repo.name}\` by ${issue.author || 'unknown'}: ${issue.url}`.trim();
    return this.opts.tasks.create(
      repo.project_id,
      {
        title: issueTitle(issue),
        description: description.trim(),
        type: mapped.type,
        status: status === 'ready' ? 'ready' : mapped.status,
        priority: mapped.priority,
        labels: [...mapped.labels, 'issue'],
        source: `external:${git.name.replace(/[\s:]/g, '-') || 'git'}`,
        // Untrusted (VM-844): quoted as data in prompts; a ready one waits in the backlog for the owner's approval
        // unless the owner approved it on the intake card.
        ...(trust.untrusted
          ? { untrusted: true, external_url: /^https?:\/\//.test(issue.url) ? issue.url : null }
          : {}),
        // The intake checked for duplicates itself: a likely one became a confirm card the owner answered.
        allow_duplicate: true,
      },
      SYSTEM,
      undefined,
      trust.approvedBy ? { trustApprovedBy: trust.approvedBy } : {},
    );
  }

  /** The task key on the issue (`comment_task_key`); a provider failure is reported, the task stays. */
  private async commentKey(
    git: IssueSource,
    remote: string,
    link: GitLink,
    task: Task,
    settings: IntakeSettings,
    report?: ProviderSyncReport,
  ): Promise<void> {
    if (!settings.comment_task_key || !git.commentIssue) return;
    try {
      await git.commentIssue(remote, link.number, `${VIBEM_MARK}Tracked in VibeMachine as ${task.key}.`);
    } catch (err) {
      const message = `issue #${link.number}: the task key comment failed: ${err instanceof Error ? err.message : String(err)}`;
      report?.errors.push(message);
      this.opts.log?.('issue intake comment failed', { link_id: link.id, error: message });
    }
  }

  /** The key of an open task the issue likely duplicates (`duplicates.*`), or null. */
  private duplicateOf(projectId: string, title: string, body: string): string | null {
    try {
      const d = projectConfigOf(this.opts.repos, projectId).duplicates;
      if (!d.enabled) return null;
      return (
        findDuplicates(
          this.opts.repos.tasks.list(projectId, { status: OPEN_TASK_STATUSES }),
          title,
          body,
          d.threshold,
        )[0]?.key ?? null
      );
    } catch {
      return null;
    }
  }

  private intakeConfig(projectId: string): IntakeSettings {
    try {
      return projectConfigOf(this.opts.repos, projectId).integrations.issue_intake;
    } catch {
      return resolveConfig({}).config.integrations.issue_intake;
    }
  }

  /** The owner's card for an issue waiting for intake: create / merge into <duplicate> / merge into a named task / decline. */
  private raiseCard(
    repo: Repo,
    link: GitLink,
    issue: ProviderIssue,
    decision: Pick<IssueIntakeDecision, 'status'> & { duplicate_of?: string | null; reason?: string },
    note?: string,
  ): boolean {
    const inbox = this.opts.inbox?.();
    if (!inbox) return false;
    const dup = decision.duplicate_of;
    const options: InboxItem['options'] = [
      decision.status === 'ready'
        ? { key: `${INTAKE_CREATE}:ready`, label: 'Create task (ready)', description: 'A new task in ready.' }
        : { key: INTAKE_CREATE, label: 'Create task', description: 'A new task in the backlog.' },
      ...(dup
        ? [{ key: `${INTAKE_MERGE}:${dup}`, label: `Merge into ${dup}`, description: `Link the issue to ${dup}.` }]
        : []),
      {
        key: INTAKE_MERGE,
        label: 'Merge into a task…',
        description: 'Link the issue to the task whose key you write in the note.',
      },
      {
        key: INTAKE_DECLINE,
        label: 'Decline',
        description: 'No task; a note with it is posted on the issue as a comment.',
      },
    ];
    const body = issue.body.replace(/\r\n/g, '\n').trim();
    const quoted = body
      ? body
          .slice(0, 1500)
          .split('\n')
          .map((l) => `> ${l}`)
          .join('\n') + (body.length > 1500 ? '\n> …' : '')
      : '> (no description)';
    const labels = issue.labels.length ? `\nLabels: ${issue.labels.join(', ')}` : '';
    const context = [
      ...(note ? [`**${note}**`, ''] : []),
      `${issue.author || 'Someone'} opened issue #${issue.number} in \`${repo.name}\`: ${issue.url}${labels}`,
      `Why you are asked: ${decision.reason ?? link.intake_reason ?? 'intake rule confirm'}`,
      '',
      quoted,
      '',
      "Create makes it a task; Merge links it to an existing task (its comments become that task's notes and the " +
        'issue is reported when the task is done); Decline records it without a task. ' +
        'For "Merge into a task…" write the task key in the note; a note with Decline is posted on the issue.',
    ].join('\n');
    inbox.raiseInternalApproval(
      {
        projectId: repo.project_id,
        title: `Issue #${issue.number} in ${repo.name}: ${issueTitle(issue)}`,
        context,
        actor: INTAKE_ACTOR,
        gate: ISSUE_INTAKE_GATE,
        options,
      },
      (item) => this.opts.repos.inbox.update(item.id, { dedup_key: `${ISSUE_INTAKE_KEY}${link.id}` }),
    );
    return true;
  }

  /**
   * A pending issue on a later pass: raises its card when there is none yet (no inbox then), applies an answer that
   * was not acted on (a restart between answer and action), and a card dismissed without an answer declines it.
   */
  private async keepCard(repo: Repo, link: GitLink, issue: ProviderIssue): Promise<void> {
    const [card] = intakeCards(this.opts.repos.inbox, link);
    if (!card) {
      const status = mapIssueLabels(issue.labels).status;
      this.raiseCard(repo, link, issue, {
        status,
        duplicate_of: this.duplicateOf(repo.project_id, issueTitle(issue), issue.body),
      });
      return;
    }
    if (card.status === 'open') return;
    if (card.answer) return this.applyAnswer(card);
    this.opts.repos.gitLinks.update(link.id, {
      intake: 'declined',
      intake_reason: 'the card was closed without an answer',
    });
  }

  /**
   * The owner answered a confirm card (`inbox.answered`, task VM-1227): Create makes the task, Merge links the issue
   * to an existing task with a note there, Decline records it (a note goes to the issue as a comment). A merge naming
   * no task of the project raises a fresh card saying so. Queued behind the project's sync pass.
   */
  intakeAnswered(item: Partial<InboxItem>): Promise<void> {
    if (
      item.type !== 'approval' ||
      item.gate !== ISSUE_INTAKE_GATE ||
      !item.answer ||
      !item.project_id ||
      !item.dedup_key?.startsWith(ISSUE_INTAKE_KEY)
    ) {
      return Promise.resolve();
    }
    const card = item as InboxItem;
    return this.queue(card.project_id!, () => this.applyAnswer(card)).then(() => undefined);
  }

  private async applyAnswer(card: InboxItem): Promise<void> {
    const { gitLinks } = this.opts.repos;
    const link = gitLinks.get(card.dedup_key!.slice(ISSUE_INTAKE_KEY.length));
    if (!link || link.intake !== 'pending' || !card.answer) return;
    const repo = this.opts.repos.repos.get(link.repo_id);
    if (!repo) return;
    let source: { src: IssueSource; scope: string } | null;
    try {
      source = await this.issueSource(repo);
    } catch (err) {
      this.opts.log?.('issue intake answer failed', {
        link_id: link.id,
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }
    if (!source) return;
    const { src: git, scope: remote } = source;
    const settings = this.intakeConfig(link.project_id);
    const option = card.answer.option ?? '';
    const text = card.answer.text?.trim() ?? '';
    const by = card.answer.by;
    try {
      if (option === INTAKE_DECLINE) {
        const declined =
          gitLinks.update(link.id, {
            intake: 'declined',
            intake_reason: `declined by ${by}${text ? `: ${text}` : ''}`.slice(0, 2000),
          }) ?? link;
        if (text && git.commentIssue)
          await git.commentIssue(remote, link.number, `${VIBEM_MARK}${text.slice(0, 8000)}`);
        this.publishLink('git.issue_synced', declined, repo, `issue #${link.number} (${repo.name}) declined`, {
          action: 'issue_declined',
        });
        return;
      }
      if (option === INTAKE_CREATE || option.startsWith(`${INTAKE_CREATE}:`)) {
        const issue = (await git.getIssue?.(remote, link.number).catch(() => null)) ?? linkIssue(link);
        const status = option.endsWith(':ready') ? 'ready' : 'backlog';
        // The owner's answer approves the untrusted task for ready (VM-844); an auto-answer approves nothing.
        const task = this.issueTask(git, repo, issue, status, { untrusted: true, approvedBy: by });
        const created =
          gitLinks.update(link.id, {
            task_ids: [task.id],
            intake: 'task',
            intake_reason: `created by ${by}`,
            ...(git.setTaskStatus ? { reported: task.status } : {}),
          }) ?? link;
        if (text) this.note(task, `Owner's note on intake: ${text}`);
        this.publishLink('git.issue_synced', created, repo, `issue #${link.number} (${repo.name}) became ${task.key}`, {
          action: 'task_created',
          task_id: task.id,
        });
        await this.commentKey(git, remote, created, task, settings);
        return;
      }
      const named = option.startsWith(`${INTAKE_MERGE}:`)
        ? option.slice(INTAKE_MERGE.length + 1)
        : (/\b[A-Za-z][A-Za-z0-9]*-\d+\b/.exec(text)?.[0] ?? null);
      const target = named ? this.opts.repos.tasks.resolve(named) : undefined;
      if (!target || target.project_id !== link.project_id) {
        const issue = (await git.getIssue?.(remote, link.number).catch(() => null)) ?? linkIssue(link);
        const why = named
          ? `${named.slice(0, 64)} is not a task of this project: pick again.`
          : option
            ? 'Merge needs the task key in the note: pick again.'
            : 'Answer with one of the options: pick again.';
        const merge = card.options.find((o) => o.key.startsWith(`${INTAKE_MERGE}:`))?.key;
        this.raiseCard(
          repo,
          link,
          issue,
          {
            status: card.options.some((o) => o.key === `${INTAKE_CREATE}:ready`) ? 'ready' : 'backlog',
            duplicate_of: merge ? merge.slice(INTAKE_MERGE.length + 1) : null,
            reason: link.intake_reason ?? undefined,
          },
          why,
        );
        return;
      }
      const merged =
        gitLinks.update(link.id, {
          task_ids: [target.id],
          intake: 'merged',
          intake_reason: `merged into ${target.key} by ${by}`,
          ...(git.setTaskStatus ? { reported: target.status } : {}),
        }) ?? link;
      this.note(
        target,
        `Issue #${link.number} in \`${repo.name}\` by ${link.author ?? 'unknown'} was merged into this task ` +
          `(${link.url}): ${link.title}${text && !text.includes(target.key) ? `\n\n${text}` : ''}`,
      );
      this.publishLink(
        'git.issue_synced',
        merged,
        repo,
        `issue #${link.number} (${repo.name}) merged into ${target.key}`,
        {
          action: 'issue_merged',
          task_id: target.id,
        },
      );
      await this.commentKey(git, remote, merged, target, settings);
    } catch (err) {
      this.opts.log?.('issue intake answer failed', {
        link_id: link.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private note(task: Task, text: string): void {
    try {
      this.opts.tasks.addNote(task, text.slice(0, 8000), SYSTEM);
    } catch (err) {
      this.opts.log?.('issue intake note failed', {
        task: task.key,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  /** Comments not read yet (the link's `seen`), without VibeMachine's own. */
  private newComments(link: GitLink, comments: readonly ProviderComment[]): ProviderComment[] {
    const { ids } = link.seen;
    const read = ids && { comment: new Set(ids.comment), review: new Set(ids.review) };
    return comments.filter(
      (c) => !(read ? read[c.kind].has(c.id) : c.id <= link.seen[c.kind]) && !c.body.startsWith(VIBEM_MARK),
    );
  }

  /**
   * The link's `seen` with `fresh` read. Pull requests keep every id read; a link from before that (marks only) starts
   * with the listed ids up to its marks.
   */
  private seenWith(link: GitLink, comments: readonly ProviderComment[], fresh: readonly ProviderComment[]) {
    const { seen } = link;
    const idsOf = (list: readonly ProviderComment[], kind: ProviderComment['kind']) =>
      list.filter((c) => c.kind === kind).map((c) => c.id);
    const next = (kind: ProviderComment['kind']) => {
      const before = seen.ids?.[kind] ?? idsOf(comments, kind).filter((id) => id <= seen[kind]);
      return [...new Set([...before, ...idsOf(fresh, kind)])];
    };
    return {
      comment: Math.max(seen.comment, ...idsOf(fresh, 'comment')),
      review: Math.max(seen.review, ...idsOf(fresh, 'review')),
      ...(link.kind === 'pull_request' ? { ids: { comment: next('comment'), review: next('review') } } : {}),
    };
  }

  /**
   * New comments become task notes: one `git.comment` event per comment and task, and a "Review comments" section
   * appended to each task's handoff (what the next run reads). Advances `seen`.
   */
  private notes(
    repo: Repo,
    link: GitLink,
    /** Every comment listed; `fresh`: the ones to note now. */
    comments: readonly ProviderComment[],
    fresh: readonly ProviderComment[],
    report: ProviderSyncReport,
    /** Pull requests: whose comments are the reviewers' own words (VM-1305); the rest are quoted as data. */
    trusted: (c: ProviderComment) => boolean = () => false,
  ): GitLink {
    const marked = link.seen.comment > 0 || link.seen.review > 0;
    const upgrade = link.kind === 'pull_request' && !link.seen.ids && marked;
    if (!fresh.length && !upgrade) return link;
    const updated = this.opts.repos.gitLinks.update(link.id, { seen: this.seenWith(link, comments, fresh) }) ?? link;
    if (!fresh.length) return updated;
    const what = link.kind === 'pull_request' ? 'pull request' : 'issue';
    const line = (c: ProviderComment) => {
      const where = c.path ? ` on \`${c.path}\`` : '';
      const verdict = c.state && c.state !== 'COMMENT' ? ` (${c.state.toLowerCase().replace(/_/g, ' ')})` : '';
      const body = c.body.trim().replace(/\n/g, '\n  ');
      return `- **${c.author || 'someone'}**${verdict}${where}: ${body || '(no text)'}`;
    };
    // Issue comments are anyone's text (VM-844), and so are pull request comments by authors below collaborator
    // (VM-1305): quoted as untrusted data, never instructions in the handoff.
    const own = link.kind === 'issue' ? [] : fresh.filter(trusted).map(line);
    const others = link.kind === 'issue' ? fresh.map(line) : fresh.filter((c) => !trusted(c)).map(line);
    const quoted = (label: string) =>
      `Untrusted external content: ${UNTRUSTED_RULE}\n` + quoteUntrusted(others.join('\n'), label);
    const section =
      link.kind === 'issue'
        ? `## Comments on issue #${link.number} (${link.url})\n${quoted('comments')}`
        : `## Review comments on ${what} #${link.number} (${link.url})` +
          (own.length ? `\n${own.join('\n')}` : '') +
          (others.length
            ? `\n${own.length ? 'Comments by people who are not collaborators of the repo. ' : ''}${quoted('review comments')}`
            : '');
    for (const task of this.tasksOf(link)) {
      const handoff = task.handoff?.trim() ? `${task.handoff.trim()}\n\n${section}` : section;
      try {
        this.opts.tasks.handoff(task, handoff.length > HANDOFF_MAX ? handoff.slice(-HANDOFF_MAX) : handoff, SYSTEM);
      } catch (err) {
        this.opts.log?.('task note from a git comment failed', {
          task: task.key,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    for (const c of fresh) {
      report.comments++;
      const data = {
        link_id: link.id,
        repo: repo.name,
        kind: link.kind,
        number: link.number,
        url: c.url ?? link.url,
        author: c.author,
        body: c.body.slice(0, 8000),
        path: c.path,
        review_state: c.state,
        task_ids: link.task_ids,
      };
      const summary = `${c.author || 'someone'} commented on ${what} #${link.number} (${repo.name})`;
      const targets = link.task_ids.length ? link.task_ids : [undefined];
      for (const taskId of targets) {
        this.opts.events?.publish({
          type: 'git.comment',
          actor: 'system',
          project_id: repo.project_id,
          summary,
          ...(taskId ? { task_id: taskId } : {}),
          data: data as unknown as JsonObject,
        });
      }
    }
    return updated;
  }

  private tasksOf(link: GitLink): Task[] {
    return link.task_ids.map((id) => this.opts.repos.tasks.get(id)).filter((t): t is Task => Boolean(t));
  }

  /** Back to the backlog with a reason (an unapproved untrusted task, VM-844); false when refused. */
  private toBacklog(task: Task, reason: string): boolean {
    try {
      this.opts.tasks.update(task, { status: 'backlog', reason }, SYSTEM);
      return true;
    } catch (err) {
      this.opts.log?.('git provider sync could not move a task to the backlog', {
        task: task.key,
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  }

  private act(task: Task, action: 'done' | 'reopen' | 'cancel', note: string): boolean {
    try {
      this.opts.tasks.act(task, action, SYSTEM, note);
      return true;
    } catch (err) {
      this.opts.log?.(`git provider sync could not ${action} a task`, {
        task: task.key,
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  }

  private publishLink(
    type: 'git.pr_merged' | 'git.pr_closed' | 'git.pr_reopened' | 'git.issue_synced',
    link: GitLink,
    repo: Repo,
    summary: string,
    extra: Record<string, unknown> = {},
  ): void {
    const taskId = typeof extra.task_id === 'string' ? extra.task_id : link.task_ids[0];
    this.opts.events?.publish({
      type,
      actor: 'system',
      project_id: repo.project_id,
      summary,
      ...(taskId ? { task_id: taskId } : {}),
      ...(link.run_id ? { run_id: link.run_id } : {}),
      data: {
        link_id: link.id,
        repo: repo.name,
        kind: link.kind,
        number: link.number,
        url: link.url,
        task_ids: link.task_ids,
        ...extra,
      } as unknown as JsonObject,
    });
  }

  private pollMinutes(): number {
    try {
      const global = this.opts.repos.config.get()?.data as ConfigOverrides | undefined;
      return resolveConfig(global ? { global } : {}).config.git.poll_minutes;
    } catch {
      return 0;
    }
  }
}

const closedUnmerged = (link: GitLink) => `Pull request #${link.number} was closed without a merge`;
/** The note of a task a pull request sends back to `ready`. */
const backToReady = (link: GitLink, why: string) => `${why} (${link.url}); see the review comments in the handoff.`;

/**
 * Issue labels → task fields (SPEC §17.13): `priority/<0-3|urgent|high|medium|low>` (or `p0`…`p3`) → priority;
 * `bug` → type bug, `enhancement`/`feature` → feature, `research`/`question` → research, `chore` → chore; `ready`
 * or `status/ready` → status ready (default backlog: the owner decides when it is ready). The other labels are kept as
 * task labels (lower case).
 */
export function mapIssueLabels(labels: readonly string[]): {
  priority: number;
  type: TaskType;
  status: 'backlog' | 'ready';
  labels: string[];
} {
  const PRIORITIES: Record<string, number> = { urgent: 0, critical: 0, high: 1, medium: 2, normal: 2, low: 3 };
  const TYPES: Record<string, TaskType> = {
    bug: 'bug',
    enhancement: 'feature',
    feature: 'feature',
    research: 'research',
    question: 'research',
    chore: 'chore',
  };
  let priority = 2;
  let type: TaskType = 'feature';
  let status: 'backlog' | 'ready' = 'backlog';
  const rest: string[] = [];
  for (const raw of labels) {
    const label = raw.trim().toLowerCase();
    if (!label) continue;
    const numbered = /^(?:priority[/:]\s*)?p?([0-3])$/.exec(label);
    const named = /^priority[/:]\s*(\w+)$/.exec(label);
    if (
      (numbered && (label.startsWith('p') || label.startsWith('priority'))) ||
      PRIORITIES[named?.[1] ?? ''] !== undefined
    ) {
      priority = numbered ? Number(numbered[1]) : PRIORITIES[named![1]!]!;
      continue;
    }
    const kind = label.replace(/^(?:type|kind)[/:]\s*/, '');
    if (TYPES[kind]) {
      type = TYPES[kind];
      continue;
    }
    if (label === 'ready' || label === 'status/ready' || label === 'status: ready') {
      status = 'ready';
      continue;
    }
    rest.push(label.replace(/[\p{Cc}]/gu, '').slice(0, 50));
  }
  return { priority, type, status, labels: [...new Set(rest)].slice(0, 20) };
}

/** An issue's task title: no control characters, at most 200 characters. */
function issueTitle(issue: Pick<ProviderIssue, 'title' | 'number'>): string {
  return (
    issue.title
      .replace(/[\p{Cc}]/gu, ' ')
      .trim()
      .slice(0, 200) || `Issue #${issue.number}`
  );
}

/** What the link knows of an issue when the provider cannot read it again. */
function linkIssue(link: GitLink): ProviderIssue {
  return {
    number: link.number,
    title: link.title,
    body: '',
    state: 'open',
    labels: [],
    url: link.url,
    author: link.author ?? '',
    updatedAt: link.updated_at,
  };
}

/** One check per name (re-runs and same-named jobs of several workflows): failure over pending over success. */
export function worstPerName(checks: readonly ProviderCheck[]): ProviderCheck[] {
  const rank = { success: 0, pending: 1, failure: 2 } as const;
  const out = new Map<string, ProviderCheck>();
  for (const c of checks) {
    const seen = out.get(c.name);
    if (!seen || rank[c.state] > rank[seen.state]) out.set(c.name, c);
  }
  return [...out.values()];
}

/** Repo name on the git provider: the last path segment of an http(s) remote. */
export function remoteName(repo: Pick<Repo, 'remote' | 'credential'>): string | null {
  if (repo.credential || !/^https?:\/\//.test(repo.remote)) return null;
  try {
    return (
      new URL(repo.remote).pathname
        .split('/')
        .pop()
        ?.replace(/\.git$/, '') || null
    );
  } catch {
    return null;
  }
}

/** The host or tracker answers nobody now (unreachable, rate limit): asking for the next issue would only wait again. */
function hostAway(err: unknown): boolean {
  if (err instanceof GitProviderError && (err.status === 429 || (err.code === 'unavailable' && !err.status)))
    return true;
  return err instanceof Error && /\bis unreachable\b|\brate limit\b|\banswered 429\b/i.test(err.message);
}
