import type { RepoSettingChanges, RepoSettingFailure, RepoSettingKey, RepoSettingState } from '@vibem/shared';
import { changeGiteaSettings, giteaSettings } from './gitea-settings.js';
import type { RepoCall } from './host-settings.js';
import { randomBytes } from 'node:crypto';
import { maskUrlSecrets } from '../server-environment.js';
import { cloneUrls } from './clone-host.js';
import { fetchFailure, followSameOrigin, type FetchLike } from './fetch.js';
import { machineUsername } from './naming.js';
import { deleteMergedHead, mergeCleanup } from './provider-http.js';
import {
  GitProviderError,
  type CommitFilesInput,
  type CommitFilesResult,
  type BranchChecks,
  type BranchPushAccess,
  type CreateRepoInput,
  type CreateTagInput,
  type CreateTagResult,
  type ProviderCheck,
  type GitProvider,
  type GitProviderStatus,
  type IssueAuthorInfo,
  type MachineAccount,
  type DeleteMergedBranchInput,
  type DeleteMergedBranchResult,
  type EnsureWebhookInput,
  type MergeBranchInput,
  type MergeBranchResult,
  type OpenPullRequestInput,
  type ProviderComment,
  type ProviderIssue,
  type PullRequestInfo,
  type ListIssuesOptions,
  type ListPullRequestsOptions,
  pullListLimit,
  type ProtectBranchesInput,
  type ReadFileInput,
  type RepoFile,
  type RemoteRepo,
  type RepoAccess,
  type ScopedToken,
  type ScopedTokenInput,
  type SeedInput,
} from './provider.js';

export interface GiteaProviderOptions {
  /** Base URL of the Gitea server, e.g. `http://192.0.2.10:3000`. */
  url: string;
  /**
   * API token, read on every call (it lives in the vault and may be set or rotated after startup). A site admin's
   * token enables machine accounts and per-run tokens; a regular user's token works in `regular` mode (task VM-64).
   */
  token: () => string | undefined;
  /** Organisation or user that owns project repos; default: the token's user. */
  owner?: string;
  /** The product in messages (default Gitea; Forgejo shares this class). */
  label?: string;
  /** Clone URLs are built on `url` instead of the server's `ROOT_URL` (VM-3182); read on every call. */
  cloneFromUrl?: () => boolean;
  fetch?: FetchLike;
  /** Per-request timeout (default 15 s). */
  timeoutMs?: number;
  /** How long a pull request may stay unmergeable before `mergeBranch` calls it a conflict (default 10 s). */
  mergeCheckMs?: number;
}

/**
 * What a regular (non-admin) token cannot do (task VM-64), shown by `check()` and Settings › Git. Runs get no Gitea
 * credential inside their container; their node clones, fetches and pushes with this token instead (task VM-178).
 * Scoped in-container access without admin rights: VM-146.
 */
const regularDegraded = (label: string): string[] => [
  `No per-run ${label} tokens (machine accounts need a site-admin token): nodes clone and push with this token; ` +
    `runs fetch through the master's read-only git proxy; the Gitea MCP server is not available.`,
  'Repos are created only for the token user or an organisation it may create repos in.',
];
export const GITEA_REGULAR_DEGRADED = regularDegraded('Gitea');

/** Token scopes per access level (Gitea ≥ 1.20 scope names). */
const TOKEN_SCOPES: Record<RepoAccess, string[]> = {
  read: ['read:repository', 'read:issue', 'read:user'],
  write: ['write:repository', 'write:issue', 'read:user'],
};

interface GiteaRepo {
  name: string;
  full_name: string;
  owner: { login: string };
  clone_url: string;
  ssh_url: string;
  html_url: string;
  default_branch: string;
  private: boolean;
  empty: boolean;
}

/** `GET /repos/{owner}/{repo}/contents/{path}` for a file (content base64, with line breaks). */
interface GiteaContent {
  type: string;
  sha: string;
  content?: string | null;
}

interface RequestOpts {
  body?: unknown;
  /** Basic auth instead of the admin token (Gitea requires it for token management). */
  basic?: { username: string; password: string };
  /** Statuses returned to the caller instead of thrown. */
  allow?: number[];
  /** Follow the redirect of a renamed repo within the API's origin. */
  follow?: boolean;
}

/** Gitea implementation of {@link GitProvider} over its REST API (`/api/v1`). */
export class GiteaProvider implements GitProvider {
  readonly name = 'gitea';
  /** `scopedTokens` follows the token's mode once it is known (admin: true, regular: false; task VM-64). */
  readonly capabilities = {
    repos: true,
    scopedTokens: true,
    pullRequests: true,
    branchProtection: true,
    merge: true,
  };
  /** The product in messages (VM-3178): this class also serves Forgejo. */
  private readonly label: string;
  private readonly base: string;
  private readonly fetchFn: FetchLike;
  private readonly timeoutMs: number;
  private ownerInfo: Promise<{ login: string; isOrg: boolean }> | undefined;
  private identity: Promise<{ login: string; isAdmin: boolean }> | undefined;

  constructor(private readonly opts: GiteaProviderOptions) {
    this.label = opts.label ?? 'Gitea';
    let parsed: URL;
    try {
      parsed = new URL(opts.url);
    } catch {
      throw new GitProviderError('invalid', `invalid ${this.label} URL "${maskUrlSecrets(opts.url)}"`);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new GitProviderError('invalid', `${this.label} URL must be http(s)`);
    }
    this.base = parsed.toString().replace(/\/+$/, '');
    this.fetchFn = opts.fetch ?? ((url, init) => fetch(url, init));
    this.timeoutMs = opts.timeoutMs ?? 15_000;
  }

  private toRemote(r: GiteaRepo): RemoteRepo {
    return toRemote(r, this.opts.cloneFromUrl?.() ? this.base : null);
  }

  async check(): Promise<GitProviderStatus> {
    const status: GitProviderStatus = { kind: 'gitea', ok: false, url: maskUrlSecrets(this.base) };
    // The token may have been rotated (another user, admin rights granted or taken): look again.
    this.identity = undefined;
    try {
      const v = await this.request<{ version: string }>('GET', '/version');
      status.version = v.body?.version;
      const me = await this.whoami();
      status.mode = me.isAdmin ? 'admin' : 'regular';
      status.degraded = me.isAdmin ? [] : regularDegraded(this.label);
      const owner = await this.owner();
      status.owner = owner.login;
      status.ok = true;
    } catch (err) {
      status.error = err instanceof Error ? err.message : String(err);
      this.ownerInfo = undefined;
    }
    return status;
  }

