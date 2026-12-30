/**
 * External triggers from the git server (SPEC §17.13, tasks VM-14, VM-781): `POST /api/v1/webhooks/<kind>/:project`
 * (`gitea`, `github`, `gitlab`, `bitbucket`) receives the repo webhooks `POST /projects/:id/git/webhooks` installs.
 * Deliveries are authenticated with the project's webhook secret from the vault — no bearer token, no session: Gitea,
 * GitHub and Bitbucket sign the body (HMAC-SHA256, `X-Gitea-Signature`, `X-Hub-Signature-256: sha256=…` or Bitbucket's
 * `X-Hub-Signature: sha256=…`), GitLab sends the secret itself (`X-Gitlab-Token`, compared in constant time). Answered
 * at once (202), handled afterwards:
 * - issue, comment, pull request and review events → a provider sync pass of the project soon (coalesced), so issues
 *   become tasks and review comments task notes without waiting for `git.poll_minutes` (VM-21); VibeMachine's own
 *   comments (they carry its mark) ask for none (VM-2427);
 * - CI failures (`status` failure/error, `workflow_job`/`workflow_run` completed with conclusion failure, a GitLab
 *   `pipeline` that failed, a Bitbucket `repo:commit_status_*` with state FAILED) → on the head
 *   branch of an open pull request VibeMachine opened: a note on its tasks; on `merge_to`/the default branch: one open
 *   bug task per repo, branch and check (`git.ci_failed`); a workflow job or run is judged like CI output agents read
 *   (VM-1538, `git/ci-trust.ts`): a fork pull request's run (even on a branch named like ours) or, on a merge branch,
 *   one not started by push, schedule or workflow_dispatch is ignored — its job names and log are not our code's;
 * - branch pushes (VM-784) → `repo.pushed {repo_id, repo, branch, before, after}` like the generic-remote poller
 *   (`git/poll.ts`): run branches and `merge_to` moves to one of VibeMachine's own recent merge commits are skipped;
 *   the check waits a few seconds, so the `run.merged` event of a merge that triggered the push is recorded first
 *   (a Bitbucket `repo:push` may carry several branch and tag changes: each is reported);
 * - anything else is acknowledged and ignored.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { JsonObject, Project, Repo } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import type { Repositories } from '../db/index.js';
import type { EventBus } from '../events/index.js';
import { ciFailureLine, fileCiFailure, noteTask, publishCiFailed, type CiFailure } from '../git/ci-failures.js';
import { actionsJobOf } from '../git/ci-logs.js';
import { ciRunTrust, protectedRefs, type CiTrust } from '../git/ci-trust.js';
import { ownMergeShas } from '../git/poll.js';
import { latestPush, runBranchMatcher } from '../git/ref-events.js';
import { remoteName, type ProviderSync } from '../git/provider-sync.js';
import type { CiWorkflowRuns } from '../git/ci-workflow-runs.js';
import { repoGit, type ProjectGit } from '../git/providers.js';
import { VIBEM_MARK } from '../runs/merge.js';
import type { TaskService } from '../tasks/service.js';

export { ciTaskTitle, type CiFailure } from '../git/ci-failures.js';

/** Vault secret of a project's webhook secret (not scoped to the project: runs never see it). */
export const WEBHOOK_SECRET_PREFIX = 'VIBEM_WEBHOOK_';
export const webhookSecretName = (projectId: string) => `${WEBHOOK_SECRET_PREFIX}${projectId}`;
/** A name in the webhook secrets' namespace, any case (a system secret, VM-2564). */
export const isWebhookSecret = (name: string) => name.toUpperCase().startsWith(WEBHOOK_SECRET_PREFIX);

/** Gitea events the installed hooks send. */
export const GITEA_WEBHOOK_EVENTS = [
  'push',
  'issues',
  'issue_comment',
  'pull_request',
  'pull_request_review_approved',
  'pull_request_review_rejected',
  'pull_request_review_comment',
  'status',
  'workflow_job',
];

