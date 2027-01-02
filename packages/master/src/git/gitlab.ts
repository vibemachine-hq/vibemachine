/**
 * GitLab implementation of {@link GitProvider} over the REST API v4 (task VM-16): gitlab.com or a self-managed GitLab,
 * with a personal (or group) access token with the `api` scope. Project repos live in a namespace — the configured
 * group (`group` or `group/subgroup`) or the token's user — and are addressed as `<namespace>/<name>`.
 *
 * Like GitHub, per-run tokens are not minted (`scopedTokens` false): the node clones, fetches and pushes with the
 * provider token, which never enters the run container (Gitea regular mode, VM-178).
 */
import type { RepoSettingChanges, RepoSettingFailure, RepoSettingKey, RepoSettingState } from '@vibem/shared';
import { changeGitlabSettings, gitlabSettings } from './gitlab-settings.js';
import type { RepoCall } from './host-settings.js';
import { cloneUrls } from './clone-host.js';
import { followSameOrigin, type FetchLike } from './fetch.js';
import {
  blobSha,
  DEFAULT_AUTHOR,
  enc,
  jsonRequest,
  mergeBranchAt,
  providerBaseUrl,
  serverMessage,
  sleep,
  type JsonResponse,
  deleteMergedHead,
  mergeCleanup,
  notOnHead,
} from './provider-http.js';
import {
  GitProviderError,
  type BranchChecks,
  type BranchPushAccess,
  type CommitFilesInput,
  type CommitFilesResult,
  type CreateRepoInput,
  type CreateTagInput,
  type CreateTagResult,
  type DeleteMergedBranchInput,
  type DeleteMergedBranchResult,
  type EnsureWebhookInput,
  type GitProvider,
  type GitProviderStatus,
  type IssueAuthorInfo,
  type MergeBranchInput,
  type MergeBranchResult,
  type OpenPullRequestInput,
  type ProtectBranchesInput,
  type ProviderCheck,
  type ProviderComment,
  type ProviderIssue,
  type PullRequestInfo,
  type ListIssuesOptions,
  type ListPullRequestsOptions,
  pullListLimit,
  type RemoteRepo,
  type ScopedToken,
  type SeedFile,
  type SeedInput,
} from './provider.js';

export interface GitLabProviderOptions {
  /** Web URL: `https://gitlab.com` (default) or a self-managed instance. */
  url?: string;
  /** Access token with the `api` scope, read on every call (it lives in the vault and may be rotated). */
  token: () => string | undefined;
  /** Group (`group/subgroup`) or user namespace that owns project repos; default: the token's user. */
  owner?: string;
  /** Clone URLs are built on `url` instead of the server's `external_url` (VM-3182); read on every call. */
  cloneFromUrl?: () => boolean;
  fetch?: FetchLike;
  /** Per-request timeout (default 15 s). */
  timeoutMs?: number;
  /** How long a merge request may stay unchecked before `mergeBranch` gives up (default 20 s). */
  mergeCheckMs?: number;
}

export const GITLAB_DEGRADED = [
  "No per-run tokens: nodes clone and push with this token; runs fetch through the master's read-only git proxy.",
  "Merges follow the project's merge method in GitLab (default: a merge commit; choose fast-forward there for a " +
    'linear history).',
  'Webhooks need Maintainer access to the project; without them merge requests and issues are polled every ' +
    'git.poll_minutes.',
];

/** Trigger flags of GitLab's project hook API (`POST /projects/:id/hooks`). */
const HOOK_FLAGS = [
  'push_events',
  'tag_push_events',
  'issues_events',
  'confidential_issues_events',
  'note_events',
  'confidential_note_events',
  'merge_requests_events',
  'pipeline_events',
  'job_events',
  'wiki_page_events',
  'deployment_events',
  'releases_events',
];

/** GitLab's "Maintainer" access level: pushes and merges to protected branches. */
const MAINTAINER = 40;
/** `detailed_merge_status` values that mean GitLab is still working out mergeability. */
const CHECKING = new Set(['unchecked', 'checking', 'preparing', 'approvals_syncing']);
/** `detailed_merge_status` values of a rule only people can satisfy or change (VM-2250): waiting does not help. */
const REFUSED = new Set([
  'not_approved',
  'requested_changes',
  'discussions_not_resolved',
  'draft_status',
  'jira_association_missing',
  'merge_request_blocked',
  'merge_time',
  'security_policy_violations',
  'status_checks_must_pass',
  'locked_paths',
  'locked_lfs_files',
  'title_regex',
]);
/** A required pipeline: it may have just passed, so these count as refused only when the wait is over. */
const PIPELINE_REQUIRED = new Set(['ci_must_pass', 'ci_still_running']);

interface GlProject {
  id: number;
  name: string;
  path: string;
  path_with_namespace: string;
  namespace?: { full_path?: string };
  http_url_to_repo: string;
  ssh_url_to_repo?: string;
  web_url: string;
  default_branch?: string | null;
  visibility?: string;
  empty_repo?: boolean;
}