  /** The admin account and its token: what the master uses for git over http (task 335). */
  async gitCredential(): Promise<{ username: string; password: string } | null> {
    const token = this.opts.token();
    if (!token) return null;
    return { username: await this.tokenUser(), password: token };
  }

  async createRepo(input: CreateRepoInput): Promise<RemoteRepo> {
    const owner = await this.owner();
    const me = await this.tokenUser();
    if (!owner.isOrg && owner.login !== me) await this.requireAdmin(`creating repos for the user ${owner.login}`);
    const path = owner.isOrg
      ? `/orgs/${enc(owner.login)}/repos`
      : owner.login === me
        ? '/user/repos'
        : `/admin/users/${enc(owner.login)}/repos`;
    const res = await this.request<GiteaRepo>('POST', path, {
      body: {
        name: input.name,
        description: input.description ?? '',
        private: input.private ?? true,
        auto_init: input.autoInit ?? false,
        default_branch: input.defaultBranch ?? 'main',
      },
      allow: [409],
    });
    if (res.status === 409)
      throw new GitProviderError('exists', `repo ${owner.login}/${input.name} already exists`, 409);
    return this.toRemote(res.body as GiteaRepo);
  }

  async getRepo(name: string): Promise<RemoteRepo | null> {
    return this.readRepo(name);
  }

  async resolveRepo(name: string): Promise<RemoteRepo | null> {
    return this.readRepo(name, true);
  }

  private async readRepo(name: string, follow = false): Promise<RemoteRepo | null> {
    const owner = await this.owner();
    const path = `/repos/${enc(owner.login)}/${enc(name)}`;
    const res = await this.request<GiteaRepo>('GET', path, { allow: [404], follow });
    return res.status === 404 ? null : this.toRemote(res.body as GiteaRepo);
  }

  async repoSettings(name: string, only?: readonly RepoSettingKey[]): Promise<RepoSettingState[] | null> {
    return giteaSettings(await this.repoCall(name), this.label, only);
  }

  async changeRepoSettings(name: string, changes: RepoSettingChanges): Promise<RepoSettingFailure[]> {
    return changeGiteaSettings(changes, await this.repoCall(name), this.label);
  }

  private async repoCall(name: string): Promise<RepoCall> {
    const repo = await this.repoPath(name);
    return async <T>(method: string, path: string, body?: unknown) =>
      (await this.request<T>(method, `${repo}${path}`, body === undefined ? {} : { body })).body;
  }

  async deleteRepo(name: string): Promise<boolean> {
    const owner = await this.owner();
    const res = await this.request('DELETE', `/repos/${enc(owner.login)}/${enc(name)}`, { allow: [404] });
    return res.status !== 404;
  }

  async seedFiles(input: SeedInput): Promise<void> {
    const owner = await this.owner();
    const branch = input.branch ?? 'main';
    const repo = await this.getRepo(input.repo);
    if (!repo) throw new GitProviderError('not_found', `repo ${owner.login}/${input.repo} not found`, 404);
    const identity = input.author ?? { name: 'VibeMachine', email: 'vibemachine@vibemachine.invalid' };
    await this.request('POST', `/repos/${enc(owner.login)}/${enc(input.repo)}/contents`, {
      body: {
        message: input.message,
        // An empty repo has no branch yet: Gitea creates it from `branch`.
        branch: repo.empty ? undefined : branch,
        new_branch: repo.empty ? branch : undefined,
        author: identity,
        committer: identity,
        files: input.files.map((f) => ({
          operation: 'create',
          path: f.path,
          content: Buffer.from(f.content, 'utf8').toString('base64'),
        })),
      },
    });
  }

  async commitFiles(input: CommitFilesInput): Promise<CommitFilesResult> {
    const owner = await this.owner();
    const branch = input.branch ?? 'main';
    const repo = await this.getRepo(input.repo);
    if (!repo) throw new GitProviderError('not_found', `repo ${owner.login}/${input.repo} not found`, 404);
    const base = `/repos/${enc(owner.login)}/${enc(input.repo)}`;
    const ops: { operation: 'create' | 'update'; path: string; content: string; sha?: string }[] = [];
    for (const f of input.files) {
      const content = Buffer.from(f.content, 'utf8').toString('base64');
      let existing: GiteaContent | undefined;
      if (!repo.empty) {
        const res = await this.request<GiteaContent>(
          'GET',
          `${base}/contents/${f.path.split('/').map(enc).join('/')}?ref=${enc(branch)}`,
          { allow: [404] },
        );
        existing = res.status === 200 ? res.body : undefined;
      }
      if (existing?.type === 'file' && existing.content?.replace(/\s/g, '') === content) continue;
      ops.push(
        existing?.sha
          ? { operation: 'update', path: f.path, content, sha: existing.sha }
          : { operation: 'create', path: f.path, content },
      );
    }
    if (ops.length === 0) return { commit: null, changed: [] };
    const identity = input.author ?? { name: 'VibeMachine', email: 'vibemachine@vibemachine.invalid' };
    const res = await this.request<{ commit?: { sha?: string } }>('POST', `${base}/contents`, {
      body: {
        message: input.message,
        branch: repo.empty ? undefined : branch,
        new_branch: repo.empty ? branch : undefined,
        author: identity,
        committer: identity,
        files: ops,
      },
    });
    return { commit: res.body?.commit?.sha ?? null, changed: ops.map((o) => o.path) };
  }

  /** One file of a branch (contents API, task VM-24); null when the repo, branch or file is missing. */
  async readFile(input: ReadFileInput): Promise<RepoFile | null> {
    const owner = await this.owner();
    const branch = input.branch ?? 'main';
    const res = await this.request<GiteaContent>(
      'GET',
      `/repos/${enc(owner.login)}/${enc(input.repo)}/contents/${input.path.split('/').map(enc).join('/')}?ref=${enc(branch)}`,
      { allow: [404] },
    );
    if (res.status !== 200 || res.body?.type !== 'file') return null;
    return { content: Buffer.from(res.body.content ?? '', 'base64').toString('utf8'), sha: res.body.sha };
  }