/** GitHub events the installed hooks send (`ping` arrives once on creation and is ignored). */
export const GITHUB_WEBHOOK_EVENTS = [
  'push',
  'issues',
  'issue_comment',
  'pull_request',
  'pull_request_review',
  'pull_request_review_comment',
  'status',
  'workflow_job',
  // Completed workflow runs for `ci:` follow-ups (VM-1421).
  'workflow_run',
];

/** GitLab hook triggers the installed hooks turn on (the `*_events` flags of the project hook API). */
export const GITLAB_WEBHOOK_EVENTS = [
  'push_events',
  // Tags for pipeline `tag` triggers (repo.tagged, task VM-989).
  'tag_push_events',
  'issues_events',
  'confidential_issues_events',
  'note_events',
  'confidential_note_events',
  'merge_requests_events',
  'pipeline_events',
];

/** Bitbucket Cloud event keys the installed hooks send (task VM-1162). */
export const BITBUCKET_WEBHOOK_EVENTS = [
  'repo:push',
  'repo:commit_status_created',
  'repo:commit_status_updated',
  'pullrequest:created',
  'pullrequest:updated',
  'pullrequest:fulfilled',
  'pullrequest:rejected',
  'pullrequest:approved',
  'pullrequest:unapproved',
  'pullrequest:changes_request_created',
  'pullrequest:changes_request_removed',
  'pullrequest:comment_created',
  'pullrequest:comment_updated',
  'pullrequest:comment_deleted',
  'issue:created',
  'issue:updated',
  'issue:comment_created',
];

/** Git servers that deliver webhooks to the master. */
export type WebhookKind = 'gitea' | 'github' | 'gitlab' | 'bitbucket';
export const WEBHOOK_KINDS: readonly WebhookKind[] = ['gitea', 'github', 'gitlab', 'bitbucket'];

/** The webhook kind and events of a provider (by name; Gitea and test fakes speak Gitea). */
export function webhookKindOf(providerName: string): { kind: WebhookKind; events: string[] } {
  if (providerName === 'github') return { kind: 'github', events: GITHUB_WEBHOOK_EVENTS };
  if (providerName === 'gitlab') return { kind: 'gitlab', events: GITLAB_WEBHOOK_EVENTS };
  if (providerName === 'bitbucket') return { kind: 'bitbucket', events: BITBUCKET_WEBHOOK_EVENTS };
  return { kind: 'gitea', events: GITEA_WEBHOOK_EVENTS };
}

/** Events (Gitea/GitHub names; GitLab's `object_kind` mapped onto them) that ask for a provider sync pass. */
const SYNC_EVENTS = /^(?:issues|issue_comment|pull_request.*)$/;
const GITLAB_SYNC_KINDS: Record<string, string> = {
  issue: 'issues',
  note: 'issue_comment',
  merge_request: 'pull_request',
};
/** Bitbucket event key families (`pullrequest:created`, `issue:comment_created`) mapped onto the sync event names. */
const BITBUCKET_SYNC_FAMILIES: Record<string, string> = { pullrequest: 'pull_request', issue: 'issues' };

export interface WebhookVault {
  get(name: string): unknown;
  put(input: { name: string; value: string; project_ids?: string[] }): unknown;
  reveal(name: string): string;
}

/** How long a push delivery waits before it is checked against VibeMachine's own merges (VM-784). */
export const PUSH_SETTLE_MS = 5_000;

