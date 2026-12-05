/**
 * Pull request and issue sync with the git provider (SPEC §17.13, task VM-21). Every `git.poll_minutes` (and on
 * demand: `POST /projects/:id/git/sync`) the master looks at
 * - the open pull requests it opened for runs (integration `pull_request`): new conversation comments and reviews are
 *   appended to the tasks' handoffs as notes (`git.comment`); a "request changes" review sends the waiting tasks back
 *   to `ready` for a dev run; a merged pull request completes the tasks (`git.pr_merged`), one closed without a merge
 *   sends them back to `ready` (`git.pr_closed`);
 * - the issues of repos with `issue_sync`: a new open issue becomes a task (labels mapped to priority, type, status and
 *   task labels), comments become notes, closing the issue cancels a task nobody started, reopening it reopens a
 *   cancelled task; a synced task that is done or cancelled closes its issue with a comment (`git.issue_synced`).
 * Comments VibeMachine writes itself carry {@link VIBEM_MARK} and are never read back.
 */
import {
  resolveConfig,
  type ConfigOverrides,
  type GitLink,
  type GitProvider,
  type JsonObject,
  type ProviderComment,
  type ProviderIssue,
  type Repo,
  type Task,
  type TaskType,
} from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import type { EventBus } from '../events/index.js';
import { VIBEM_MARK } from '../runs/merge.js';
import type { TaskActor, TaskService } from '../tasks/service.js';
import type { ProjectGit } from './providers.js';

const SYSTEM: TaskActor = { kind: 'controller', actor: 'system' };
const OPEN_TASK = new Set(['backlog', 'ready', 'in_progress', 'review', 'verified', 'blocked', 'waiting']);
/** Task statuses an issue closed on the provider cancels (work nobody started). */
const CANCEL_ON_CLOSE = new Set(['backlog', 'ready', 'blocked']);
/** Handoff notes are capped so a busy pull request cannot grow a task without bound. */
const HANDOFF_MAX = 60_000;

export interface ProviderSyncOptions {
  repos: Pick<Repositories, 'repos' | 'gitLinks' | 'tasks' | 'config'>;
  gitFor: Pick<ProjectGit, 'forProject'>;
  tasks: Pick<TaskService, 'act' | 'handoff' | 'create'>;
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
  errors: [],
});