  async issueScopedToken(input: ScopedTokenInput): Promise<ScopedToken> {
    await this.requireAdmin('per-run tokens (machine accounts)');
    const owner = await this.owner();
    const username = machineUsername(input.principal);
    // A fresh random password each time: it is used once to manage tokens (Gitea requires basic auth for that) and
    // never stored; the master can always reset it with the admin token.
    const password = `${randomBytes(24).toString('base64url')}aA1!`;
    await this.upsertMachineUser(username, password);

    const wanted = new Map(input.repos.map((r) => [r.name, r.access]));
    for (const [repo, access] of wanted) {
      await this.request('PUT', `/repos/${enc(owner.login)}/${enc(repo)}/collaborators/${enc(username)}`, {
        body: { permission: access },
      });
    }
    // Drop access to repos of the owner that are no longer listed.
    for (const r of await this.accessibleRepos({ username, password })) {
      if (r.owner.login === owner.login && !wanted.has(r.name)) {
        await this.request('DELETE', `/repos/${enc(owner.login)}/${enc(r.name)}/collaborators/${enc(username)}`, {
          allow: [404],
        });
      }
    }

    const basic = { username, password };
    const tokens = await this.request<{ id: number; name: string }[]>('GET', `/users/${enc(username)}/tokens`, {
      basic,
    });
    for (const t of tokens.body ?? []) {
      if (t.name === input.tokenName) {
        await this.request('DELETE', `/users/${enc(username)}/tokens/${t.id}`, { basic, allow: [404] });
      }
    }
    const access: RepoAccess = input.scope ?? ([...wanted.values()].includes('write') ? 'write' : 'read');
    const created = await this.request<{ sha1: string }>('POST', `/users/${enc(username)}/tokens`, {
      basic,
      body: { name: input.tokenName, scopes: TOKEN_SCOPES[access] },
    });
    const token = created.body?.sha1;
    if (!token) throw new GitProviderError('unavailable', `${this.label} did not return the token`);
    return { username, tokenName: input.tokenName, token };
  }

  /**
   * Branch protection rules (task 287): pushes only by the admin account the master acts as (the token's user), no
   * force pushes, no deletion. Run machine accounts are write collaborators (they push `vibem/run-<id>`), so a leaked
   * push token cannot touch these branches. Created or updated in place (idempotent).
   */
  async protectBranches(input: ProtectBranchesInput): Promise<void> {
    const owner = await this.owner();
    const admin = await this.tokenUser();
    const base = `/repos/${enc(owner.login)}/${enc(input.repo)}/branch_protections`;
    const existing = await this.request<{ rule_name?: string; branch_name?: string }[]>('GET', base);
    const names = new Set((existing.body ?? []).map((r) => r.rule_name ?? r.branch_name ?? ''));
    for (const branch of [...new Set(input.branches)]) {
      const rule = {
        enable_push: true,
        enable_push_whitelist: true,
        push_whitelist_usernames: [admin],
        push_whitelist_deploy_keys: false,
        enable_force_push: false,
        enable_merge_whitelist: true,
        merge_whitelist_usernames: [admin],
      };
      if (names.has(branch)) await this.request('PATCH', `${base}/${enc(branch)}`, { body: rule });
      else await this.request('POST', base, { body: { rule_name: branch, branch_name: branch, ...rule } });
    }
  }

  /**
   * Post-run merge (task 52) through a pull request the admin opens and merges at once: fast-forward first, else a
   * merge commit (`title`). Gitea checks mergeability in the background, so "try again later" answers are retried
   * for a few seconds. A conflict closes the pull request and lists the files `head` changes; `base` is untouched.
   */
  async mergeBranch(input: MergeBranchInput): Promise<MergeBranchResult> {
    const owner = await this.owner();
    const repo = `/repos/${enc(owner.login)}/${enc(input.repo)}`;
    const tips: (string | null)[] = [];
    for (const branch of [input.base, input.head]) {
      const r = await this.request<{ commit?: { id?: string } }>('GET', `${repo}/branches/${enc(branch)}`, {
        allow: [404],
      });
      tips.push(r.status === 404 ? null : (r.body?.commit?.id ?? ''));
    }
    if (tips[1] === null) return { status: 'missing', message: `branch ${input.head} not found in ${input.repo}` };
    if (tips[0] === null) {
      // The base branch does not exist yet (an empty repo, task VM-69): the merge creates it at the head.
      await this.request('POST', `${repo}/branches`, {
        body: { new_branch_name: input.base, old_branch_name: input.head },
      });
      return { status: 'fast_forward', sha: tips[1] || null, ...(await this.dropHead(repo, input)) };
    }
    if (tips[0] && tips[0] === tips[1]) return { status: 'up_to_date' };
    const created = await this.request<{ number?: number; message?: string }>('POST', `${repo}/pulls`, {
      body: { head: input.head, base: input.base, title: input.title },
      allow: [409, 422],
    });
    if (created.status === 422 || created.status === 409) {
      // No commits between the branches, or a pull request for them is already open.
      if (/no changes|up to date|already/i.test(giteaMessage(created.body))) {
        const open = await this.findOpenPull(repo, input.head, input.base);
        if (open !== undefined) return this.mergePull(repo, open, input, false);
        // Callers take "up to date" for merged: only when `base` has every commit of `head` (VM-2443).
        if (await this.contains(repo, input.base, input.head)) return { status: 'up_to_date' };
      }
      throw new GitProviderError('invalid', `${this.label} refused the pull request${giteaMessage(created.body)}`);
    }
    return this.mergePull(repo, created.body!.number!, input, true);
  }

  /** Opens a pull request (task VM-21), or updates the body of the open one for the same branches. */
  async openPullRequest(input: OpenPullRequestInput): Promise<PullRequestInfo> {
    const repo = await this.repoPath(input.repo);
    const created = await this.request<GiteaPull & { message?: string }>('POST', `${repo}/pulls`, {
      body: { head: input.head, base: input.base, title: input.title, body: input.body },
      allow: [409, 422],
    });
    if (created.status < 300) return toPull(created.body!);
    const open = await this.findOpenPull(repo, input.head, input.base);
    if (open === undefined) {
      throw new GitProviderError('invalid', `${this.label} refused the pull request${giteaMessage(created.body)}`);
    }
    const updated = await this.request<GiteaPull>('PATCH', `${repo}/pulls/${open}`, {
      body: { title: input.title, body: input.body },
    });
    return toPull(updated.body!);
  }

  async getPullRequest(name: string, number: number): Promise<PullRequestInfo | null> {
    const repo = await this.repoPath(name);
    const r = await this.request<GiteaPull>('GET', `${repo}/pulls/${number}`, { allow: [404] });
    return r.status === 404 || !r.body
      ? null
      : { ...toPull(r.body), body: r.body.body ?? '', ...(r.body.head?.sha ? { headSha: r.body.head.sha } : {}) };
  }