interface GlMergeRequest {
  iid: number;
  web_url: string;
  title: string;
  state: string;
  source_branch?: string;
  target_branch?: string;
  source_project_id?: number | null;
  target_project_id?: number;
  merge_commit_sha?: string | null;
  squash_commit_sha?: string | null;
  sha?: string | null;
  description?: string | null;
  author?: { username?: string } | null;
  has_conflicts?: boolean;
  detailed_merge_status?: string;
  merge_status?: string;
}

interface GlNote {
  id: number;
  body?: string;
  author?: { username?: string };
  created_at?: string;
  system?: boolean;
  position?: { new_path?: string | null; old_path?: string | null } | null;
}

interface GlIssue {
  iid: number;
  title: string;
  description?: string | null;
  state: string;
  labels?: string[];
  web_url: string;
  author?: { username?: string };
  updated_at: string;
}

interface Opts {
  body?: unknown;
  allow?: number[];
  /** Follow the redirect of a renamed repo within the API's origin. */
  follow?: boolean;
}

export class GitLabProvider implements GitProvider {
  readonly name = 'gitlab';
  readonly capabilities = {
    repos: true,
    scopedTokens: false,
    pullRequests: true,
    branchProtection: true,
    merge: true,
    mergeCommit: true,
  };
  readonly url: string;
  private readonly api: string;
  private readonly fetchFn: FetchLike;
  private readonly timeoutMs: number;
  private identity: Promise<string> | undefined;
  private ns: Promise<{ id: number; path: string; kind: string }> | undefined;

  constructor(private readonly opts: GitLabProviderOptions) {
    this.url = providerBaseUrl('GitLab', opts.url ?? 'https://gitlab.com')
      .toString()
      .replace(/\/+$/, '');
    this.api = `${this.url}/api/v4`;
    this.fetchFn = opts.fetch ?? ((url, init) => fetch(url, init));
    this.timeoutMs = opts.timeoutMs ?? 15_000;
  }

  private toRemote(p: GlProject): RemoteRepo {
    return toRemote(p, this.opts.cloneFromUrl?.() ? this.url : null);
  }

  async check(): Promise<GitProviderStatus> {
    const status: GitProviderStatus = { kind: 'gitlab', ok: false, url: this.url };
    this.identity = undefined;
    this.ns = undefined;
    try {
      status.owner = (await this.namespace()).path;
      const v = await this.request<{ version?: string }>('GET', '/version', { allow: [403, 404] });
      if (v.status === 200 && v.body?.version) status.version = v.body.version;
      status.degraded = [...GITLAB_DEGRADED];
      status.ok = true;
    } catch (err) {
      status.error = err instanceof Error ? err.message : String(err);
      this.ns = undefined;
    }
    return status;
  }

  /** GitLab takes any user name with a token over https; `oauth2` is the documented one. */
  async gitCredential(): Promise<{ username: string; password: string } | null> {
    const token = this.opts.token();
    if (!token) return null;
    return { username: 'oauth2', password: token };
  }

  async createRepo(input: CreateRepoInput): Promise<RemoteRepo> {
    const ns = await this.namespace();
    const res = await this.request<GlProject>('POST', '/projects', {
      body: {
        name: input.name,
        path: input.name,
        namespace_id: ns.id,
        description: input.description ?? '',
        visibility: (input.private ?? true) ? 'private' : 'public',
        initialize_with_readme: input.autoInit ?? false,
        default_branch: input.defaultBranch ?? 'main',
      },
      allow: [400, 409],
    });
    if (res.status === 400 || res.status === 409) {
      const msg = serverMessage(res.body);
      if (/taken|exists/i.test(msg)) {
        throw new GitProviderError('exists', `repo ${ns.path}/${input.name} already exists`, 409);
      }
      throw new GitProviderError('invalid', `GitLab rejected the repo${msg}`, res.status);
    }
    return this.toRemote(res.body as GlProject);
  }

  async getRepo(name: string): Promise<RemoteRepo | null> {
    return this.readRepo(name);
  }

  async resolveRepo(name: string): Promise<RemoteRepo | null> {
    return this.readRepo(name, true);
  }

  private async readRepo(name: string, follow = false): Promise<RemoteRepo | null> {
    const res = await this.request<GlProject>('GET', await this.projectPath(name), { allow: [404], follow });
    return res.status === 404 || !res.body ? null : this.toRemote(res.body);
  }

  async repoSettings(name: string, only?: readonly RepoSettingKey[]): Promise<RepoSettingState[] | null> {
    return gitlabSettings(await this.repoCall(name), only);
  }

  async changeRepoSettings(name: string, changes: RepoSettingChanges): Promise<RepoSettingFailure[]> {
    return changeGitlabSettings(changes, await this.repoCall(name));
  }

  private async repoCall(name: string): Promise<RepoCall> {
    const repo = await this.projectPath(name);
    return async <T>(method: string, path: string, body?: unknown) =>
      (await this.request<T>(method, `${repo}${path}`, body === undefined ? {} : { body })).body;
  }

  async deleteRepo(name: string): Promise<boolean> {
    const res = await this.request('DELETE', await this.projectPath(name), { allow: [404] });
    return res.status !== 404;
  }

  async seedFiles(input: SeedInput): Promise<void> {
    await this.commit(input, false);
  }

  async commitFiles(input: CommitFilesInput): Promise<CommitFilesResult> {
    return this.commit(input, true);
  }