export interface GitWebhookOptions {
  repos: Pick<Repositories, 'projects' | 'repos' | 'tasks' | 'gitLinks' | 'events'>;
  /** Wait before a push is reported (default `PUSH_SETTLE_MS`; tests use 0). */
  pushSettleMs?: number;
  now?: () => number;
  vault: Pick<WebhookVault, 'get' | 'reveal'>;
  sync?: Pick<ProviderSync, 'soon'>;
  /** Branch heads for commit statuses without a branch (Gitea). */
  gitFor?: Pick<ProjectGit, 'forProject' | 'forRepo'>;
  /** Records completed GitHub workflow runs (`ci:` follow-ups, VM-1421). */
  ciRuns?: Pick<CiWorkflowRuns, 'fromWebhook'>;
  tasks: Pick<TaskService, 'create' | 'handoff'>;
  /**
   * An authenticated delivery for a project arrived: webhooks reach the master (integration polling, VM-859). Called
   * again with the repo once the payload names one of the project: only that repo has a working hook (VM-2461).
   */
  delivered?: (projectId: string, repoId?: string) => void;
  /** A delivery for a project was refused for a bad or missing signature/token (VM-2195: counted on the card). */
  rejected?: (projectId: string) => void;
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

/** Whether GitLab's `X-Gitlab-Token` is the secret (constant time: both sides hashed to the same length). */
export function validToken(secret: string, token: string | undefined): boolean {
  if (!token) return false;
  const digest = (v: string) => createHash('sha256').update(v).digest();
  return timingSafeEqual(digest(token), digest(secret));
}

/** The CI failure a Gitea `status` / `workflow_job` / `workflow_run` payload reports, or null. */
export function ciFailureOf(event: string, payload: Record<string, unknown>): CiFailure | null {
  const str = (v: unknown) => (typeof v === 'string' ? v : '');
  const num = (v: unknown) => (typeof v === 'number' || (typeof v === 'string' && /^\d+$/.test(v)) ? String(v) : null);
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
      // The workflow run the job belongs to (VM-1897): its jobs and the run itself share one task.
      run: num(event === 'workflow_job' ? job.run_id : job.id),
    };
  }
  return null;
}

/** The CI failure a GitLab `pipeline` hook reports (status `failed` on a branch, not a tag), or null. */
export function gitlabCiFailureOf(payload: Record<string, unknown>): CiFailure | null {
  const str = (v: unknown) => (typeof v === 'string' ? v : '');
  if (str(payload.object_kind) !== 'pipeline') return null;
  const attrs = (payload.object_attributes ?? {}) as Record<string, unknown>;
  if (str(attrs.status) !== 'failed' || attrs.tag === true) return null;
  const branch = str(attrs.ref);
  if (!branch) return null;
  const project = (payload.project ?? {}) as Record<string, unknown>;
  const id = typeof attrs.id === 'number' || typeof attrs.id === 'string' ? String(attrs.id) : '';
  const url = str(attrs.url) || (str(project.web_url) && id ? `${str(project.web_url)}/-/pipelines/${id}` : '');
  const failed = (Array.isArray(payload.builds) ? (payload.builds as Record<string, unknown>[]) : [])
    .filter((b) => str(b.status) === 'failed' && b.allow_failure !== true)
    .map((b) => str(b.name))
    .filter(Boolean);
  return {
    branch,
    sha: str(attrs.sha),
    context: str(attrs.name) || 'pipeline',
    url: url || null,
    description: failed.length ? `failed jobs: ${failed.slice(0, 10).join(', ')}` : '',
  };
}

/** The CI failure a Bitbucket `repo:commit_status_*` delivery reports (state FAILED), or null. */
export function bitbucketCiFailureOf(event: string, payload: Record<string, unknown>): CiFailure | null {
  const str = (v: unknown) => (typeof v === 'string' ? v : '');
  if (!event.startsWith('repo:commit_status_')) return null;
  const status = (payload.commit_status ?? {}) as Record<string, unknown>;
  if (str(status.state) !== 'FAILED') return null;
  const sha = str((status.commit as { hash?: unknown } | undefined)?.hash);
  const branch = str(status.refname);
  if (!sha && !branch) return null;
  return {
    branch,
    sha,
    context: str(status.name) || str(status.key) || 'ci',
    url: str(status.url) || null,
    description: str(status.description),
  };
}

/** A branch push. `before`/`after` null = the branch was created/deleted. */
export interface BranchPush {
  branch: string;
  before: string | null;
  after: string | null;
}

/**
 * The branch push a `push` delivery reports (Gitea, GitHub: event `push`; GitLab: `object_kind` `push`), or null for
 * tags, other events and no-op pushes. An all-zero sha (or GitHub's `created`/`deleted`) means no commit on that side.
 */