  /**
   * Conversation comments (`/issues/{n}/comments`) and, for pull requests, submitted reviews with a body and their
   * inline comments. Review comments share the comment id sequence; reviews have their own (`kind: review`).
   */
  async listComments(name: string, number: number, opts: { pullRequest?: boolean } = {}): Promise<ProviderComment[]> {
    const repo = await this.repoPath(name);
    const out: ProviderComment[] = [];
    const comments = await this.pages<GiteaComment>(`${repo}/issues/${number}/comments`);
    for (const c of comments) out.push(toComment(c, null));
    if (opts.pullRequest) {
      const reviews = await this.pages<GiteaReview>(`${repo}/pulls/${number}/reviews`);
      for (const r of reviews) {
        if (r.state === 'PENDING' || r.dismissed) continue;
        if (r.body?.trim()) {
          out.push({
            id: r.id,
            kind: 'review',
            author: r.user?.login ?? '',
            body: r.body,
            path: null,
            state: r.state ?? null,
            url: r.html_url ?? null,
            createdAt: r.submitted_at ?? '',
          });
        }
        if (!r.comments_count) continue;
        const inline = await this.request<GiteaComment[]>('GET', `${repo}/pulls/${number}/reviews/${r.id}/comments`, {
          allow: [404],
        });
        for (const c of inline.body ?? []) out.push(toComment(c, r.state ?? null));
      }
    }
    return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id - b.id);
  }

  /** One page of pull requests, newest first (Gitea's default order; `closed` includes merged ones). */
  async listPullRequests(name: string, opts: ListPullRequestsOptions = {}): Promise<PullRequestInfo[]> {
    const repo = await this.repoPath(name);
    const limit = pullListLimit(opts.limit);
    const page = Math.max(1, Math.floor(opts.page ?? 1));
    const r = await this.request<GiteaPull[]>(
      'GET',
      `${repo}/pulls?state=${opts.state ?? 'open'}&limit=${limit}&page=${page}`,
    );
    return (r.body ?? [])
      .map(toPull)
      .sort((a, b) => b.number - a.number)
      .slice(0, limit);
  }

  async listIssues(name: string, opts: ListIssuesOptions = {}): Promise<ProviderIssue[]> {
    const repo = await this.repoPath(name);
    const since = opts.since ? `&since=${enc(opts.since)}` : '';
    const issues = await this.pages<GiteaIssue>(
      `${repo}/issues?state=${opts.state ?? 'all'}&type=issues${since}`,
      (found) => !!opts.max && found.length >= opts.max,
    );
    return issues.filter((i) => !i.pull_request).map(toIssue);
  }

  async getIssue(name: string, number: number): Promise<ProviderIssue | null> {
    const repo = await this.repoPath(name);
    const r = await this.request<GiteaIssue>('GET', `${repo}/issues/${number}`, { allow: [404] });
    return r.status === 404 || !r.body || r.body.pull_request ? null : toIssue(r.body);
  }

  /**
   * An issue author's trust and merged pull requests (task VM-1226): the owner by name; a collaborator by
   * `GET /repos/{repo}/collaborators/{login}` (204/404), or a member of the owning organisation
   * (`GET /orgs/{org}/members/{login}`); merged pull requests counted from the author's closed pull requests (the
   * newest 50; Gitea marks each one merged or not). A 403 on a lookup counts as no.
   */
  async issueAuthor(name: string, login: string): Promise<IssueAuthorInfo> {
    const owner = await this.owner();
    const repo = await this.repoPath(name);
    const pulls = await this.request<{ pull_request?: { merged?: boolean } | null }[]>(
      'GET',
      `${repo}/issues?type=pulls&state=closed&created_by=${enc(login)}&limit=50&page=1`,
      { allow: [403, 404, 422] },
    );
    const merged = Array.isArray(pulls.body) ? pulls.body.filter((p) => p.pull_request?.merged === true).length : null;
    if (login.toLowerCase() === owner.login.toLowerCase()) return { trust: 'owner', merged_prs: merged };
    const collab = await this.request('GET', `${repo}/collaborators/${enc(login)}`, { allow: [403, 404] });
    if (collab.status === 204) return { trust: 'collaborator', merged_prs: merged };
    if (owner.isOrg) {
      // A token outside the org may be redirected to the public member list: that counts as no.
      const member = await this.request('GET', `/orgs/${enc(owner.login)}/members/${enc(login)}`, {
        allow: [403, 404],
      }).catch((err: unknown) => {
        // A server error says nothing about the login: asking again later answers.
        if (err instanceof GitProviderError && err.code === 'unavailable' && err.status) throw err;
        return null;
      });
      if (member?.status === 204) return { trust: 'collaborator', merged_prs: merged };
    }
    return { trust: merged ? 'contributor' : null, merged_prs: merged };
  }

  async commentIssue(name: string, number: number, body: string, opts: { close?: boolean } = {}): Promise<void> {
    const repo = await this.repoPath(name);
    if (body) await this.request('POST', `${repo}/issues/${number}/comments`, { body: { body } });
    if (opts.close) await this.request('PATCH', `${repo}/issues/${number}`, { body: { state: 'closed' } });
  }

  /** Pull requests are issues here: one number sequence, one comment endpoint. */
  async commentPullRequest(name: string, number: number, body: string): Promise<void> {
    await this.commentIssue(name, number, body);
  }

  /**
   * The repo's webhook to the master (task VM-14): one hook per URL, JSON, signed with the secret. Gitea refuses event
   * names it does not know (`workflow_job` before 1.23, `status` before 1.22): those are dropped and it is retried.
   */
  async ensureWebhook(input: EnsureWebhookInput): Promise<{ status: 'created' | 'updated'; events: string[] }> {
    const repo = await this.repoPath(input.repo);
    const hooks = await this.pages<{ id: number; config?: { url?: string } }>(`${repo}/hooks`);
    const existing = hooks.find((h) => h.config?.url === input.url);
    let events = [...input.events];
    for (;;) {
      const body = {
        type: 'gitea',
        active: true,
        branch_filter: '*',
        events,
        config: { url: input.url, content_type: 'json', secret: input.secret },
      };
      const r = existing
        ? await this.request('PATCH', `${repo}/hooks/${existing.id}`, { body, allow: [422] })
        : await this.request('POST', `${repo}/hooks`, { body, allow: [422] });
      if (r.status < 300) return { status: existing ? 'updated' : 'created', events };
      const message = giteaMessage(r.body);
      const unknown = events.find((e) => message.includes(e));
      if (!unknown || events.length <= 1) {
        throw new GitProviderError('invalid', `${this.label} refused the webhook${message}`, 422);
      }
      events = events.filter((e) => e !== unknown);
    }
  }

  /** Gitea's test delivery to the hook with this URL (VM-2195): a push of the head with before = after. */
  async pingWebhook(input: { repo: string; url: string }): Promise<boolean> {
    const repo = await this.repoPath(input.repo);
    const hooks = await this.pages<{ id: number; config?: { url?: string } }>(`${repo}/hooks`);
    const hook = hooks.find((h) => h.config?.url === input.url);
    if (!hook) return false;
    await this.request('POST', `${repo}/hooks/${hook.id}/tests`);
    return true;
  }

  /** The commit a branch, tag or sha names (task VM-1359); null when none does. */
  private async commitSha(name: string, ref: string): Promise<string | null> {
    const repo = await this.repoPath(name);
    const r = await this.request<{ sha?: string }[]>(
      'GET',
      `${repo}/commits?sha=${encodeURIComponent(ref)}&limit=1&stat=false&verification=false&files=false`,
      // Gitea 1.22 answers an unknown ref with 500 "object does not exist".
      { allow: [404, 409, 422, 500] },
    );
    if (r.status === 500 && !/does not exist|not found/i.test(giteaMessage(r.body))) {
      throw new GitProviderError('unavailable', `${this.label} could not resolve ${ref}${giteaMessage(r.body)}`, 500);
    }
    return r.status === 200 ? (r.body?.[0]?.sha ?? null) : null;
  }

  /**
   * The commit statuses of the commit a ref names (task VM-1359; Gitea Actions and external CI report statuses), the
   * newest per context; all of them or an error (VM-2892). `warning` counts as a failure: nothing passes on a warning.
   */
  async commitChecks(name: string, ref: string, opts: { partial?: boolean } = {}): Promise<BranchChecks | null> {
    const sha = await this.commitSha(name, ref);
    if (!sha) return null;
    const statuses = await this.statusesOf(`${await this.repoPath(name)}/commits/${sha}/status`, ref, opts.partial);
    const checks: ProviderCheck[] = statuses.map((st) => ({
      name: st.context || 'status',
      state: st.status === 'success' ? 'success' : st.status === 'pending' ? 'pending' : 'failure',
      url: st.target_url || null,
      description: st.description ?? '',
    }));
    return { sha, checks };
  }

  /**
   * Every page of a commit's combined status, newest first. The body's `total_count` is only the length of the page
   * and the server may cap pages below `limit` (MAX_RESPONSE_ITEMS), so the `x-total-count` header or an empty page
   * ends the list. A status reported while the pages are read moves to the front and can be missed: the count shows
   * it, and the list is read again. `partial` takes what can be read.
   */
  private async statusesOf(path: string, ref: string, partial = false): Promise<GiteaStatus[]> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const byContext = new Map<string, GiteaStatus>();
      let total: number | undefined;
      let ended = false;
      for (let page = 1; page <= STATUS_PAGES && !ended; page++) {
        const r = await this.request<{ statuses?: GiteaStatus[] | null }>('GET', `${path}?limit=50&page=${page}`, {
          allow: partial ? [403, 404] : [],
        });
        if (r.status !== 200) return [...byContext.values()];
        if (!r.body)
          throw new GitProviderError('unavailable', `${this.label} sent unreadable commit statuses of ${ref}`);
        const items = r.body.statuses ?? [];
        for (const st of items) {
          const context = st.context ?? '';
          if (!byContext.has(context)) byContext.set(context, st);
        }
        // Gitea before 1.25 and Forgejo send no count with an empty page: the last one seen stays.
        const count = r.headers.get('x-total-count');
        if (count && /^\d+$/.test(count)) total = Number(count);
        ended = items.length === 0 || (total !== undefined && byContext.size >= total);
      }
      if (partial || (ended && byContext.size >= (total ?? 0))) return [...byContext.values()];
      if (!ended) break;
    }
    throw new GitProviderError(
      'unavailable',
      `${this.label} did not show every commit status of ${ref}: not all were read`,
    );
  }

  async tagSha(name: string, tag: string): Promise<string | null> {
    const repo = await this.repoPath(name);
    const r = await this.request<{ commit?: { sha?: string } }>('GET', `${repo}/tags/${enc(tag)}`, {
      allow: [404],
    });
    return r.status === 200 ? (r.body?.commit?.sha ?? null) : null;
  }

  /**
   * A tag through Gitea's tags API (task VM-1359): annotated when `message` is set (tagger = the token's account). An
   * existing tag is never moved; a protected tag pattern the account may not create is an error with Gitea's message.
   */
  async createTag(input: CreateTagInput): Promise<CreateTagResult> {
    const existing = await this.tagSha(input.repo, input.name);
    if (existing) return { status: 'exists', sha: existing };
    const sha = await this.commitSha(input.repo, input.ref);
    if (!sha) return { status: 'missing', message: `ref ${input.ref} not found in ${input.repo}` };
    const repo = await this.repoPath(input.repo);
    const r = await this.request<{ commit?: { sha?: string }; message?: string }>('POST', `${repo}/tags`, {
      body: { tag_name: input.name, target: sha, ...(input.message ? { message: input.message } : {}) },
      allow: [404, 405, 409, 422],
    });
    if (r.status >= 300) {
      const now = await this.tagSha(input.repo, input.name);
      if (now) return { status: 'exists', sha: now };
      throw new GitProviderError(
        'invalid',
        `${this.label} refused the tag ${input.name}${giteaMessage(r.body)}`,
        r.status,
      );
    }
    return { status: 'created', sha: r.body?.commit?.sha ?? sha };
  }

  async branchHead(name: string, branch: string): Promise<string | null> {
    const repo = await this.repoPath(name);
    const r = await this.request<{ commit?: { id?: string } }>('GET', `${repo}/branches/${enc(branch)}`, {
      allow: [404],
    });
    return r.status === 404 ? null : (r.body?.commit?.id ?? null);
  }

  /**
   * Branch protection of a branch for the token's user (VM-2184): Gitea computes `user_can_push` against the branch's
   * protection (push whitelist, `enable_push`); null when the branch does not exist.
   */
  async branchPushAccess(name: string, branch: string): Promise<BranchPushAccess | null> {
    const repo = await this.repoPath(name);
    const r = await this.request<{
      protected?: boolean;
      user_can_push?: boolean;
      effective_branch_protection_name?: string;
    }>('GET', `${repo}/branches/${enc(branch)}`, { allow: [404] });
    if (r.status === 404 || !r.body) return null;
    const rule = r.body.effective_branch_protection_name;
    return {
      protected: r.body.protected === true,
      canPush: typeof r.body.user_can_push === 'boolean' ? r.body.user_can_push : null,
      ...(rule ? { rule } : {}),
    };
  }

  /** The newest commits of a branch, newest first (VM-1405: where `check_ci` searches for a green gate). */
  async recentCommits(name: string, branch: string, limit: number): Promise<string[] | null> {
    if ((await this.branchHead(name, branch)) === null) return null;
    const repo = await this.repoPath(name);
    const n = Math.max(1, Math.min(100, limit));
    const r = await this.request<{ sha?: string }[]>(
      'GET',
      `${repo}/commits?sha=${encodeURIComponent(branch)}&limit=${n}&stat=false&verification=false&files=false`,
      { allow: [404, 409] },
    );
    if (r.status !== 200 || !Array.isArray(r.body)) return null;
    return r.body.map((c) => c.sha ?? '').filter(Boolean);
  }

  private async repoPath(name: string): Promise<string> {
    const owner = await this.owner();
    return `/repos/${enc(owner.login)}/${enc(name)}`;
  }

  /** A list endpoint read page by page (50 per page, at most 10 pages), until `enough` says so. */
  private async pages<T>(path: string, enough?: (items: T[]) => boolean): Promise<T[]> {
    const out: T[] = [];
    const sep = path.includes('?') ? '&' : '?';
    for (let page = 1; page <= 10; page++) {
      const r = await this.request<T[]>('GET', `${path}${sep}limit=50&page=${page}`);
      const items = r.body ?? [];
      out.push(...items);
      if (items.length < 50 || enough?.(out)) break;
    }
    return out;
  }

  /** Deletes `branch` when `base` contains its head (compare `base...branch` lists no commits); task 300. */
  async deleteMergedBranch(input: DeleteMergedBranchInput): Promise<DeleteMergedBranchResult> {
    const owner = await this.owner();
    const repo = `/repos/${enc(owner.login)}/${enc(input.repo)}`;
    for (const branch of [input.base, input.branch]) {
      const r = await this.request('GET', `${repo}/branches/${enc(branch)}`, { allow: [404] });
      if (r.status === 404) return 'missing';
    }
    const cmp = await this.request<{ total_commits?: number; commits?: unknown[] }>(
      'GET',
      `${repo}/compare/${enc(input.base)}...${enc(input.branch)}`,
      { allow: [404] },
    );
    if (cmp.status === 404) return 'missing';
    const ahead = cmp.body?.total_commits ?? cmp.body?.commits?.length ?? 1;
    if (ahead > 0) return 'not_merged';
    return (await this.deleteMerged(repo, input.branch, input.base)) ? 'deleted' : 'missing';
  }

  private deleteMerged(repo: string, head: string, base: string): Promise<boolean> {
    return deleteMergedHead(head, base, {
      defaultBranch: async () => (await this.request<GiteaRepo>('GET', repo)).body?.default_branch,
      setDefaultBranch: (branch) => this.request('PATCH', repo, { body: { default_branch: branch } }),
      remove: async () =>
        (await this.request('DELETE', `${repo}/branches/${enc(head)}`, { allow: [404] })).status !== 404,
    });
  }

  private dropHead(repo: string, input: MergeBranchInput): Promise<{ cleanup?: string }> {
    return mergeCleanup(input.deleteHead === true && (() => this.deleteMerged(repo, input.head, input.base)));
  }

  /**
   * Whether `branch` has every commit of `other`, i.e. the compare `branch...other` lists none: `head` fast-forwards a
   * `base` it contains (VM-137), and a `base` that contains `head` has nothing to merge (VM-2443). `undefined` when
   * Gitea cannot tell.
   */
  private async contains(repo: string, branch: string, other: string): Promise<boolean | undefined> {
    const cmp = await this.request<{ total_commits?: number; commits?: unknown[] }>(
      'GET',
      `${repo}/compare/${enc(branch)}...${enc(other)}`,
      { allow: [404] },
    ).catch(() => undefined);
    if (!cmp || cmp.status !== 200) return undefined;
    const missing = cmp.body?.total_commits ?? cmp.body?.commits?.length;
    return missing === undefined ? undefined : missing === 0;
  }

  /** The open pull request of the repo's own `head` into `base`; the list holds other repos' requests too (VM-2413). */
  private async findOpenPull(repo: string, head: string, base: string): Promise<number | undefined> {
    const own = (p: GiteaPull) =>
      p.head?.ref === head &&
      p.base?.ref === base &&
      !!p.head.repo?.full_name &&
      p.head.repo.full_name === p.base.repo?.full_name;
    return (await this.pages<GiteaPull>(`${repo}/pulls?state=open`, (l) => l.some(own))).find(own)?.number;
  }

  /**
   * Merges the pull request. `opened`: this merge opened it, so it closes it when there is nothing to merge or it
   * conflicts; one that was open before is somebody's own and stays open (VM-2455).
   */
  private async mergePull(
    repo: string,
    index: number,
    input: MergeBranchInput,
    opened: boolean,
  ): Promise<MergeBranchResult> {
    const close = async () => {
      if (opened) await this.request('PATCH', `${repo}/pulls/${index}`, { body: { state: 'closed' } });
    };
    // `head` already contained in `base`: Gitea 1.22 opens an empty pull request that never becomes mergeable.
    const commits = await this.request<unknown[]>('GET', `${repo}/pulls/${index}/commits?limit=1`);
    if ((commits.body ?? []).length === 0) {
      await close();
      return { status: 'up_to_date' };
    }
    // The server's rules forbid the merge (VM-2250): final, the pull request stays open and `base` unchanged.
    const refused = (status: number): MergeBranchResult => ({
      status: 'refused',
      message: `${this.label} refused to merge ${input.head} into ${input.base} (${status})${said}`,
    });
    const attempt = (Do: 'fast-forward-only' | 'merge') =>
      this.request('POST', `${repo}/pulls/${index}/merge`, {
        body: {
          Do,
          ...(Do === 'merge' ? { MergeTitleField: input.title } : {}),
          // Deleted apart, after the merge: Gitea answers the whole merge with an error when only the deletion fails.
          delete_branch_after_merge: false,
        },
        // Gitea 1.22 answers a diverged fast-forward-only merge with 500 "DivergingFastForwardOnly".
        allow: Do === 'fast-forward-only' ? [405, 409, 500] : [405, 409],
      });
    let merged: 'fast_forward' | 'merged' | undefined;
    let said = '';
    // Fast-forward when `base` is an ancestor of `head`, decided from the branches, not from Gitea's merge answers:
    // while Gitea still checks the pull request it refuses both styles with "try again later", and falling back to a
    // merge commit as soon as fast-forward was refused turned fast-forwardable branches into merge commits whenever
    // the check finished between the two requests (VM-137). Unknown (compare failed) → fast-forward first, as before.
    // `noFastForward` (VM-1359): a merge commit even where fast-forward would do.
    let ffable = input.noFastForward ? false : await this.contains(repo, input.head, input.base);
    // Gitea 1.22 answers "Please try again later" with `mergeable: false` both while it checks the pull request and
    // once it found a conflict; clean ones become mergeable within a second or two. Still not mergeable after
    // `mergeCheckMs` → a conflict (a slow Gitea at worst yields a merge task with nothing to resolve).
    const deadline = Date.now() + (this.opts.mergeCheckMs ?? 10_000);
    for (let tries = 0; !merged; tries++) {
      if (tries > 0) await new Promise((r) => setTimeout(r, 500));
      if (ffable !== false) {
        const ff = await attempt('fast-forward-only');
        if (ff.status < 300) {
          merged = 'fast_forward';
          break;
        }
        if (ff.status === 500) {
          if (!/diverging|fast.?forward/i.test(giteaMessage(ff.body))) {
            throw new GitProviderError('unavailable', `${this.label} could not merge${giteaMessage(ff.body)}`, 500);
          }
          ffable = false; // diverged (base moved since the check): a merge commit from now on
        } else {
          said = giteaMessage(ff.body);
          if (GITEA_REFUSED.test(said)) return refused(ff.status);
        }
      }
      if (ffable !== true) {
        const full = await attempt('merge');
        if (full.status < 300) {
          merged = 'merged';
          break;
        }
        said = giteaMessage(full.body);
        if (GITEA_REFUSED.test(said)) return refused(full.status);
      }
      const pr = await this.request<{ mergeable?: boolean; merged?: boolean }>('GET', `${repo}/pulls/${index}`);
      if (pr.body?.merged) {
        merged = ffable === true ? 'fast_forward' : 'merged';
        break;
      }
      // Checked and mergeable, yet fast-forward was refused: `base` may have moved since — look again.
      if (ffable === true && pr.body?.mergeable === true) {
        ffable = await this.contains(repo, input.head, input.base);
      }
      if (pr.body?.mergeable === false && Date.now() >= deadline) {
        const files = await this.request<{ filename: string }[]>('GET', `${repo}/pulls/${index}/files?limit=100`);
        await close();
        return { status: 'conflict', files: (files.body ?? []).map((f) => f.filename) };
      }
      if (Date.now() >= deadline + 20_000) {
        throw new GitProviderError(
          'unavailable',
          `${this.label} did not merge ${input.head} into ${input.base}${said}`,
        );
      }
    }
    const head = await this.request<{ commit?: { id?: string } }>('GET', `${repo}/branches/${enc(input.base)}`);
    return { status: merged, sha: head.body?.commit?.id ?? null, ...(await this.dropHead(repo, input)) };
  }

  async revokeScopedTokens(principal: string, tokenNames: readonly string[]): Promise<void> {
    if (tokenNames.length === 0) return;
    // Regular mode never creates machine accounts, so there is nothing to revoke (and no admin API to do it).
    if (!(await this.whoami()).isAdmin) return;
    const username = machineUsername(principal);
    // Token management needs basic auth of the account: reset its password to a fresh random one (never stored).
    const password = `${randomBytes(24).toString('base64url')}aA1!`;
    const reset = await this.request('PATCH', `/admin/users/${enc(username)}`, {
      body: { login_name: username, source_id: 0, password, must_change_password: false },
      allow: [404],
    });
    if (reset.status === 404) return;
    const basic = { username, password };
    const tokens = await this.request<{ id: number; name: string }[]>('GET', `/users/${enc(username)}/tokens`, {
      basic,
    });
    const names = new Set(tokenNames);
    for (const t of tokens.body ?? []) {
      if (names.has(t.name)) {
        await this.request('DELETE', `/users/${enc(username)}/tokens/${t.id}`, { basic, allow: [404] });
      }
    }
  }

  async revokePrincipal(principal: string): Promise<boolean> {
    if (!(await this.whoami()).isAdmin) return false;
    const username = machineUsername(principal);
    const res = await this.request('DELETE', `/admin/users/${enc(username)}?purge=true`, { allow: [404] });
    return res.status !== 404;
  }

  /**
   * The principal's machine account (task VM-795): looked up with the admin token only. Listing its tokens would need
   * the account's password, which is reset for each token call, so `tokens` stays unknown here.
   */
  async machineAccount(principal: string): Promise<MachineAccount | null> {
    if (!(await this.whoami()).isAdmin) return null;
    const username = machineUsername(principal);
    const res = await this.request<{ created?: string }>('GET', `/users/${enc(username)}`, { allow: [404] });
    if (res.status === 404) return { username, exists: false, createdAt: null, tokens: null };
    return { username, exists: true, createdAt: res.body?.created ?? null, tokens: null };
  }

  /** Every repo the machine account can reach (`GET /user/repos` as that account, paginated). */
  private async accessibleRepos(basic: { username: string; password: string }) {
    const all: { name: string; owner: { login: string } }[] = [];
    for (let page = 1; page <= 100; page++) {
      const res = await this.request<{ name: string; owner: { login: string } }[]>(
        'GET',
        `/user/repos?limit=50&page=${page}`,
        { basic },
      );
      const items = res.body ?? [];
      all.push(...items);
      if (items.length < 50) break;
    }
    return all;
  }

  private async upsertMachineUser(username: string, password: string): Promise<void> {
    const res = await this.request('POST', '/admin/users', {
      body: {
        username,
        email: `${username}@vibemachine.invalid`,
        password,
        must_change_password: false,
        send_notify: false,
        visibility: 'private',
        full_name: 'VibeMachine machine account',
      },
      allow: [422],
    });
    if (res.status === 422) {
      // Exists already: reset the password so this call can manage its tokens.
      await this.request('PATCH', `/admin/users/${enc(username)}`, {
        body: { login_name: username, source_id: 0, password, must_change_password: false },
      });
    }
  }

  /** The token's user (any role): repo owner by default, push/merge whitelist of protected branches. */
  private async tokenUser(): Promise<string> {
    return (await this.whoami()).login;
  }

  /**
   * The token's user and whether it is a site admin (cached until the next `check()`; task VM-64). Also keeps
   * `capabilities.scopedTokens` in line with the mode, so callers stop asking a regular token for per-run tokens.
   */
  private whoami(): Promise<{ login: string; isAdmin: boolean }> {
    this.identity ??= (async () => {
      const me = await this.request<{ login?: string; is_admin?: boolean }>('GET', '/user');
      if (!me.body?.login) throw new GitProviderError('unavailable', `${this.label} did not name the token user`);
      const isAdmin = me.body.is_admin === true;
      this.capabilities.scopedTokens = isAdmin;
      return { login: me.body.login, isAdmin };
    })();
    this.identity.catch(() => (this.identity = undefined));
    return this.identity;
  }

  /** Throws a clear `unauthorized` error in regular mode for operations that need a site admin. */
  private async requireAdmin(what: string): Promise<void> {
    if ((await this.whoami()).isAdmin) return;
    throw new GitProviderError(
      'unauthorized',
      `${what} needs a ${this.label} site-admin token; this token's user is a regular user (regular mode, see Settings › Git)`,
      403,
    );
  }

  /** Resolves (and caches) the repo owner: configured org/user or the token's own user. */
  private owner(): Promise<{ login: string; isOrg: boolean }> {
    this.ownerInfo ??= (async () => {
      // No owner configured: the token's own user (no org lookup, which needs `read:organization`; task VM-178).
      if (!this.opts.owner) return { login: await this.tokenUser(), isOrg: false };
      const login = this.opts.owner;
      const org = await this.request('GET', `/orgs/${enc(login)}`, { allow: [404] });
      if (org.status !== 404) return { login, isOrg: true };
      const user = await this.request('GET', `/users/${enc(login)}`, { allow: [404] });
      if (user.status === 404)
        throw new GitProviderError('not_found', `${this.label} owner "${login}" does not exist`, 404);
      return { login, isOrg: false };
    })();
    this.ownerInfo.catch(() => (this.ownerInfo = undefined));
    return this.ownerInfo;
  }

  private async request<T = unknown>(
    method: string,
    path: string,
    opts: RequestOpts = {},
  ): Promise<{ status: number; body: T | undefined; headers: Headers }> {
    const headers: Record<string, string> = { accept: 'application/json' };
    if (opts.basic) {
      headers.authorization = `Basic ${Buffer.from(`${opts.basic.username}:${opts.basic.password}`).toString('base64')}`;
    } else {
      const token = this.opts.token();
      if (!token) throw new GitProviderError('not_configured', `${this.label} admin token is not set in the vault`);
      headers.authorization = `token ${token}`;
    }
    if (opts.body !== undefined) headers['content-type'] = 'application/json';
    let res: Response;
    try {
      res = await (opts.follow ? followSameOrigin(this.fetchFn) : this.fetchFn)(`${this.base}/api/v1${path}`, {
        method,
        headers,
        body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
        signal: AbortSignal.timeout(this.timeoutMs),
        redirect: 'error',
      });
    } catch (err) {
      throw new GitProviderError(
        'unavailable',
        `${this.label} unreachable (${method} ${stripQuery(path)}: ${fetchFailure(err, this.timeoutMs)})`,
      );
    }
    const text = await res.text();
    let body: T | undefined;
    if (text) {
      try {
        body = JSON.parse(text) as T;
      } catch {
        body = undefined;
      }
    }
    if (res.ok || opts.allow?.includes(res.status)) return { status: res.status, body, headers: res.headers };
    const where = `${method} ${stripQuery(path)}`;
    const detail = giteaMessage(body);
    if (res.status === 401 || res.status === 403) {
      throw new GitProviderError('unauthorized', `${this.label} refused ${where} (${res.status})${detail}`, res.status);
    }
    if (res.status === 404) throw new GitProviderError('not_found', `${this.label}: ${where} not found${detail}`, 404);
    if (res.status === 409) throw new GitProviderError('exists', `${this.label}: ${where} conflict${detail}`, 409);
    if (res.status === 400 || res.status === 422) {
      throw new GitProviderError('invalid', `${this.label} rejected ${where} (${res.status})${detail}`, res.status);
    }
    throw new GitProviderError('unavailable', `${this.label} error on ${where} (${res.status})${detail}`, res.status);
  }
}

