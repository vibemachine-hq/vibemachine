/**
 * External triggers from Gitea (SPEC §17.13, task VM-14): `POST /api/v1/webhooks/gitea/:project` receives the repo
 * webhooks `POST /projects/:id/git/webhooks` installs. The body is authenticated by its HMAC-SHA256 signature
 * (`X-Gitea-Signature`, or `X-Hub-Signature-256: sha256=…`) with the project's webhook secret from the vault — no
 * bearer token, no session. Answered at once (202), handled afterwards:
 * - issue, comment, pull request and review events → a provider sync pass of the project soon (coalesced), so issues
 *   become tasks and review comments task notes without waiting for `git.poll_minutes` (VM-21);
 * - CI failures (`status` failure/error, `workflow_job`/`workflow_run` completed with conclusion failure) → on the head
 *   branch of an open pull request VibeMachine opened: a note on its tasks; on `merge_to`/the default branch: one open
 *   bug task per repo, branch and check (`git.ci_failed`);
 * - anything else is acknowledged and ignored.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { JsonObject, Project, Repo, Task } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import type { Repositories } from '../db/index.js';
import type { EventBus } from '../events/index.js';
import { remoteName, type ProviderSync } from '../git/provider-sync.js';
import type { ProjectGit } from '../git/providers.js';
import type { TaskActor, TaskService } from '../tasks/service.js';

/** Vault secret of a project's webhook secret (not scoped to the project: runs never see it). */
export const WEBHOOK_SECRET_PREFIX = 'VIBEM_WEBHOOK_';
export const webhookSecretName = (projectId: string) => `${WEBHOOK_SECRET_PREFIX}${projectId}`;

/** Gitea events the installed hooks send. */
export const GITEA_WEBHOOK_EVENTS = [
  'issues',
  'issue_comment',
  'pull_request',
  'pull_request_review_approved',
  'pull_request_review_rejected',
  'pull_request_review_comment',
  'status',
  'workflow_job',
];

const SYNC_EVENTS = /^(?:issues|issue_comment|pull_request.*)$/;
const SYSTEM: TaskActor = { kind: 'controller', actor: 'system' };

export interface WebhookVault {
  get(name: string): unknown;
  put(input: { name: string; value: string; project_ids?: string[] }): unknown;
  reveal(name: string): string;
}

export interface GiteaWebhookOptions {
  repos: Pick<Repositories, 'projects' | 'repos' | 'tasks' | 'gitLinks'>;
  vault: Pick<WebhookVault, 'get' | 'reveal'>;
  sync?: Pick<ProviderSync, 'soon'>;
  /** Branch heads for commit statuses without a branch (Gitea). */
  gitFor?: Pick<ProjectGit, 'forProject'>;
  tasks: Pick<TaskService, 'create' | 'handoff'>;
  events?: EventBus;
  log?: (msg: string, data?: Record<string, unknown>) => void;
}

/** A project's webhook secret, generated on first use. */
export function ensureWebhookSecret(vault: WebhookVault, projectId: string): string {
  const name = webhookSecretName(projectId);
  if (!vault.get(name)) vault.put({ name, value: randomBytes(32).toString('hex'), project_ids: [] });
  return vault.reveal(name);
}