  /** One commit through the commits API (it creates the branch in an empty repo); unchanged files skipped on request. */
  private async commit(input: CommitFilesInput, skipUnchanged: boolean): Promise<CommitFilesResult> {
    const project = await this.projectPath(input.repo);
    const branch = input.branch ?? 'main';
    const info = await this.request<GlProject>('GET', project, { allow: [404] });
    if (info.status === 404 || !info.body) throw new GitProviderError('not_found', `repo ${input.repo} not found`, 404);
    const empty = info.body.empty_repo === true;
    const ops: { action: 'create' | 'update'; file: SeedFile }[] = [];
    for (const f of input.files) {
      if (empty) {
        ops.push({ action: 'create', file: f });
        continue;
      }
      const cur = await this.request<{ blob_id?: string }>(
        'GET',
        `${project}/repository/files/${enc(f.path)}?ref=${enc(branch)}`,
        { allow: [404] },
      );
      if (cur.status === 404) ops.push({ action: 'create', file: f });
      else if (!skipUnchanged || cur.body?.blob_id !== blobSha(f.content)) ops.push({ action: 'update', file: f });
    }
    if (ops.length === 0) return { commit: null, changed: [] };
    const identity = input.author ?? DEFAULT_AUTHOR;
    const res = await this.request<{ id?: string }>('POST', `${project}/repository/commits`, {
      body: {
        branch,
        commit_message: input.message,
        author_name: identity.name,
        author_email: identity.email,
        actions: ops.map((o) => ({
          action: o.action,
          file_path: o.file.path,
          encoding: 'base64',
          content: Buffer.from(o.file.content, 'utf8').toString('base64'),
        })),
      },
    });
    return { commit: res.body?.id ?? null, changed: ops.map((o) => o.file.path) };
  }

  issueScopedToken(): Promise<ScopedToken> {
    return Promise.reject(
      new GitProviderError(
        'unauthorized',
        'GitLab per-run tokens are not minted; nodes push with the provider token',
        403,
      ),
    );
  }

  revokeScopedTokens(): Promise<void> {
    return Promise.resolve();
  }

  revokePrincipal(): Promise<boolean> {
    return Promise.resolve(false);
  }

  /**
   * Protected branches (they apply before a branch exists): pushes and merges by Maintainers (the token's user), no
   * force push; GitLab refuses to delete a protected branch. Created or updated in place.
   */
  async protectBranches(input: ProtectBranchesInput): Promise<void> {
    const project = await this.projectPath(input.repo);
    const existing = await this.request<{ name: string }[]>('GET', `${project}/protected_branches?per_page=100`);
    const names = new Set((existing.body ?? []).map((b) => b.name));
    for (const branch of [...new Set(input.branches)]) {
      if (names.has(branch)) {
        await this.request('PATCH', `${project}/protected_branches/${enc(branch)}`, {
          body: { allow_force_push: false },
        });
      } else {
        await this.request('POST', `${project}/protected_branches`, {
          body: {
            name: branch,
            push_access_level: MAINTAINER,
            merge_access_level: MAINTAINER,
            allow_force_push: false,
          },
        });
      }
    }
  }