export function branchPushOf(kind: WebhookKind, event: string, payload: Record<string, unknown>): BranchPush | null {
  const isPush = kind === 'gitlab' ? payload.object_kind === 'push' : event === 'push';
  if (!isPush) return null;
  const ref = typeof payload.ref === 'string' ? payload.ref : '';
  if (!ref.startsWith('refs/heads/')) return null;
  const sha = (v: unknown) => (typeof v === 'string' && v && !/^0+$/.test(v) ? v : null);
  const before = payload.created === true ? null : sha(payload.before);
  const after = payload.deleted === true ? null : sha(payload.after);
  if (before === after) return null;
  return { branch: ref.slice('refs/heads/'.length), before, after };
}

/**
 * The new tag a push delivery reports (Gitea, GitHub: `push` of `refs/tags/*`; GitLab: `tag_push`), or null (task
 * VM-989: `repo.tagged` for pipeline `tag` triggers). Deleted tags are not reported.
 */
export function tagPushOf(
  kind: WebhookKind,
  event: string,
  payload: Record<string, unknown>,
): { tag: string; sha: string } | null {
  const isPush = kind === 'gitlab' ? payload.object_kind === 'tag_push' : event === 'push';
  if (!isPush) return null;
  const ref = typeof payload.ref === 'string' ? payload.ref : '';
  if (!ref.startsWith('refs/tags/')) return null;
  const after = typeof payload.after === 'string' && !/^0*$/.test(payload.after) ? payload.after : null;
  if (!after || payload.deleted === true) return null;
  return { tag: ref.slice('refs/tags/'.length), sha: after };
}

/**
 * The branch pushes and new tags a delivery reports. Bitbucket's `repo:push` lists one change per ref (`old`/`new` =
 * null when the ref was created/deleted); the others report one ref per delivery.
 */
export function pushesOf(
  kind: WebhookKind,
  event: string,
  payload: Record<string, unknown>,
): { branches: BranchPush[]; tags: { tag: string; sha: string }[] } {
  if (kind !== 'bitbucket') {
    const branch = branchPushOf(kind, event, payload);
    const tag = tagPushOf(kind, event, payload);
    return { branches: branch ? [branch] : [], tags: tag ? [tag] : [] };
  }
  const out = { branches: [] as BranchPush[], tags: [] as { tag: string; sha: string }[] };
  if (event !== 'repo:push') return out;
  type Ref = { type?: unknown; name?: unknown; target?: { hash?: unknown } } | null | undefined;
  const changes = (payload.push as { changes?: unknown } | undefined)?.changes;
  for (const c of Array.isArray(changes) ? (changes as { old?: Ref; new?: Ref }[]) : []) {
    const hash = (r: Ref) => (typeof r?.target?.hash === 'string' && r.target.hash ? r.target.hash : null);
    const ref = c.new ?? c.old;
    const name = typeof ref?.name === 'string' ? ref.name : '';
    if (!name) continue;
    if (ref?.type === 'tag') {
      const sha = hash(c.new);
      if (c.new && sha) out.tags.push({ tag: name, sha });
    } else if (ref?.type === 'branch') {
      const before = hash(c.old);
      const after = hash(c.new);
      if (before !== after) out.branches.push({ branch: name, before, after });
    }
  }
  return out;
}

/**
 * The repo name a delivery is about: `repository.name` (Gitea, GitHub), the last part of GitLab's project path or of
 * Bitbucket's `repository.full_name` (`<workspace>/<slug>`).
 */
export function payloadRepoName(kind: WebhookKind, payload: Record<string, unknown>): string | null {
  if (kind === 'gitlab') {
    const path = (payload.project as { path_with_namespace?: unknown } | undefined)?.path_with_namespace;
    return typeof path === 'string' ? (path.split('/').pop() ?? null) : null;
  }
  if (kind === 'bitbucket') {
    const full = (payload.repository as { full_name?: unknown } | undefined)?.full_name;
    if (typeof full === 'string' && full.includes('/')) return full.split('/').pop() ?? null;
  }
  const name = (payload.repository as { name?: unknown } | undefined)?.name;
  return typeof name === 'string' ? name : null;
}