/** Pages of commit statuses of one commit read at most (VM-2892). */
const STATUS_PAGES = 40;

interface GiteaStatus {
  context?: string;
  status?: string;
  target_url?: string;
  description?: string;
}

interface GiteaPull {
  number: number;
  html_url: string;
  title: string;
  state: string;
  merged?: boolean;
  merge_commit_sha?: string | null;
  body?: string | null;
  user?: { login?: string } | null;
  /** `repo` is null once the source repo is gone. */
  head?: { ref?: string; sha?: string; repo?: { full_name?: string } | null };
  base?: { ref?: string; repo?: { full_name?: string } | null };
}

interface GiteaComment {
  id: number;
  user?: { login?: string };
  body?: string;
  path?: string;
  html_url?: string;
  created_at?: string;
}

interface GiteaReview {
  id: number;
  user?: { login?: string };
  body?: string;
  state?: string;
  dismissed?: boolean;
  comments_count?: number;
  html_url?: string;
  submitted_at?: string;
}

interface GiteaIssue {
  number: number;
  title: string;
  body?: string;
  state: string;
  labels?: { name: string }[];
  html_url: string;
  user?: { login?: string };
  updated_at: string;
  pull_request?: unknown;
}

function toIssue(i: GiteaIssue): ProviderIssue {
  return {
    number: i.number,
    title: i.title,
    body: i.body ?? '',
    state: i.state === 'closed' ? 'closed' : 'open',
    labels: (i.labels ?? []).map((l) => l.name),
    url: i.html_url,
    author: i.user?.login ?? '',
    updatedAt: i.updated_at,
  };
}