/** Whether `signature` (hex, optionally `sha256=`-prefixed) is the HMAC-SHA256 of `body` with `secret`. */
export function validSignature(body: string, secret: string, signature: string | undefined): boolean {
  if (!signature) return false;
  const given = Buffer.from(signature.replace(/^sha256=/i, '').trim(), 'hex');
  const expected = createHmac('sha256', secret).update(body).digest();
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** What a CI failure is about. */
export interface CiFailure {
  branch: string;
  sha: string;
  /** Check name (status context, workflow job name). */
  context: string;
  url: string | null;
  description: string;
}

/** The CI failure a Gitea `status` / `workflow_job` / `workflow_run` payload reports, or null. */
export function ciFailureOf(event: string, payload: Record<string, unknown>): CiFailure | null {
  const str = (v: unknown) => (typeof v === 'string' ? v : '');
  if (event === 'status') {
    if (!['failure', 'error'].includes(str(payload.state))) return null;
    // GitHub-style payloads name the branches; Gitea's do not (`branch: ''` → resolved from the branch heads).
    const branches = Array.isArray(payload.branches) ? (payload.branches as { name?: unknown }[]) : [];
    if (!str(payload.sha) && !str(branches[0]?.name)) return null;
    return {
      branch: str(branches[0]?.name),
      sha: str(payload.sha),
      context: str(payload.context) || 'ci',
      url: str(payload.target_url) || null,
      description: str(payload.description),
    };
  }
  if (event === 'workflow_job' || event === 'workflow_run') {
    const job = (payload[event] ?? {}) as Record<string, unknown>;
    if (str(payload.action) !== 'completed' || str(job.conclusion) !== 'failure') return null;
    const branch = str(job.head_branch);
    if (!branch) return null;
    return {
      branch,
      sha: str(job.head_sha),
      context: str(job.name) || str(job.display_title) || 'workflow',
      url: str(job.html_url) || null,
      description: '',
    };
  }
  return null;
}

/** Title of the task of a CI failure on a merge branch (one open task per repo, branch and check). */
export const ciTaskTitle = (f: Pick<CiFailure, 'context' | 'branch'>, repo: string) =>
  `CI failed: ${f.context} on ${f.branch} (${repo})`.slice(0, 200);

export class GiteaWebhooks {
  constructor(private readonly opts: GiteaWebhookOptions) {}

  /** Registers the public route on `api` (the `/api/v1` scope) with a raw-body JSON parser of its own. */
  register(api: FastifyInstance): void {
    void api.register(async (scope) => {
      scope.addContentTypeParser(['application/json', 'text/plain'], { parseAs: 'string' }, (_req, body, done) =>
        done(null, body),
      );
      scope.post<{ Params: { project: string } }>('/webhooks/gitea/:project', async (request, reply) => {
        const raw = typeof request.body === 'string' ? request.body : '';
        const header = (h: string) => {
          const v = request.headers[h];
          return Array.isArray(v) ? v[0] : v;
        };
        const res = await this.receive(request.params.project, raw, {
          event: header('x-gitea-event') ?? header('x-gogs-event') ?? '',
          signature: header('x-gitea-signature') ?? header('x-hub-signature-256'),
          delivery: header('x-gitea-delivery') ?? null,
        });
        return reply.code(res.status).send(res.body);
      });
    });
  }

  /** Checks and dispatches one delivery; the work itself runs after the answer. */
  async receive(
    projectRef: string,
    raw: string,
    meta: { event: string; signature: string | undefined; delivery: string | null },
  ): Promise<{ status: number; body: JsonObject }> {
    const notFound = { status: 404, body: { error: { code: 'not_found', message: 'no webhook here' } } };
    const project = this.opts.repos.projects.resolve(projectRef);
    if (!project) return notFound;
    let secret: string;
    try {
      if (!this.opts.vault.get(webhookSecretName(project.id))) return notFound;
      secret = this.opts.vault.reveal(webhookSecretName(project.id));
    } catch {
      return notFound;
    }
    if (!validSignature(raw, secret, meta.signature)) {
      return { status: 401, body: { error: { code: 'unauthorized', message: 'bad or missing signature' } } };
    }
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return { status: 400, body: { error: { code: 'validation_failed', message: 'body is not JSON' } } };
    }
    const repoName = (payload.repository as { name?: unknown } | undefined)?.name;
    const repo =
      typeof repoName === 'string'
        ? this.opts.repos.repos
            .list(project.id)
            .find((r) => r.provider_access && remoteName(r)?.toLowerCase() === repoName.toLowerCase())
        : undefined;
    if (!repo) return { status: 202, body: { accepted: false, reason: 'repo is not part of the project' } };
    const event = meta.event;
    if (SYNC_EVENTS.test(event)) {
      if (!this.opts.sync) return { status: 202, body: { accepted: false, reason: 'sync unavailable' } };
      void this.opts.sync
        .soon(project.id)
        .catch((err: unknown) =>
          this.opts.log?.('webhook sync failed', { project_id: project.id, error: String(err) }),
        );
      return { status: 202, body: { accepted: true, action: 'sync' } };
    }
    const failure = ciFailureOf(event, payload);
    if (failure) {
      try {
        if (!failure.branch) failure.branch = (await this.branchOf(project, repo, failure.sha)) ?? '';
        if (!failure.branch)
          return { status: 202, body: { accepted: false, reason: 'commit is no branch head we watch' } };
        const action = this.ciFailed(project, repo, failure);
        return { status: 202, body: { accepted: true, action } };
      } catch (err) {
        this.opts.log?.('webhook CI failure handling failed', { project_id: project.id, error: String(err) });
        return { status: 202, body: { accepted: false, reason: 'handling failed' } };
      }
    }
    return { status: 202, body: { accepted: false, reason: `event ${event || '(none)'} ignored` } };
  }

  /**
   * The watched branch whose head is `sha` (Gitea status payloads carry no branch): heads of open pull requests
   * VibeMachine opened in the repo, then `merge_to` and the default branch. Null when none matches.
   */
  private async branchOf(project: Project, repo: Repo, sha: string): Promise<string | null> {
    const git = this.opts.gitFor?.forProject(project.id);
    const remote = remoteName(repo);
    if (!sha || !git?.branchHead || !remote) return null;
    const candidates = [
      ...this.opts.repos.gitLinks
        .list({ repo_id: repo.id, kind: 'pull_request', state: ['open'] })
        .map((l) => l.head)
        .filter((h): h is string => Boolean(h)),
      repo.merge_to,
      repo.default_branch,
    ];
    for (const branch of new Set(candidates)) {
      if ((await git.branchHead(remote, branch).catch(() => null)) === sha) return branch;
    }
    return null;
  }

  /** A CI failure: a note on the tasks of the pull request on that branch, or a bug task for a merge branch. */
  private ciFailed(project: Project, repo: Repo, f: CiFailure): 'noted' | 'task_created' | 'task_noted' | 'ignored' {
    const { repos } = this.opts;
    const line =
      `CI check \`${f.context}\` failed on \`${f.branch}\`${f.sha ? ` at ${f.sha.slice(0, 12)}` : ''}` +
      `${f.description ? `: ${f.description}` : ''}${f.url ? ` (${f.url})` : ''}`;
    const link = repos.gitLinks
      .list({ repo_id: repo.id, kind: 'pull_request', state: ['open'] })
      .find((l) => l.head === f.branch);
    if (link) {
      for (const id of link.task_ids) {
        const task = repos.tasks.get(id);
        if (task) this.note(task, `## CI failed on pull request #${link.number}\n- ${line}`);
      }
      this.publish(project, repo, f, link.task_ids, `CI ${f.context} failed on pull request #${link.number}`);
      return 'noted';
    }
    if (f.branch !== repo.merge_to && f.branch !== repo.default_branch) return 'ignored';
    const title = ciTaskTitle(f, repo.name);
    const open = repos.tasks
      .list(project.id, { status: ['backlog', 'ready', 'in_progress', 'review', 'blocked', 'waiting'] })
      .find((t) => t.title === title);
    if (open) {
      this.note(open, `## CI failed again\n- ${line}`);
      this.publish(project, repo, f, [open.id], `CI ${f.context} failed again on ${f.branch} (${open.key})`);
      return 'task_noted';
    }
    const task = this.opts.tasks.create(
      project.id,
      {
        title,
        type: 'bug',
        priority: 1,
        labels: ['ci'],
        source: 'external:gitea',
        description:
          `${line}\n\nRepo \`${repo.name}\`, branch \`${f.branch}\`. Find the cause from the CI log, fix it and ` +
          `make the check pass again.`,
        acceptance: [`the \`${f.context}\` check passes on \`${f.branch}\``],
      },
      SYSTEM,
    );
    this.publish(project, repo, f, [task.id], `CI ${f.context} failed on ${f.branch}: ${task.key}`);
    return 'task_created';
  }

  private note(task: Task, section: string): void {
    const handoff = task.handoff?.trim() ? `${task.handoff.trim()}\n\n${section}` : section;
    this.opts.tasks.handoff(task, handoff.slice(-60_000), SYSTEM);
  }

  private publish(project: Project, repo: Repo, f: CiFailure, taskIds: string[], summary: string): void {
    this.opts.events?.publish({
      type: 'git.ci_failed',
      actor: 'system',
      project_id: project.id,
      summary: `${summary} (${repo.name})`,
      ...(taskIds[0] ? { task_id: taskIds[0] } : {}),
      data: {
        repo: repo.name,
        branch: f.branch,
        sha: f.sha,
        context: f.context,
        url: f.url,
        task_ids: taskIds,
      },
    });
  }
}