  /**
   * Post-run merge through a merge request the master opens and merges at once (GitLab has no API to move a branch).
   * GitLab works out mergeability in the background: the request is polled until it is checked. A conflict closes it
   * and lists the files `head` changes. A rule that forbids the merge (a missing approval, a required pipeline; VM-2250)
   * is `refused`, its merge request stays open. Fast-forward or merge commit follows the project's merge method.
   */
  async mergeBranch(input: MergeBranchInput): Promise<MergeBranchResult> {
    const project = await this.projectPath(input.repo);
    if (input.sha) {
      // A given commit of `head` (VM-1438: what a gate tested, the branch may have moved on): a merge request merges
      // branches only, so a temporary branch at the commit is merged and removed again.
      const tip = await this.branchHead(input.repo, input.head);
      if (tip === null) return { status: 'missing', message: `branch ${input.head} not found in ${input.repo}` };
      const sha = await this.commitSha(input.repo, input.sha);
      if (sha === null) return { status: 'missing', message: `commit ${input.sha} not found in ${input.repo}` };
      // VM-1788: only a commit of `head` (its tip or an ancestor: it has no commit the tip lacks), never one of another
      // branch.
      if (sha !== tip && (await this.compare(project, tip, sha))?.commits !== 0)
        return { status: 'missing', message: notOnHead(input.sha, input.head, input.repo) };
      const temp = mergeBranchAt(sha);
      await this.deleteBranch(project, temp);
      await this.request('POST', `${project}/repository/branches?branch=${enc(temp)}&ref=${enc(sha)}`);
      try {
        const r = await this.mergeBranch({ ...input, head: temp, sha: undefined, deleteHead: false });
        if (r.status === 'conflict' || r.status === 'refused' || r.status === 'missing') return r;
        return { ...r, ...(await this.dropHead(project, input)) };
      } finally {
        await this.deleteBranch(project, temp);
      }
    }
    const headSha = await this.branchHead(input.repo, input.head);
    if (headSha === null) return { status: 'missing', message: `branch ${input.head} not found in ${input.repo}` };
    const baseSha = await this.branchHead(input.repo, input.base);
    if (baseSha === null) {
      await this.request('POST', `${project}/repository/branches?branch=${enc(input.base)}&ref=${enc(headSha)}`);
      return { status: 'fast_forward', sha: headSha, ...(await this.dropHead(project, input)) };
    }
    if (baseSha === headSha) return { status: 'up_to_date' };
    const ahead = await this.compare(project, input.base, input.head);
    if (ahead && ahead.commits === 0) return { status: 'up_to_date' };
    const { mr, opened } = await this.ensureMergeRequest(project, input.head, input.base, input.title, '');
    const deadline = Date.now() + (this.opts.mergeCheckMs ?? 20_000);
    for (let tries = 0; ; tries++) {
      if (tries > 0) await sleep(500);
      const cur = await this.request<GlMergeRequest>('GET', `${project}/merge_requests/${mr.iid}`);
      const m = cur.body!;
      if (m.state === 'merged') break;
      const detail = m.detailed_merge_status ?? m.merge_status ?? '';
      if (m.has_conflicts || detail === 'conflict' || detail === 'cannot_be_merged' || detail === 'need_rebase') {
        const files = ahead?.files ?? [];
        // One that was open before is somebody's own and stays open (VM-2455).
        if (opened) {
          await this.request('PUT', `${project}/merge_requests/${mr.iid}`, { body: { state_event: 'close' } });
        }
        return { status: 'conflict', files };
      }
      if (!CHECKING.has(detail)) {
        const merged = await this.request('PUT', `${project}/merge_requests/${mr.iid}/merge`, {
          // Deleted apart, after the merge: GitLab silently keeps a source branch it may not delete.
          body: { merge_commit_message: input.title, should_remove_source_branch: false },
          allow: [405, 406, 409, 422],
        });
        if (merged.status < 300) break;
        if (REFUSED.has(detail) || (PIPELINE_REQUIRED.has(detail) && Date.now() >= deadline)) {
          return {
            status: 'refused',
            message:
              `GitLab refused to merge ${input.head} into ${input.base}: ${detail.replaceAll('_', ' ')} ` +
              `(${merged.status})${serverMessage(merged.body)}`,
          };
        }
      }
      if (Date.now() >= deadline) {
        throw new GitProviderError('unavailable', `GitLab did not merge ${input.head} into ${input.base} (${detail})`);
      }
    }
    const sha = await this.branchHead(input.repo, input.base);
    return {
      status: sha === headSha ? 'fast_forward' : 'merged',
      sha,
      ...(await this.dropHead(project, input)),
    };
  }

  async deleteMergedBranch(input: DeleteMergedBranchInput): Promise<DeleteMergedBranchResult> {
    const project = await this.projectPath(input.repo);
    if ((await this.branchHead(input.repo, input.base)) === null) return 'missing';
    if ((await this.branchHead(input.repo, input.branch)) === null) return 'missing';
    const cmp = await this.compare(project, input.base, input.branch);
    if (!cmp) return 'missing';
    if (cmp.commits > 0) return 'not_merged';
    return (await this.deleteMerged(project, input.branch, input.base)) ? 'deleted' : 'missing';
  }

  private deleteMerged(project: string, head: string, base: string): Promise<boolean> {
    return deleteMergedHead(head, base, {
      defaultBranch: async () => (await this.request<GlProject>('GET', project)).body?.default_branch,
      setDefaultBranch: (branch) => this.request('PUT', project, { body: { default_branch: branch } }),
      remove: () => this.deleteBranch(project, head),
    });
  }

  private dropHead(project: string, input: MergeBranchInput): Promise<{ cleanup?: string }> {
    return mergeCleanup(input.deleteHead === true && (() => this.deleteMerged(project, input.head, input.base)));
  }

  async openPullRequest(input: OpenPullRequestInput): Promise<PullRequestInfo> {
    const project = await this.projectPath(input.repo);
    const { title, body: description } = input;
    const { mr, opened } = await this.ensureMergeRequest(project, input.head, input.base, title, description);
    if (opened) return toPull(mr);
    const updated = await this.request<GlMergeRequest>('PUT', `${project}/merge_requests/${mr.iid}`, {
      body: { title, ...(description ? { description } : {}) },
    });
    return toPull(updated.body?.iid ? updated.body : mr);
  }

  async getPullRequest(name: string, number: number): Promise<PullRequestInfo | null> {
    const project = await this.projectPath(name);
    const r = await this.request<GlMergeRequest>('GET', `${project}/merge_requests/${number}`, { allow: [404] });
    return r.status === 404 || !r.body
      ? null
      : { ...toPull(r.body), body: r.body.description ?? '', ...(r.body.sha ? { headSha: r.body.sha } : {}) };
  }