function toPull(p: GiteaPull): PullRequestInfo {
  return {
    number: p.number,
    url: p.html_url,
    title: p.title,
    state: p.merged ? 'merged' : p.state === 'closed' ? 'closed' : 'open',
    head: p.head?.ref ?? '',
    base: p.base?.ref ?? '',
    mergeSha: p.merged ? (p.merge_commit_sha ?? null) : null,
    ...(p.user?.login ? { author: p.user.login } : {}),
  };
}

function toComment(c: GiteaComment, reviewState: string | null): ProviderComment {
  return {
    id: c.id,
    kind: 'comment',
    author: c.user?.login ?? '',
    body: c.body ?? '',
    path: c.path || null,
    state: reviewState,
    url: c.html_url ?? null,
    createdAt: c.created_at ?? '',
  };
}

function toRemote(r: GiteaRepo, own: string | null): RemoteRepo {
  return {
    owner: r.owner.login,
    name: r.name,
    fullName: r.full_name,
    ...cloneUrls(r.clone_url, r.full_name, own),
    sshUrl: r.ssh_url ?? '',
    htmlUrl: r.html_url,
    defaultBranch: r.default_branch,
    private: r.private,
    empty: r.empty,
  };
}

function enc(s: string): string {
  return encodeURIComponent(s);
}

function stripQuery(path: string): string {
  return path.split('?')[0] ?? path;
}

/** Short server message for errors (Gitea answers `{message}`); capped, never echoes request bodies. */
/** What Gitea says when a branch's protection forbids a merge, unlike "Please try again later" (VM-2250). */
const GITEA_REFUSED =
  /not allowed to merge|not ready to be merged|enough approvals|required status checks|requested changes|review requests|behind the base branch|protected files|push ?rejected|pre-receive hook/i;

function giteaMessage(body: unknown): string {
  if (body && typeof body === 'object' && 'message' in body && typeof body.message === 'string') {
    return `: ${body.message.slice(0, 200)}`;
  }
  return '';
}