/** The repo's full path at its host (`owner/name`) in a delivery, or null. */
export function payloadRepoPath(kind: WebhookKind, payload: Record<string, unknown>): string | null {
  const path =
    kind === 'gitlab'
      ? (payload.project as { path_with_namespace?: unknown } | undefined)?.path_with_namespace
      : (payload.repository as { full_name?: unknown } | undefined)?.full_name;
  return typeof path === 'string' && path.includes('/') ? path : null;
}

/** The text of the comment a delivery is about, or null. */
function commentOf(kind: WebhookKind, payload: Record<string, unknown>): string | null {
  const obj = (v: unknown) => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {});
  const text =
    kind === 'gitlab'
      ? payload.object_kind === 'note' && obj(payload.object_attributes).note
      : kind === 'bitbucket'
        ? obj(obj(payload.comment).content).raw
        : obj(payload.comment).body;
  return typeof text === 'string' ? text : null;
}

/** What the headers of a delivery say. */
export interface DeliveryMeta {
  event: string;
  /** Body signature (Gitea, GitHub, Bitbucket). */
  signature?: string | undefined;
  /** The secret itself (GitLab's `X-Gitlab-Token`). */
  token?: string | undefined;
  /**
   * The provider's id of this delivery, the same when it redelivers it (`X-GitHub-Delivery`, `X-Gitea-Delivery`,
   * `X-Gitlab-Event-UUID`, Bitbucket `X-Request-UUID`); never a hook's own id, which every delivery repeats.
   */
  delivery: string | null;
}

/** How long a delivery id is remembered: a redelivery within it is answered `duplicate` and changes nothing. */
export const DELIVERY_TTL_MS = 24 * 3600_000;
/** At most this many delivery ids are remembered (the oldest go first). */
const DELIVERY_MAX = 10_000;

export class GitWebhooks {
  /** `<project>:<kind>:<delivery id>` → when it was handled (VM-1273). */
  private readonly deliveries = new Map<string, number>();

  constructor(private readonly opts: GitWebhookOptions) {}

  /**
   * Whether an authentic delivery was handled already (a provider retry, "Redeliver", a replayed body); remembers it
   * otherwise (VM-1273).
   */
  private repeated(projectId: string, kind: WebhookKind, delivery: string | null): boolean {
    const id = delivery?.trim().slice(0, 200);
    if (!id) return false;
    const now = (this.opts.now ?? Date.now)();
    for (const [k, at] of this.deliveries) {
      if (now - at < DELIVERY_TTL_MS && this.deliveries.size < DELIVERY_MAX) break;
      this.deliveries.delete(k); // insertion order = age: expired or over the cap
    }
    const key = `${projectId}:${kind}:${id}`;
    const seen = this.deliveries.get(key);
    if (seen !== undefined && now - seen < DELIVERY_TTL_MS) return true;
    this.deliveries.set(key, now);
    return false;
  }

  /** Registers the public routes on `api` (the `/api/v1` scope) with a raw-body JSON parser of their own. */
  register(api: FastifyInstance): void {
    void api.register(async (scope) => {
      scope.addContentTypeParser(['application/json', 'text/plain'], { parseAs: 'string' }, (_req, body, done) =>
        done(null, body),
      );
      for (const kind of WEBHOOK_KINDS) {
        scope.post<{ Params: { project: string } }>(`/webhooks/${kind}/:project`, async (request, reply) => {
          const raw = typeof request.body === 'string' ? request.body : '';
          const header = (h: string) => {
            const v = request.headers[h];
            return Array.isArray(v) ? v[0] : v;
          };
          const meta: DeliveryMeta =
            kind === 'github'
              ? {
                  event: header('x-github-event') ?? '',
                  signature: header('x-hub-signature-256'),
                  delivery: header('x-github-delivery') ?? null,
                }
              : kind === 'bitbucket'
                ? {
                    event: header('x-event-key') ?? '',
                    signature: header('x-hub-signature'),
                    delivery: header('x-request-uuid') ?? null,
                  }
                : kind === 'gitlab'
                  ? {
                      event: header('x-gitlab-event') ?? '',
                      token: header('x-gitlab-token'),
                      delivery: header('x-gitlab-event-uuid') ?? null,
                    }
                  : {
                      event: header('x-gitea-event') ?? header('x-gogs-event') ?? '',
                      signature: header('x-gitea-signature') ?? header('x-hub-signature-256'),
                      delivery: header('x-gitea-delivery') ?? null,
                    };
          const res = await this.receive(request.params.project, raw, meta, kind);
          return reply.code(res.status).send(res.body);
        });
      }
    });
  }