  /**
   * Notes of a merge request or issue, oldest first. User notes are `comment`s (a diff note keeps its file); the
   * system notes "approved this merge request" and "requested changes" become `review` verdicts (same id sequence,
   * tracked apart by provider sync). Other system notes are skipped.
   */
  async listComments(name: string, number: number, opts: { pullRequest?: boolean } = {}): Promise<ProviderComment[]> {
    const project = await this.projectPath(name);
    const kind = opts.pullRequest ? 'merge_requests' : 'issues';
    const notes = await this.pages<GlNote>(`${project}/${kind}/${number}/notes?sort=asc&order_by=created_at`);
    const out: ProviderComment[] = [];
    for (const n of notes) {
      const body = n.body ?? '';
      const common = {
        id: n.id,
        author: n.author?.username ?? '',
        url: `${this.url}/${(await this.namespace()).path}/${name}/-/${kind}/${number}#note_${n.id}`,
        createdAt: n.created_at ?? '',
      };
      if (n.system) {
        const state = /^requested changes/i.test(body)
          ? 'REQUEST_CHANGES'
          : /^approved this merge request/i.test(body)
            ? 'APPROVED'
            : null;
        if (opts.pullRequest && state) out.push({ ...common, kind: 'review', body, path: null, state });
        continue;
      }
      out.push({
        ...common,
        kind: 'comment',
        body,
        path: n.position?.new_path ?? n.position?.old_path ?? null,
        state: null,
      });
    }
    return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id - b.id);
  }

  /**
   * One page of merge requests, newest first. GitLab keeps `merged` apart from `closed`: `closed` here asks for all
   * and keeps the merged, closed and locked ones.
   */
  async listPullRequests(name: string, opts: ListPullRequestsOptions = {}): Promise<PullRequestInfo[]> {
    const project = await this.projectPath(name);
    const limit = pullListLimit(opts.limit);
    const page = Math.max(1, Math.floor(opts.page ?? 1));
    const list = (state: string) => `${project}/merge_requests?state=${state}&order_by=created_at&sort=desc`;
    if (opts.state === 'closed') {
      const done = (all: GlMergeRequest[]) => all.map(toPull).filter((p) => p.state !== 'open');
      const all = await this.pages<GlMergeRequest>(list('all'), (found) => done(found).length >= page * limit);
      return done(all).slice((page - 1) * limit, page * limit);
    }
    const state = opts.state === 'all' ? 'all' : 'opened';
    const r = await this.request<GlMergeRequest[]>('GET', `${list(state)}&per_page=${limit}&page=${page}`);
    return (r.body ?? []).map(toPull).slice(0, limit);
  }

  async listIssues(name: string, opts: ListIssuesOptions = {}): Promise<ProviderIssue[]> {
    const project = await this.projectPath(name);
    const since = opts.since ? `&updated_after=${enc(opts.since)}` : '';
    const state = opts.state === 'open' ? 'opened' : (opts.state ?? 'all');
    const issues = await this.pages<GlIssue>(
      `${project}/issues?state=${state}&order_by=updated_at&sort=desc${since}`,
      (found) => !!opts.max && found.length >= opts.max,
    );
    return issues.map(toIssue);
  }

  async getIssue(name: string, number: number): Promise<ProviderIssue | null> {
    const project = await this.projectPath(name);
    const r = await this.request<GlIssue>('GET', `${project}/issues/${number}`, { allow: [404] });
    return r.status === 404 || !r.body ? null : toIssue(r.body);
  }

  /**
   * An issue author's trust and merged merge requests (task VM-1226): the owner of a user namespace by name; a project
   * member (inherited from groups too) with Developer access or more is a collaborator, Owner (50) on a group project
   * the owner; merged merge requests by the author counted (one page of 100).
   */
  async issueAuthor(name: string, login: string): Promise<IssueAuthorInfo> {
    const ns = await this.namespace();
    const project = await this.projectPath(name);
    const mrs = await this.request<unknown[]>(
      'GET',
      `${project}/merge_requests?state=merged&author_username=${enc(login)}&per_page=100&page=1`,
      { allow: [403, 404] },
    );
    const merged = Array.isArray(mrs.body) ? mrs.body.length : null;
    if (ns.kind === 'user' && login.toLowerCase() === ns.path.toLowerCase())
      return { trust: 'owner', merged_prs: merged };
    const members = await this.request<{ username?: string; access_level?: number }[]>(
      'GET',
      `${project}/members/all?query=${enc(login)}&per_page=100`,
      { allow: [403, 404] },
    );
    const member = Array.isArray(members.body)
      ? members.body.find((m) => m.username?.toLowerCase() === login.toLowerCase())
      : undefined;
    const level = member?.access_level ?? 0;
    if (level >= 50) return { trust: 'owner', merged_prs: merged };
    if (level >= 30) return { trust: 'collaborator', merged_prs: merged };
    return { trust: merged ? 'contributor' : null, merged_prs: merged };
  }

  async commentIssue(name: string, number: number, body: string, opts: { close?: boolean } = {}): Promise<void> {
    const project = await this.projectPath(name);
    // An issue and a merge request may share a number: notes go to the issue unless only a merge request has it.
    const issue = await this.request('GET', `${project}/issues/${number}`, { allow: [404] });
    const kind = issue.status === 404 ? 'merge_requests' : 'issues';
    if (body) await this.request('POST', `${project}/${kind}/${number}/notes`, { body: { body } });
    if (opts.close) await this.request('PUT', `${project}/${kind}/${number}`, { body: { state_event: 'close' } });
  }

  /** Merge requests are numbered apart from issues. */
  async commentPullRequest(name: string, number: number, body: string): Promise<void> {
    const project = await this.projectPath(name);
    await this.request('POST', `${project}/merge_requests/${number}/notes`, { body: { body } });
  }

  /**
   * The project's webhook to the master (task VM-781): one hook per URL with the secret as its token
   * (`X-Gitlab-Token`); `events` are the hook API's `*_events` flags to turn on, every other trigger is off (pushes and
   * tags included). An existing hook with the same URL is updated.
   */
  async ensureWebhook(input: EnsureWebhookInput): Promise<{ status: 'created' | 'updated'; events: string[] }> {
    const project = await this.projectPath(input.repo);
    const hooks = await this.pages<{ id: number; url?: string }>(`${project}/hooks`);
    const existing = hooks.find((h) => h.url === input.url);
    const flags = Object.fromEntries(HOOK_FLAGS.map((f) => [f, input.events.includes(f)]));
    const body = { url: input.url, token: input.secret, enable_ssl_verification: true, ...flags };
    const r = existing
      ? await this.request('PUT', `${project}/hooks/${existing.id}`, { body, allow: [400, 422] })
      : await this.request('POST', `${project}/hooks`, { body, allow: [400, 422] });
    if (r.status >= 300)
      throw new GitProviderError('invalid', `GitLab refused the webhook${serverMessage(r.body)}`, 422);
    return { status: existing ? 'updated' : 'created', events: input.events.filter((e) => HOOK_FLAGS.includes(e)) };
  }

  async branchHead(name: string, branch: string): Promise<string | null> {
    const project = await this.projectPath(name);
    const r = await this.request<{ commit?: { id?: string } }>('GET', `${project}/repository/branches/${enc(branch)}`, {
      allow: [404],
    });
    return r.status === 404 ? null : (r.body?.commit?.id ?? null);
  }

  /**
   * Branch protection of a branch for the token's user (VM-2184): GitLab's branch answer has `protected` and
   * `can_push` (the current user, protected-branch access levels applied); null when the branch does not exist.
   */
  async branchPushAccess(name: string, branch: string): Promise<BranchPushAccess | null> {
    const project = await this.projectPath(name);
    const r = await this.request<{ protected?: boolean; can_push?: boolean }>(
      'GET',
      `${project}/repository/branches/${enc(branch)}`,
      { allow: [404] },
    );
    if (r.status === 404 || !r.body) return null;
    return {
      protected: r.body.protected === true,
      canPush: typeof r.body.can_push === 'boolean' ? r.body.can_push : null,
    };
  }

  /** The newest commits of a branch, newest first (VM-1438: where `check_ci` searches for a green gate). */
  async recentCommits(name: string, branch: string, limit: number): Promise<string[] | null> {
    if ((await this.branchHead(name, branch)) === null) return null;
    const project = await this.projectPath(name);
    const n = Math.max(1, Math.min(100, limit));
    const r = await this.request<{ id?: string }[]>(
      'GET',
      `${project}/repository/commits?ref_name=${enc(branch)}&per_page=${n}`,
      { allow: [404] },
    );
    if (r.status !== 200 || !Array.isArray(r.body)) return null;
    return r.body.map((c) => c.id ?? '').filter(Boolean);
  }

  /** The commit a branch, tag or (short) sha names; null when none does (task VM-1367). */
  private async commitSha(name: string, ref: string): Promise<string | null> {
    const project = await this.projectPath(name);
    const r = await this.request<{ id?: string }>('GET', `${project}/repository/commits/${enc(ref)}`, {
      allow: [400, 404],
    });
    return r.status === 200 ? (r.body?.id ?? null) : null;
  }

  /** The commit a tag points at (GitLab dereferences annotated tags); null when it does not exist (VM-1367). */
  async tagSha(name: string, tag: string): Promise<string | null> {
    const project = await this.projectPath(name);
    const r = await this.request<{ commit?: { id?: string } }>('GET', `${project}/repository/tags/${enc(tag)}`, {
      allow: [404],
    });
    return r.status === 200 ? (r.body?.commit?.id ?? null) : null;
  }

  /**
   * A tag (task VM-1367): lightweight, or annotated with `message`. GitLab writes the token's user as the tagger
   * (`identity` is not settable). An existing tag is never moved; a protected tag pattern refusing it is an error.
   */
  async createTag(input: CreateTagInput): Promise<CreateTagResult> {
    const project = await this.projectPath(input.repo);
    const existing = await this.tagSha(input.repo, input.name);
    if (existing) return { status: 'exists', sha: existing };
    const sha = await this.commitSha(input.repo, input.ref);
    if (!sha) return { status: 'missing', message: `ref ${input.ref} not found in ${input.repo}` };
    const r = await this.request<{ commit?: { id?: string } }>('POST', `${project}/repository/tags`, {
      body: { tag_name: input.name, ref: sha, ...(input.message ? { message: input.message } : {}) },
      allow: [400, 403, 409, 422],
    });
    if (r.status < 300) return { status: 'created', sha: r.body?.commit?.id ?? sha };
    const now = await this.tagSha(input.repo, input.name);
    if (now) return { status: 'exists', sha: now };
    throw new GitProviderError('invalid', `GitLab refused the tag ${input.name}${serverMessage(r.body)}`, r.status);
  }

  /**
   * The CI checks of the commit `ref` names (task VM-1367): its commit statuses, which on GitLab include every CI job
   * of its pipelines (latest attempt only) and external statuses, all of them or an error (VM-2904). A job
   * allowed to fail does not fail the check.
   */
  async commitChecks(name: string, ref: string, opts: { partial?: boolean } = {}): Promise<BranchChecks | null> {
    const sha = await this.commitSha(name, ref);
    if (!sha) return null;
    const project = await this.projectPath(name);
    const path = `${project}/repository/commits/${sha}/statuses`;
    const statuses = await this.pages<GlCommitStatus>(path);
    if (!opts.partial && statuses.length >= LIST_PAGES * 100) {
      const more = await this.request<GlCommitStatus[]>('GET', `${path}?per_page=100&page=${LIST_PAGES + 1}`);
      if (more.body?.length !== 0) {
        throw new GitProviderError(
          'unavailable',
          `${ref} has more than ${LIST_PAGES * 100} commit statuses on GitLab: not all of them were read`,
        );
      }
    }
    return { sha, checks: statuses.map(glCheck) };
  }

  private async ensureMergeRequest(
    project: string,
    head: string,
    base: string,
    title: string,
    description: string,
  ): Promise<{ mr: GlMergeRequest; opened: boolean }> {
    const created = await this.request<GlMergeRequest>('POST', `${project}/merge_requests`, {
      body: { source_branch: head, target_branch: base, title, description },
      allow: [409, 422],
    });
    if (created.status < 300) return { mr: created.body!, opened: true };
    const open = await this.pages<GlMergeRequest>(
      `${project}/merge_requests?state=opened&source_branch=${enc(head)}&target_branch=${enc(base)}`,
    );
    // The list holds every request into the project: only one from the project's own branch is ours (VM-2413).
    const found = open.find((m) => !!m.source_project_id && m.source_project_id === m.target_project_id);
    if (!found) {
      throw new GitProviderError('invalid', `GitLab refused the merge request${serverMessage(created.body)}`, 422);
    }
    return { mr: found, opened: false };
  }

  /** Commits of `head` that `base` lacks (`from=base&to=head`, merge-base diff) and the files they change. */
  private async compare(
    project: string,
    base: string,
    head: string,
  ): Promise<{ commits: number; files: string[] } | null> {
    const r = await this.request<{ commits?: unknown[]; diffs?: { new_path?: string; old_path?: string }[] }>(
      'GET',
      `${project}/repository/compare?from=${enc(base)}&to=${enc(head)}`,
      { allow: [404] },
    );
    if (r.status === 404 || !r.body) return null;
    return {
      commits: (r.body.commits ?? []).length,
      files: (r.body.diffs ?? []).map((d) => d.new_path ?? d.old_path ?? '').filter(Boolean),
    };
  }

  private async deleteBranch(project: string, branch: string): Promise<boolean> {
    const r = await this.request('DELETE', `${project}/repository/branches/${enc(branch)}`, { allow: [404] });
    return r.status !== 404;
  }

  /**
   * A project access token on the repo `name` (task VM-1206, per-run MCP tokens): `scopes` at `accessLevel`, expiring
   * at the start of `expiresAt` (a UTC date: GitLab expires by day). Needs Maintainer on the project and `api`.
   * Returns the token and `<project id>:<token id>` for {@link revokeProjectToken}.
   */
  async mintProjectToken(
    name: string,
    input: { tokenName: string; scopes: string[]; accessLevel: number; expiresAt: string },
  ): Promise<{ token: string; ref: string; expiresAt: string | null }> {
    const project = await this.projectPath(name);
    const info = await this.request<{ id?: number }>('GET', project, { allow: [404] });
    if (info.status === 404 || !info.body?.id) {
      throw new GitProviderError('not_found', `GitLab project ${name} does not exist or the token cannot see it`, 404);
    }
    const r = await this.request<{ id?: number; token?: string; expires_at?: string | null }>(
      'POST',
      `/projects/${info.body.id}/access_tokens`,
      {
        body: {
          name: input.tokenName,
          scopes: input.scopes,
          access_level: input.accessLevel,
          expires_at: input.expiresAt,
        },
        allow: [400, 403],
      },
    );
    if (r.status === 403) {
      throw new GitProviderError(
        'unauthorized',
        `GitLab refused a project access token on ${name} (403): the integration's token needs Maintainer and api`,
        403,
      );
    }
    if (r.status === 400 || !r.body?.token || typeof r.body.id !== 'number') {
      throw new GitProviderError('invalid', `GitLab refused the project access token${serverMessage(r.body)}`, 400);
    }
    const expires = r.body.expires_at ?? input.expiresAt;
    return {
      token: r.body.token,
      ref: `${info.body.id}:${r.body.id}`,
      expiresAt: expires ? `${expires.slice(0, 10)}T00:00:00Z` : null,
    };
  }

  /** Revokes a project access token minted by {@link mintProjectToken} (`ref` = `<project id>:<token id>`); a gone one counts. */
  async revokeProjectToken(ref: string): Promise<void> {
    const m = /^(\d+):(\d+)$/.exec(ref);
    if (!m) throw new GitProviderError('invalid', `not a GitLab project token ref: ${ref}`, 400);
    await this.request('DELETE', `/projects/${m[1]}/access_tokens/${m[2]}`, { allow: [404] });
  }

  /** `/projects/<namespace%2Fname>`. */
  private async projectPath(name: string): Promise<string> {
    const ns = await this.namespace();
    return `/projects/${enc(`${ns.path}/${name}`)}`;
  }

  private async pages<T>(path: string, enough?: (items: T[]) => boolean): Promise<T[]> {
    const out: T[] = [];
    const sep = path.includes('?') ? '&' : '?';
    for (let page = 1; page <= LIST_PAGES; page++) {
      const r = await this.request<T[]>('GET', `${path}${sep}per_page=100&page=${page}`);
      const items = r.body ?? [];
      out.push(...items);
      if (items.length < 100 || enough?.(out)) break;
    }
    return out;
  }

  private tokenUser(): Promise<string> {
    this.identity ??= (async () => {
      const me = await this.request<{ username?: string }>('GET', '/user');
      if (!me.body?.username) throw new GitProviderError('unavailable', 'GitLab did not name the token user');
      return me.body.username;
    })();
    this.identity.catch(() => (this.identity = undefined));
    return this.identity;
  }

  /** The namespace of project repos: the configured group/user path or the token user's own namespace. */
  private namespace(): Promise<{ id: number; path: string; kind: string }> {
    this.ns ??= (async () => {
      const path = this.opts.owner?.replace(/^\/+|\/+$/g, '') || (await this.tokenUser());
      const r = await this.request<{ id?: number; full_path?: string; kind?: string }>(
        'GET',
        `/namespaces/${enc(path)}`,
        { allow: [404] },
      );
      if (r.status === 404 || !r.body?.id) {
        throw new GitProviderError('not_found', `GitLab namespace "${path}" does not exist`, 404);
      }
      return { id: r.body.id, path: r.body.full_path ?? path, kind: r.body.kind ?? 'user' };
    })();
    this.ns.catch(() => (this.ns = undefined));
    return this.ns;
  }

  private request<T = unknown>(method: string, path: string, opts: Opts = {}): Promise<JsonResponse<T>> {
    const token = this.opts.token();
    if (!token) {
      return Promise.reject(new GitProviderError('not_configured', 'GitLab token is not set in the vault'));
    }
    return jsonRequest<T>({
      label: 'GitLab',
      fetch: opts.follow ? followSameOrigin(this.fetchFn) : this.fetchFn,
      timeoutMs: this.timeoutMs,
      url: `${this.api}${path}`,
      method,
      headers: { 'private-token': token },
      ...(opts.body !== undefined ? { body: opts.body } : {}),
      ...(opts.allow ? { allow: opts.allow } : {}),
      where: path,
    });
  }
}