export class ProviderSync {
  private timer: NodeJS.Timeout | undefined;
  private last = 0;
  private running: Promise<unknown> | undefined;
  /** One pass per project at a time (the timer and the API may overlap). */
  private readonly projects = new Map<string, Promise<ProviderSyncReport>>();
  /** Passes requested by webhooks that have not started yet. */
  private readonly pending = new Map<string, Promise<ProviderSyncReport>>();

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
    const now = (this.opts.now ?? Date.now)();
    if (!minutes || this.running || now - this.last < minutes * 60_000) return this.running ?? Promise.resolve();
    this.last = now;
    const projects = new Set(this.candidates().map((r) => r.project_id));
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
    const prev = this.projects.get(projectId);
    const next = (prev ?? Promise.resolve()).catch(() => undefined).then(() => this.pass(projectId));
    this.projects.set(projectId, next);
    void next
      .finally(() => {
        if (this.projects.get(projectId) === next) this.projects.delete(projectId);
      })
      .catch(() => undefined);
    return next;
  }

  /** Repos the sync looks at: provider repos with an open pull request link or issue sync on. */
  private candidates(projectId?: string): Repo[] {
    const { repos } = this.opts;
    const open = new Set(
      repos.gitLinks.list({ ...(projectId ? { project_id: projectId } : {}), state: ['open'] }).map((l) => l.repo_id),
    );
    const all = projectId ? repos.repos.list(projectId) : repos.repos.listAll();
    return all.filter((r) => r.provider_access && remoteName(r) && (r.issue_sync || open.has(r.id)));
  }

  private async pass(projectId: string): Promise<ProviderSyncReport> {
    const report = emptyReport();
    const git = this.opts.gitFor.forProject(projectId);
    if (!git.capabilities.pullRequests) return report;
    for (const repo of this.candidates(projectId)) {
      const remote = remoteName(repo)!;
      for (const link of this.opts.repos.gitLinks.list({ repo_id: repo.id, kind: 'pull_request', state: ['open'] })) {
        report.pull_requests++;
        await this.guard(report, repo, `pull request #${link.number}`, () =>
          this.syncPull(git, repo, remote, link, report),
        );
      }
      if (repo.issue_sync && git.listIssues) {
        await this.guard(report, repo, 'issues', () => this.syncIssues(git, repo, remote, report));
      }
    }
    return report;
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
  ): Promise<void> {
    const comments = git.listComments ? await git.listComments(remote, link.number, { pullRequest: true }) : [];
    const fresh = this.newComments(link, comments);
    let current = this.notes(repo, link, fresh, report);
    const pr = git.getPullRequest ? await git.getPullRequest(remote, link.number) : null;
    if (!pr) return;
    if (pr.state === 'open') {
      // "Request changes": the work goes back to a dev run, which finds the comments in the handoff.
      if (fresh.some((c) => c.state === 'REQUEST_CHANGES')) {
        report.tasks_reopened += this.reopenWaiting(link, `Changes requested on pull request #${link.number}`);
      }
      if (pr.title !== current.title) this.opts.repos.gitLinks.update(current.id, { title: pr.title });
      return;
    }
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
      report.tasks_reopened += this.reopenWaiting(link, `Pull request #${link.number} was closed without a merge`);
      this.publishLink('git.pr_closed', current, repo, `pull request #${link.number} (${repo.name}) closed unmerged`);
    }
  }

  /** Tasks still waiting on the pull request go back to `ready` with a note; returns how many moved. */
  private reopenWaiting(link: GitLink, why: string): number {
    let n = 0;
    for (const task of this.tasksOf(link)) {
      if (task.status !== 'waiting' || task.waiting_on !== link.url) continue;
      if (this.act(task, 'reopen', `${why} (${link.url}); see the review comments in the handoff.`)) n++;
    }
    return n;
  }

  private async syncIssues(git: GitProvider, repo: Repo, remote: string, report: ProviderSyncReport): Promise<void> {
    const { gitLinks } = this.opts.repos;
    const issues = await git.listIssues!(remote);
    for (const issue of issues) {
      report.issues++;
      const link = gitLinks.find(repo.id, 'issue', issue.number);
      if (!link) {
        if (issue.state === 'open' && !issue.body.startsWith(VIBEM_MARK)) this.issueTask(git, repo, issue, report);
        continue;
      }
      const task = link.task_ids[0] ? this.opts.repos.tasks.get(link.task_ids[0]) : undefined;
      if (issue.state === 'closed' && link.state === 'open') {
        gitLinks.update(link.id, { state: 'closed' });
        if (task && CANCEL_ON_CLOSE.has(task.status)) {
          if (this.act(task, 'cancel', `Issue #${issue.number} was closed on the git provider (${issue.url}).`)) {
            report.tasks_cancelled++;
          }
        }
        this.publishLink('git.issue_synced', link, repo, `issue #${issue.number} (${repo.name}) closed`, {
          action: 'issue_closed',
          ...(task ? { task_id: task.id } : {}),
        });
        continue;
      }
      if (issue.state === 'open' && link.state === 'closed') {
        const reopened = gitLinks.update(link.id, { state: 'open' }) ?? link;
        if (task?.status === 'cancelled') {
          if (this.act(task, 'reopen', `Issue #${issue.number} was reopened (${issue.url}).`)) report.tasks_reopened++;
        }
        this.publishLink('git.issue_synced', reopened, repo, `issue #${issue.number} (${repo.name}) reopened`, {
          action: 'issue_reopened',
          ...(task ? { task_id: task.id } : {}),
        });
        continue;
      }
      if (link.state !== 'open') continue;
      // A synced task finished in VibeMachine closes its issue.
      if (task && (task.status === 'done' || task.status === 'cancelled') && git.commentIssue) {
        await git.commentIssue(
          remote,
          issue.number,
          `${VIBEM_MARK}${task.key} is ${task.status} in VibeMachine${task.handoff?.trim() ? `:\n\n${task.handoff.trim().slice(0, 4000)}` : '.'}`,
          { close: true },
        );
        const closed = gitLinks.update(link.id, { state: 'closed' }) ?? link;
        report.issues_closed++;
        this.publishLink(
          'git.issue_synced',
          closed,
          repo,
          `issue #${issue.number} (${repo.name}) closed by ${task.key}`,
          {
            action: 'task_closed',
            task_id: task.id,
          },
        );
        continue;
      }
      if (git.listComments) {
        const fresh = this.newComments(link, await git.listComments(remote, issue.number));
        this.notes(repo, link, fresh, report);
      }
    }
  }

  /** A new open issue becomes a task (label mapping in {@link mapIssueLabels}). */
  private issueTask(git: GitProvider, repo: Repo, issue: ProviderIssue, report: ProviderSyncReport): void {
    const mapped = mapIssueLabels(issue.labels);
    const title =
      issue.title
        .replace(/[\p{Cc}]/gu, ' ')
        .trim()
        .slice(0, 200) || `Issue #${issue.number}`;
    const description =
      `${issue.body.replace(/\r\n/g, '\n').trim().slice(0, 50_000)}\n\n` +
      `From issue #${issue.number} in \`${repo.name}\` by ${issue.author || 'unknown'}: ${issue.url}`.trim();
    const task = this.opts.tasks.create(
      repo.project_id,
      {
        title,
        description: description.trim(),
        type: mapped.type,
        status: mapped.status,
        priority: mapped.priority,
        labels: [...mapped.labels, 'issue'],
        source: `external:${git.name.replace(/[\s:]/g, '-') || 'git'}`,
      },
      SYSTEM,
    );
    const link = this.opts.repos.gitLinks.create({
      project_id: repo.project_id,
      repo_id: repo.id,
      kind: 'issue',
      number: issue.number,
      url: issue.url,
      title: issue.title.slice(0, 500),
      task_ids: [task.id],
    });
    report.tasks_created++;
    this.publishLink('git.issue_synced', link, repo, `issue #${issue.number} (${repo.name}) became ${task.key}`, {
      action: 'task_created',
      task_id: task.id,
    });
  }

  /** Comments after the link's `seen` marks, without VibeMachine's own. */
  private newComments(link: GitLink, comments: readonly ProviderComment[]): ProviderComment[] {
    return comments.filter(
      (c) =>
        (c.kind === 'review' ? c.id > link.seen.review : c.id > link.seen.comment) && !c.body.startsWith(VIBEM_MARK),
    );
  }

  /**
   * New comments become task notes: one `git.comment` event per comment and task, and a "Review comments" section
   * appended to each task's handoff (what the next run reads). Advances `seen`.
   */
  private notes(repo: Repo, link: GitLink, fresh: readonly ProviderComment[], report: ProviderSyncReport): GitLink {
    if (!fresh.length) return link;
    const seen = { ...link.seen };
    for (const c of fresh) {
      if (c.kind === 'review') seen.review = Math.max(seen.review, c.id);
      else seen.comment = Math.max(seen.comment, c.id);
    }
    const updated = this.opts.repos.gitLinks.update(link.id, { seen }) ?? link;
    const what = link.kind === 'pull_request' ? 'pull request' : 'issue';
    const lines = fresh.map((c) => {
      const where = c.path ? ` on \`${c.path}\`` : '';
      const verdict = c.state && c.state !== 'COMMENT' ? ` (${c.state.toLowerCase().replace(/_/g, ' ')})` : '';
      const body = c.body.trim().replace(/\n/g, '\n  ');
      return `- **${c.author || 'someone'}**${verdict}${where}: ${body || '(no text)'}`;
    });
    const section = `## Review comments on ${what} #${link.number} (${link.url})\n${lines.join('\n')}`;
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
    type: 'git.pr_merged' | 'git.pr_closed' | 'git.issue_synced',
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