  /** Checks and dispatches one delivery; the work itself runs after the answer. */
  async receive(
    projectRef: string,
    raw: string,
    meta: DeliveryMeta,
    kind: WebhookKind = 'gitea',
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
    const authentic = kind === 'gitlab' ? validToken(secret, meta.token) : validSignature(raw, secret, meta.signature);
    if (!authentic) {
      this.opts.rejected?.(project.id);
      const what = kind === 'gitlab' ? 'token' : 'signature';
      return { status: 401, body: { error: { code: 'unauthorized', message: `bad or missing ${what}` } } };
    }
    this.opts.delivered?.(project.id);
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return { status: 400, body: { error: { code: 'validation_failed', message: 'body is not JSON' } } };
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return { status: 400, body: { error: { code: 'validation_failed', message: 'body is not a JSON object' } } };
    }
    const repoName = payloadRepoName(kind, payload);
    const rows = this.opts.repos.repos.list(project.id);
    const named = rows.filter(
      (r) => repoName !== null && r.provider_access && remoteName(r)?.toLowerCase() === repoName.toLowerCase(),
    );
    // Two hosts may each have a repo of this name (VM-3117): the delivery is about the one of its own kind, and of two
    // accounts of one kind the one with its full path.
    const gitFor = this.opts.gitFor;
    let repo = named[0];
    if (gitFor && rows.some((r) => r.host)) {
      const sameKind = named.filter((r) => repoGit(gitFor, r).name === kind);
      const path = `/${payloadRepoPath(kind, payload) ?? ''}`.toLowerCase();
      const exact = sameKind.find((r) =>
        r.remote
          .toLowerCase()
          .replace(/(\.git)?\/*$/, '')
          .endsWith(path),
      );
      repo = exact ?? (sameKind.length === 1 ? sameKind[0] : undefined);
    }
    if (!repo) return { status: 202, body: { accepted: false, reason: 'repo is not part of the project' } };
    this.opts.delivered?.(project.id, repo.id);
    // A redelivery publishes nothing again: tag and merge pipelines would deploy twice (VM-1273).
    if (this.repeated(project.id, kind, meta.delivery))
      return { status: 202, body: { accepted: false, reason: 'duplicate', duplicate: true } };
    const delivery = meta.delivery?.trim().slice(0, 200) || null;
    // GitLab names its hooks ("Issue Hook"); the payload's `object_kind` says what happened.
    const objectKind = typeof payload.object_kind === 'string' ? payload.object_kind : '';
    const event =
      kind === 'gitlab'
        ? (GITLAB_SYNC_KINDS[objectKind] ?? (objectKind || meta.event))
        : kind === 'bitbucket'
          ? (BITBUCKET_SYNC_FAMILIES[meta.event.split(':')[0] ?? ''] ?? meta.event)
          : meta.event;
    if (SYNC_EVENTS.test(event)) {
      // The sync's own comment coming back: a pass for it would answer itself (VM-2427).
      if (commentOf(kind, payload)?.startsWith(VIBEM_MARK.trim()))
        return { status: 202, body: { accepted: false, reason: 'own comment' } };
      if (!this.opts.sync) return { status: 202, body: { accepted: false, reason: 'sync unavailable' } };
      void this.opts.sync
        .soon(project.id)
        .catch((err: unknown) =>
          this.opts.log?.('webhook sync failed', { project_id: project.id, error: String(err) }),
        );
      return { status: 202, body: { accepted: true, action: 'sync' } };
    }
    const { branches, tags } = pushesOf(kind, meta.event, payload);
    for (const tag of tags) {
      this.opts.events?.publish({
        type: 'repo.tagged',
        actor: 'system',
        project_id: repo.project_id,
        summary: `${repo.name}: tag ${tag.tag} pushed (${tag.sha.slice(0, 12)})`,
        data: { repo_id: repo.id, repo: repo.name, tag: tag.tag, sha: tag.sha, ...(delivery ? { delivery } : {}) },
      });
    }
    if (branches.length > 0) {
      const isRun = runBranchMatcher(this.opts.repos, repo);
      const watched = branches.filter((p) => !isRun(p.branch));
      if (watched.length === 0) {
        return tags.length > 0
          ? { status: 202, body: { accepted: true, action: 'tag' } }
          : { status: 202, body: { accepted: false, reason: 'run branch' } };
      }
      const report = () => {
        for (const push of watched) {
          try {
            this.pushed(repo, push, delivery);
          } catch (err) {
            this.opts.log?.('webhook push handling failed', { project_id: project.id, error: String(err) });
          }
        }
      };
      const wait = this.opts.pushSettleMs ?? PUSH_SETTLE_MS;
      if (wait > 0) setTimeout(report, wait).unref();
      else report();
      return { status: 202, body: { accepted: true, action: 'push' } };
    }
    if (tags.length > 0) return { status: 202, body: { accepted: true, action: 'tag' } };
    if (kind === 'github' && event === 'workflow_run') {
      // VM-1421: a completed run for `ci:` follow-ups; its failure is already reported job by job (workflow_job).
      const recorded = await this.opts.ciRuns?.fromWebhook(repo, payload).catch((err: unknown) => {
        this.opts.log?.('webhook workflow run handling failed', { project_id: project.id, error: String(err) });
        return false;
      });
      return recorded
        ? { status: 202, body: { accepted: true, action: 'workflow_run' } }
        : { status: 202, body: { accepted: false, reason: 'workflow run not recorded' } };
    }
    const failure =
      kind === 'gitlab'
        ? gitlabCiFailureOf(payload)
        : kind === 'bitbucket'
          ? bitbucketCiFailureOf(meta.event, payload)
          : ciFailureOf(event, payload);
    if (failure) {
      try {
        if (!failure.branch) failure.branch = (await this.branchOf(project, repo, failure.sha)) ?? '';
        if (!failure.branch)
          return { status: 202, body: { accepted: false, reason: 'commit is no branch head we watch' } };
        if (event === 'workflow_job' || event === 'workflow_run') {
          const untrusted = await this.untrustedCi(project, repo, failure, event, payload);
          if (untrusted) return { status: 202, body: { accepted: false, reason: `untrusted CI run: ${untrusted}` } };
        }
        const action = this.ciFailed(repo, failure, kind);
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
    const git = this.opts.gitFor && repoGit(this.opts.gitFor, repo);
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

  /**
   * Why a failed workflow job or run is not ours to file (VM-1538), or null: its run (the payload's `workflow_run`, else
   * read through the provider) judged by {@link ciRunTrust} — on the head branch of a pull request VibeMachine opened
   * only a fork counts; when the run cannot be read, the failing commit must be the branch's head at the provider.
   */
  private async untrustedCi(
    project: Project,
    repo: Repo,
    f: CiFailure,
    event: string,
    payload: Record<string, unknown>,
  ): Promise<string | null> {
    const git = this.opts.gitFor && repoGit(this.opts.gitFor, repo);
    const remote = remoteName(repo);
    const obj = (v: unknown) => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {});
    const str = (v: unknown) => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');
    let verdict: CiTrust | null = null;
    const wr = obj(payload.workflow_run);
    if (event === 'workflow_run' && str(wr.event)) {
      const head = str(obj(wr.head_repository).full_name);
      const own = str(obj(wr.repository).full_name) || str(obj(payload.repository).full_name);
      verdict = ciRunTrust(
        {
          id: str(wr.id) || '?',
          event: str(wr.event),
          branch: f.branch,
          ...(head ? { head_repo: head } : {}),
          ...(head && own ? { fork: head.toLowerCase() !== own.toLowerCase() } : {}),
        },
        protectedRefs(repo),
      );
    } else {
      const runId = str(obj(payload.workflow_job).run_id) || actionsJobOf(f.url)?.run || '';
      const run = runId && git?.ciRun && remote ? await git.ciRun(remote, runId).catch(() => null) : null;
      if (run) verdict = ciRunTrust({ ...run, branch: f.branch }, protectedRefs(repo));
    }
    const prHead = this.opts.repos.gitLinks
      .list({ repo_id: repo.id, kind: 'pull_request', state: ['open'] })
      .some((l) => l.head === f.branch);
    if (verdict) {
      if (verdict.trusted) return null;
      // A pull request VibeMachine opened runs `pull_request` workflows from our own repo: only a fork is foreign.
      return prHead && !/ from (fork|a fork)/.test(verdict.reason) ? null : verdict.reason;
    }
    // The run cannot be read (no Actions: Read, another host): only a failure at the branch's head is ours for sure.
    if (!f.sha || !git?.branchHead || !remote) return null;
    const head = await git.branchHead(remote, f.branch).catch(() => null);
    return head === f.sha ? null : `${f.sha.slice(0, 12)} is not the head of ${f.branch} and its run cannot be read`;
  }

  /** A CI failure: a note on the tasks of the pull request on that branch, or a bug task for a merge branch. */
  private ciFailed(repo: Repo, f: CiFailure, kind: WebhookKind): 'noted' | 'task_created' | 'task_noted' | 'ignored' {
    const { repos } = this.opts;
    const link = repos.gitLinks
      .list({ repo_id: repo.id, kind: 'pull_request', state: ['open'] })
      .find((l) => l.head === f.branch);
    if (link) {
      for (const id of link.task_ids) {
        const task = repos.tasks.get(id);
        if (task) noteTask(this.opts, task, `## CI failed on pull request #${link.number}\n- ${ciFailureLine(f)}`);
      }
      publishCiFailed(this.opts, repo, f, link.task_ids, `CI ${f.context} failed on pull request #${link.number}`);
      return 'noted';
    }
    if (f.branch !== repo.merge_to && f.branch !== repo.default_branch) return 'ignored';
    const { action, task } = fileCiFailure(this.opts, repo, f, `external:${kind}`);
    // `seen`: noted before on an open task, or the same failure of a closed CI task again (VM-1402: ignored).
    if (action === 'seen') return task.status === 'cancelled' || task.status === 'done' ? 'ignored' : 'task_noted';
    return action;
  }

  /**
   * Publishes `repo.pushed` unless the push is one of VibeMachine's own recent merge commits or the poller saw it before
   * its delivery came (VM-2227). A pass sees several pushes as one move: the first starts, the last ends where it does.
   */
  private pushed(repo: Repo, push: BranchPush, delivery: string | null = null): boolean {
    const now = (this.opts.now ?? Date.now)();
    if (push.after && ownMergeShas(this.opts.repos, repo, now).has(push.after)) return false;
    const latest = latestPush(this.opts.repos, repo, push.branch, now);
    if (latest?.via === 'poll' && (latest.after === push.after || latest.before === push.before)) return false;
    this.opts.events?.publish({
      type: 'repo.pushed',
      actor: 'system',
      project_id: repo.project_id,
      summary:
        push.after === null
          ? `branch ${push.branch} of ${repo.name} was deleted on the git server`
          : `${repo.name}: ${push.branch} ${push.before === null ? 'created' : 'moved'} on the git server (${push.after.slice(0, 12)})`,
      data: {
        repo_id: repo.id,
        repo: repo.name,
        branch: push.branch,
        before: push.before,
        after: push.after,
        ...(delivery ? { delivery } : {}),
      },
    });
    return true;
  }
}