interface GlCommitStatus {
  name?: string;
  status?: string;
  target_url?: string | null;
  description?: string | null;
  allow_failure?: boolean;
}

/** Pages of 100 items of a list read at most. */
const LIST_PAGES = 10;

/** GitLab's commit/job states in {@link ProviderCheck} terms (cancelled counts as pending, like GitHub's). */
function glCheck(st: GlCommitStatus): ProviderCheck {
  const raw = st.status ?? '';
  const allowed = st.allow_failure === true;
  const state: ProviderCheck['state'] =
    raw === 'success' || raw === 'skipped'
      ? 'success'
      : raw === 'failed'
        ? allowed
          ? 'success'
          : 'failure'
        : raw === 'manual' && allowed
          ? 'success'
          : 'pending';
  const description = st.description ?? (raw === 'failed' && allowed ? 'failed (allowed to fail)' : '');
  return { name: st.name ?? 'status', state, url: st.target_url ?? null, description };
}

function toIssue(i: GlIssue): ProviderIssue {
  return {
    number: i.iid,
    title: i.title,
    body: i.description ?? '',
    state: i.state === 'closed' ? 'closed' : 'open',
    labels: i.labels ?? [],
    url: i.web_url,
    author: i.author?.username ?? '',
    updatedAt: i.updated_at,
  };
}

function toPull(m: GlMergeRequest): PullRequestInfo {
  const merged = m.state === 'merged';
  return {
    number: m.iid,
    url: m.web_url,
    title: m.title,
    state: merged ? 'merged' : m.state === 'closed' || m.state === 'locked' ? 'closed' : 'open',
    head: m.source_branch ?? '',
    base: m.target_branch ?? '',
    mergeSha: merged ? (m.merge_commit_sha ?? m.squash_commit_sha ?? m.sha ?? null) : null,
    ...(m.author?.username ? { author: m.author.username } : {}),
  };
}

function toRemote(p: GlProject, own: string | null): RemoteRepo {
  const owner = p.namespace?.full_path ?? p.path_with_namespace.split('/').slice(0, -1).join('/');
  return {
    owner,
    name: p.path,
    fullName: p.path_with_namespace,
    ...cloneUrls(p.http_url_to_repo, p.path_with_namespace, own),
    sshUrl: p.ssh_url_to_repo ?? '',
    htmlUrl: p.web_url,
    defaultBranch: p.default_branch ?? 'main',
    private: p.visibility !== 'public',
    empty: p.empty_repo === true,
  };
}
