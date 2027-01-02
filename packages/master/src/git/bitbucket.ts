/**
 * Bitbucket Cloud implementation of {@link GitProvider} over the REST API 2.0 (task VM-1160, part of VM-832). Project
 * repos live in a **workspace** (the provider owner, required) and are addressed as `<workspace>/<slug>`.
 *
 * Credentials: an Atlassian API token or a (legacy) app password with the account's user name (HTTP Basic), or a
 * workspace/project/repository access token (Bearer). Over git the master and nodes use the same credential: user
 * name `x-token-auth` for an access token, `x-bitbucket-api-token-auth` for an API token (a Basic user that is an
 * e-mail address), else the account's user name (app passwords).
 *
 * Files are committed through `POST /src` (one commit, also into an empty repo). Like GitHub, no per-run tokens are
 * minted (`scopedTokens` false). Branch restrictions (no force push, no deletion, pushes only by the credential's
 * account) and server-side merges through a pull request (VM-1161). Repo webhooks to the master signed with the
 * project's secret (`X-Hub-Signature`, VM-1162).
 */
import type { RepoSettingChanges, RepoSettingFailure, RepoSettingKey, RepoSettingState } from '@vibem/shared';
import { changeBitbucketSettings, bitbucketSettings } from './bitbucket-settings.js';
import type { RepoCall } from './host-settings.js';
import type { FetchLike } from './fetch.js';
import { fetchFailure, followSameOrigin } from './fetch.js';
import {
  blobSha,
  DEFAULT_AUTHOR,
  enc,
  encPath,
  jsonRequest,
  mergeBranchAt,
  providerBaseUrl,
  serverMessage,
  sleep,
  stripQuery,
  type JsonResponse,
  deleteMergedHead,
  mergeCleanup,
  notOnHead,
} from './provider-http.js';
import {
  GitProviderError,
  pullListLimit,
  type BranchChecks,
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
  type ListPullRequestsOptions,
  type MergeBranchInput,
  type MergeBranchResult,
  type OpenPullRequestInput,
  type ProtectBranchesInput,
  type ProviderCheck,
  type ProviderComment,
  type PullRequestInfo,
  type ReadFileInput,
  type RemoteRepo,
  type RepoFile,
  type ScopedToken,
  type SeedFile,
  type SeedInput,
} from './provider.js';

export const BITBUCKET_API = 'https://api.bitbucket.org/2.0';

export interface BitbucketProviderOptions {
  /** Web URL; only Bitbucket Cloud (`https://bitbucket.org`, the default) is supported. */
  url?: string;
  /** The workspace that owns project repos (its slug). */
  workspace: string;
  /** Basic auth user (account user name or e-mail with an API token); absent = the token is a Bearer access token. */
  username?: string;
  /** The token or app password, read on every call (it lives in the vault and may be rotated). */
  token: () => string | undefined;
  /** User name for git over https instead of the derived one. */
  gitUsername?: string;
  fetch?: FetchLike;
  /** Per-request timeout (default 15 s). */
  timeoutMs?: number;
  /** How long `mergeBranch` waits for a merge Bitbucket finishes in the background (default 20 s). */
  mergeWaitMs?: number;
}

/** What Bitbucket Cloud cannot do (yet) here, shown by `check()`. */
export const BITBUCKET_DEGRADED = [
  "No per-run tokens: nodes clone and push with this credential; runs fetch through the master's read-only git proxy.",
];

/** Added for an access token: it has no account to restrict pushes to. */
export const BITBUCKET_ACCESS_TOKEN_DEGRADED =
  'An access token has no account: branch restrictions forbid force pushes and deletion but cannot limit pushes to it.';

interface BbRepo {
  slug: string;
  name?: string;
  full_name: string;
  is_private?: boolean;
  mainbranch?: { name?: string } | null;
  size?: number;
  links?: { html?: { href?: string }; clone?: { name?: string; href?: string }[] };
  workspace?: { slug?: string };
}

interface BbPull {
  id: number;
  title: string;
  state: string;
  links?: { html?: { href?: string } };
  /** `repository` is null once the source repo is gone. */
  source?: {
    branch?: { name?: string };
    commit?: { hash?: string } | null;
    repository?: { full_name?: string } | null;
  };
  destination?: { branch?: { name?: string }; repository?: { full_name?: string } | null };
  merge_commit?: { hash?: string } | null;
  summary?: { raw?: string } | null;
  author?: { nickname?: string; display_name?: string } | null;
  participants?: {
    user?: { uuid?: string; nickname?: string; display_name?: string };
    state?: string | null;
    approved?: boolean;
    participated_on?: string | null;
  }[];
}

interface BbComment {
  id: number;
  content?: { raw?: string };
  user?: { nickname?: string; display_name?: string };
  inline?: { path?: string } | null;
  links?: { html?: { href?: string } };
  created_on?: string;
  deleted?: boolean;
}

interface BbRestriction {
  id: number;
  kind: string;
  branch_match_kind?: string;
  pattern?: string;
  users?: { uuid?: string }[];
  groups?: unknown[];
}

interface BbDiffstat {
  old?: { path?: string } | null;
  new?: { path?: string } | null;
}

interface BbStatus {
  key?: string;
  name?: string | null;
  state?: string;
  url?: string | null;
  description?: string | null;
}

/** Bitbucket build states in {@link ProviderCheck} terms (STOPPED counts as pending, like a cancelled GitHub run). */
function bbCheck(st: BbStatus): ProviderCheck {
  const state: ProviderCheck['state'] =
    st.state === 'SUCCESSFUL' ? 'success' : st.state === 'FAILED' ? 'failure' : 'pending';
  return { name: st.name || st.key || 'status', state, url: st.url ?? null, description: st.description ?? '' };
}

interface Page<T> {
  values?: T[];
  next?: string;
}

interface Opts {
  body?: unknown;
  allow?: number[];
  /** Follow the redirect of a renamed repo within the API's origin. */
  follow?: boolean;
}

export class BitbucketProvider implements GitProvider {
  readonly name = 'bitbucket';
  readonly capabilities = {
    repos: true,
    scopedTokens: false,
    pullRequests: true,
    branchProtection: true,
    merge: true,
    mergeCommit: true,
  };
  readonly url: string;
  private readonly fetchFn: FetchLike;
  private readonly timeoutMs: number;
  private readonly workspace: string;

  constructor(private readonly opts: BitbucketProviderOptions) {
    const parsed = providerBaseUrl('Bitbucket', opts.url || 'https://bitbucket.org');
    const host = parsed.hostname.toLowerCase();
    if (host !== 'bitbucket.org' && host !== 'www.bitbucket.org') {
      throw new GitProviderError('invalid', 'only Bitbucket Cloud (https://bitbucket.org) is supported');
    }
    this.url = 'https://bitbucket.org';
    this.workspace = opts.workspace.trim();
    if (!this.workspace) throw new GitProviderError('invalid', 'Bitbucket needs the workspace (setting owner)');
    this.fetchFn = opts.fetch ?? ((url, init) => fetch(url, init));
    this.timeoutMs = opts.timeoutMs ?? 15_000;
  }

  async check(): Promise<GitProviderStatus> {
    const status: GitProviderStatus = { kind: 'bitbucket', ok: false, url: this.url };
    try {
      const ws = await this.request<{ slug?: string }>('GET', `/workspaces/${enc(this.workspace)}`, { allow: [404] });
      if (ws.status === 404) {
        throw new GitProviderError('not_found', `Bitbucket workspace "${this.workspace}" does not exist`, 404);
      }
      status.owner = ws.body?.slug ?? this.workspace;
      status.degraded = [...BITBUCKET_DEGRADED, ...(this.opts.username ? [] : [BITBUCKET_ACCESS_TOKEN_DEGRADED])];
      status.ok = true;
    } catch (err) {
      status.error = err instanceof Error ? err.message : String(err);
    }
    return status;
  }

  gitCredential(): Promise<{ username: string; password: string } | null> {
    const token = this.opts.token();
    if (!token) return Promise.resolve(null);
    const user = this.opts.username;
    const username =
      this.opts.gitUsername ?? (!user ? 'x-token-auth' : user.includes('@') ? 'x-bitbucket-api-token-auth' : user);
    return Promise.resolve({ username, password: token });
  }

  // ── repos ──────────────────────────────────────────────────────────────────

  async createRepo(input: CreateRepoInput): Promise<RemoteRepo> {
    const res = await this.request<BbRepo>('POST', this.repoPath(input.name), {
      body: {
        scm: 'git',
        name: input.name,
        description: input.description ?? '',
        is_private: input.private ?? true,
      },
      allow: [400],
    });
    if (res.status === 400) {
      const msg = serverMessage(res.body);
      if (/already exists/i.test(msg)) {
        throw new GitProviderError('exists', `repo ${this.workspace}/${input.name} already exists`, 409);
      }
      throw new GitProviderError('invalid', `Bitbucket rejected the repo${msg}`, 400);
    }
    const branch = input.defaultBranch ?? 'main';
    if (input.autoInit) {
      await this.commit(
        {
          repo: input.name,
          files: [{ path: 'README.md', content: `# ${input.name}\n` }],
          message: 'Initial commit',
          branch,
        },
        false,
      );
      return { ...toRemote(res.body!, false), defaultBranch: branch };
    }
    return { ...toRemote(res.body!, true), defaultBranch: branch };
  }

  async getRepo(name: string): Promise<RemoteRepo | null> {
    const res = await this.request<BbRepo>('GET', this.repoPath(name), { allow: [404] });
    if (res.status === 404 || !res.body) return null;
    return toRemote(res.body, await this.isEmpty(name));
  }

  async resolveRepo(name: string): Promise<RemoteRepo | null> {
    const res = await this.request<BbRepo>('GET', this.repoPath(name), { allow: [404], follow: true });
    return res.status === 404 || !res.body ? null : toRemote(res.body, false);
  }

  repoSettings(name: string, only?: readonly RepoSettingKey[]): Promise<RepoSettingState[] | null> {
    return bitbucketSettings(this.repoCall(name), only);
  }

  changeRepoSettings(name: string, changes: RepoSettingChanges): Promise<RepoSettingFailure[]> {
    return changeBitbucketSettings(changes, this.repoCall(name));
  }

  private repoCall(name: string): RepoCall {
    const repo = this.repoPath(name);
    return async <T>(method: string, path: string, body?: unknown) =>
      (await this.request<T>(method, `${repo}${path}`, body === undefined ? {} : { body })).body;
  }

  async deleteRepo(name: string): Promise<boolean> {
    const res = await this.request('DELETE', this.repoPath(name), { allow: [404] });
    return res.status !== 404;
  }

  private async isEmpty(name: string): Promise<boolean> {
    const r = await this.request<Page<unknown>>('GET', `${this.repoPath(name)}/refs/branches?pagelen=1`, {
      allow: [404],
    });
    return (r.body?.values ?? []).length === 0;
  }

  // ── files ──────────────────────────────────────────────────────────────────

  async seedFiles(input: SeedInput): Promise<void> {
    await this.commit(input, false);
  }

  async commitFiles(input: CommitFilesInput): Promise<CommitFilesResult> {
    return this.commit(input, true);
  }

  async readFile(input: ReadFileInput): Promise<RepoFile | null> {
    const content = await this.raw(input.repo, input.branch ?? 'main', input.path);
    return content === null ? null : { content, sha: blobSha(content) };
  }

  async branchHead(name: string, branch: string): Promise<string | null> {
    const r = await this.request<{ target?: { hash?: string } }>(
      'GET',
      `${this.repoPath(name)}/refs/branches/${encPath(branch)}`,
      { allow: [404] },
    );
    return r.status === 200 ? (r.body?.target?.hash ?? null) : null;
  }

  /** The newest commits of a branch, newest first (VM-1438: where `check_ci` searches for a green gate). */
  async recentCommits(name: string, branch: string, limit: number): Promise<string[] | null> {
    if ((await this.branchHead(name, branch)) === null) return null;
    const n = Math.max(1, Math.min(100, limit));
    const r = await this.request<Page<{ hash?: string }>>(
      'GET',
      `${this.repoPath(name)}/commits/${encPath(branch)}?pagelen=${n}`,
      { allow: [404] },
    );
    if (r.status !== 200) return null;
    return (r.body?.values ?? []).map((c) => c.hash ?? '').filter(Boolean);
  }

  /** The commit a branch, tag or (abbreviated) hash names; null when none does (task VM-1367). */
  private async commitSha(name: string, ref: string): Promise<string | null> {
    const branch = await this.branchHead(name, ref);
    if (branch) return branch;
    const tag = await this.tagSha(name, ref);
    if (tag) return tag;
    if (!/^[0-9a-f]{4,64}$/i.test(ref)) return null;
    const r = await this.request<{ hash?: string }>('GET', `${this.repoPath(name)}/commit/${ref}`, {
      allow: [400, 404],
    });
    return r.status === 200 ? (r.body?.hash ?? null) : null;
  }

  /** The commit a tag points at (Bitbucket's `target` is the commit, also for annotated tags; VM-1367). */
  async tagSha(name: string, tag: string): Promise<string | null> {
    const r = await this.request<{ target?: { hash?: string } }>(
      'GET',
      `${this.repoPath(name)}/refs/tags/${encPath(tag)}`,
      { allow: [404] },
    );
    return r.status === 200 ? (r.body?.target?.hash ?? null) : null;
  }

  /**
   * A tag (task VM-1367): lightweight, or annotated with `message` (Bitbucket writes the token's account as the
   * tagger). An existing tag is never moved.
   */
  async createTag(input: CreateTagInput): Promise<CreateTagResult> {
    const existing = await this.tagSha(input.repo, input.name);
    if (existing) return { status: 'exists', sha: existing };
    const sha = await this.commitSha(input.repo, input.ref);
    if (!sha) return { status: 'missing', message: `ref ${input.ref} not found in ${input.repo}` };
    const r = await this.request('POST', `${this.repoPath(input.repo)}/refs/tags`, {
      body: { name: input.name, target: { hash: sha }, ...(input.message ? { message: input.message } : {}) },
      allow: [400, 403, 409],
    });
    if (r.status < 300) return { status: 'created', sha };
    const now = await this.tagSha(input.repo, input.name);
    if (now) return { status: 'exists', sha: now };
    throw new GitProviderError('invalid', `Bitbucket refused the tag ${input.name}${serverMessage(r.body)}`, r.status);
  }

  /**
   * The CI checks of the commit `ref` names (task VM-1367): its build statuses (Pipelines and other apps), all of them
   * or an error (VM-2904).
   */
  async commitChecks(name: string, ref: string, opts: { partial?: boolean } = {}): Promise<BranchChecks | null> {
    const sha = await this.commitSha(name, ref);
    if (!sha) return null;
    const { items: statuses, complete } = await this.readPages<BbStatus>(
      `${this.repoPath(name)}/commit/${sha}/statuses`,
    );
    if (!complete && !opts.partial) {
      throw new GitProviderError(
        'unavailable',
        `${ref} has more build statuses on Bitbucket than the ${statuses.length} read: not all of them were read`,
      );
    }
    return { sha, checks: statuses.map(bbCheck) };
  }

  /** One commit through `POST /src` (multipart: one field per file path); creates the branch in an empty repo. */
  private async commit(input: CommitFilesInput, skipUnchanged: boolean): Promise<CommitFilesResult> {
    const branch = input.branch ?? 'main';
    const repo = await this.request<BbRepo>('GET', this.repoPath(input.repo), { allow: [404] });
    if (repo.status === 404) throw new GitProviderError('not_found', `repo ${input.repo} not found`, 404);
    let files: SeedFile[] = input.files;
    const parent = await this.branchHead(input.repo, branch);
    if (skipUnchanged && parent) {
      const changed: SeedFile[] = [];
      for (const f of files) if ((await this.raw(input.repo, branch, f.path)) !== f.content) changed.push(f);
      files = changed;
    }
    if (files.length === 0) return { commit: null, changed: [] };
    const identity = input.author ?? DEFAULT_AUTHOR;
    const form = new FormData();
    form.append('message', input.message);
    form.append('branch', branch);
    form.append('author', `${identity.name} <${identity.email}>`);
    if (parent) form.append('parents', parent);
    for (const f of files) form.append(f.path, f.content);
    const path = `${this.repoPath(input.repo)}/src`;
    const res = await this.send('POST', path, form);
    if (res.status !== 201 && res.status !== 200) {
      const text = await res.text().catch(() => '');
      throw new GitProviderError(
        res.status === 401 || res.status === 403 ? 'unauthorized' : 'invalid',
        `Bitbucket refused the commit to ${input.repo} (${res.status})${serverMessage(parseJson(text))}`,
        res.status,
      );
    }
    const location = res.headers.get('location') ?? '';
    const sha = /\/commit\/([0-9a-f]{40})/.exec(location)?.[1] ?? (await this.branchHead(input.repo, branch));
    return { commit: sha, changed: files.map((f) => f.path) };
  }

  /** A file's raw content on a branch; null when the repo, branch or file does not exist. */
  private async raw(repo: string, branch: string, file: string): Promise<string | null> {
    const res = await this.send('GET', `${this.repoPath(repo)}/src/${encPath(branch)}/${encPath(file)}`);
    if (res.status === 404) return null;
    if (!res.ok) {
      throw new GitProviderError(
        res.status === 401 || res.status === 403 ? 'unauthorized' : 'unavailable',
        `Bitbucket error reading ${file} (${res.status})`,
        res.status,
      );
    }
    return res.text();
  }

  // ── per-run tokens: none ───────────────────────────────────────────────────

  issueScopedToken(): Promise<ScopedToken> {
    return Promise.reject(
      new GitProviderError(
        'unauthorized',
        'Bitbucket mints no per-run tokens here; nodes push with the provider credential',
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

  // ── pull requests ──────────────────────────────────────────────────────────

  /** Opens a pull request of `head` into `base`; an open one for the same branches is updated instead. */
  async openPullRequest(input: OpenPullRequestInput): Promise<PullRequestInfo> {
    const base = `${this.repoPath(input.repo)}/pullrequests`;
    const found = await this.ownOpenPull(input.repo, input.head, input.base);
    if (found) {
      const updated = await this.request<BbPull>('PUT', `${base}/${found.id}`, {
        body: { title: input.title, description: input.body },
      });
      return toPull(updated.body!);
    }
    const created = await this.request<BbPull>('POST', base, {
      body: {
        title: input.title,
        description: input.body,
        source: { branch: { name: input.head } },
        destination: { branch: { name: input.base } },
        close_source_branch: false,
      },
    });
    return toPull(created.body!);
  }

  /**
   * The open pull request of the repo's own `head` into `base`. Pull requests belong to the destination repo, so the
   * source repo is part of the question, and checked in the answer (VM-2413).
   */
  private async ownOpenPull(name: string, head: string, base: string): Promise<BbPull | undefined> {
    const q =
      `source.repository.full_name="${this.workspace.toLowerCase()}/${name.toLowerCase()}" AND ` +
      `source.branch.name="${head}" AND destination.branch.name="${base}" AND state="OPEN"`;
    const open = await this.request<Page<BbPull>>('GET', `${this.repoPath(name)}/pullrequests?q=${enc(q)}&pagelen=50`);
    return (open.body?.values ?? []).find((p) => {
      const source = p.source?.repository?.full_name;
      return !!source && source === p.destination?.repository?.full_name;
    });
  }

  async getPullRequest(name: string, number: number): Promise<PullRequestInfo | null> {
    const r = await this.request<BbPull>('GET', `${this.repoPath(name)}/pullrequests/${number}`, { allow: [404] });
    return r.status === 404 || !r.body
      ? null
      : {
          ...toPull(r.body),
          body: r.body.summary?.raw ?? '',
          ...(r.body.source?.commit?.hash ? { headSha: r.body.source.commit.hash } : {}),
        };
  }

  /** One page, newest first; `closed` = merged, declined and superseded. */
  async listPullRequests(name: string, opts: ListPullRequestsOptions = {}): Promise<PullRequestInfo[]> {
    const limit = pullListLimit(opts.limit);
    const page = Math.max(1, Math.floor(opts.page ?? 1));
    const states =
      opts.state === 'closed'
        ? ['MERGED', 'DECLINED', 'SUPERSEDED']
        : opts.state === 'all'
          ? ['OPEN', 'MERGED', 'DECLINED', 'SUPERSEDED']
          : ['OPEN'];
    const query = `${states.map((s) => `state=${s}`).join('&')}&sort=-created_on&pagelen=${limit}&page=${page}`;
    const r = await this.request<Page<BbPull>>('GET', `${this.repoPath(name)}/pullrequests?${query}`);
    return (r.body?.values ?? []).map(toPull).slice(0, limit);
  }

  async commentPullRequest(name: string, number: number, body: string): Promise<void> {
    await this.request('POST', `${this.repoPath(name)}/pullrequests/${number}/comments`, {
      body: { content: { raw: body } },
    });
  }

  /**
   * Comments of a pull request, oldest first (deleted ones left out; inline ones keep their file). With `pullRequest`
   * the participants' verdicts (approved, changes requested) follow as `review` entries; Bitbucket gives them no id,
   * so it is derived from the user, verdict and time (a new verdict is a new entry).
   */
  async listComments(name: string, number: number, opts: { pullRequest?: boolean } = {}): Promise<ProviderComment[]> {
    if (!opts.pullRequest) return [];
    const path = `${this.repoPath(name)}/pullrequests/${number}`;
    const out: ProviderComment[] = [];
    for (const c of await this.pages<BbComment>(`${path}/comments`)) {
      if (c.deleted) continue;
      out.push({
        id: c.id,
        kind: 'comment',
        author: c.user?.nickname ?? c.user?.display_name ?? '',
        body: c.content?.raw ?? '',
        path: c.inline?.path ?? null,
        state: null,
        url: c.links?.html?.href ?? null,
        createdAt: c.created_on ?? '',
      });
    }
    const pr = await this.request<BbPull>('GET', path, { allow: [404] });
    for (const p of pr.body?.participants ?? []) {
      const state = p.state === 'changes_requested' ? 'REQUEST_CHANGES' : p.approved ? 'APPROVED' : null;
      if (!state) continue;
      const author = p.user?.nickname ?? p.user?.display_name ?? '';
      const at = p.participated_on ?? '';
      out.push({
        id: numericId(`${p.user?.uuid ?? author}|${state}|${at}`),
        kind: 'review',
        author,
        body: state === 'APPROVED' ? 'approved' : 'changes requested',
        path: null,
        state,
        url: pr.body?.links?.html?.href ?? null,
        createdAt: at,
      });
    }
    return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id - b.id);
  }

  // ── branch restrictions and server-side merges (VM-1161) ───────────────────

  /**
   * Branch restrictions on each listed branch (glob pattern = the name, so they apply before the branch exists): no
   * force push (`force`), no deletion (`delete`) and — with a user credential — pushes and merges only by the
   * credential's account (`push`, the account added to an existing rule's users). An access token has no account
   * (`/user` is refused), so it gets no push rule; runs never hold the credential either way. Idempotent: existing
   * rules are kept, only missing ones are created.
   */
  async protectBranches(input: ProtectBranchesInput): Promise<void> {
    const base = `${this.repoPath(input.repo)}/branch-restrictions`;
    const existing = await this.pages<BbRestriction>(base);
    const me = this.opts.username ? await this.accountUuid() : null;
    const rule = (kind: string, branch: string) =>
      existing.find((r) => r.kind === kind && r.pattern === branch && (r.branch_match_kind ?? 'glob') === 'glob');
    for (const branch of [...new Set(input.branches)]) {
      for (const kind of ['force', 'delete']) {
        if (rule(kind, branch)) continue;
        await this.request('POST', base, {
          body: { kind, branch_match_kind: 'glob', pattern: branch, users: [], groups: [] },
        });
      }
      if (!me) continue;
      const push = rule('push', branch);
      if (!push) {
        await this.request('POST', base, {
          body: { kind: 'push', branch_match_kind: 'glob', pattern: branch, users: [{ uuid: me }], groups: [] },
        });
      } else if (!(push.users ?? []).some((u) => u.uuid === me)) {
        await this.request('PUT', `${base}/${push.id}`, {
          body: {
            kind: 'push',
            branch_match_kind: 'glob',
            pattern: branch,
            users: [...(push.users ?? []).filter((u) => u.uuid).map((u) => ({ uuid: u.uuid })), { uuid: me }],
            groups: push.groups ?? [],
          },
        });
      }
    }
  }

  /**
   * Post-run merge on the server. Bitbucket cannot move a branch through its API, so the master merges a pull request
   * of `head` into `base` (an open one is reused): fast-forward when `base` is an ancestor of `head`, else (or when the
   * fast-forward is refused because `base` moved) a merge commit. A missing `base` is created at `head`. A conflict
   * changes nothing: a pull request opened for the merge is declined again and the files `head` changes are listed.
   */
  async mergeBranch(input: MergeBranchInput): Promise<MergeBranchResult> {
    const repo = this.repoPath(input.repo);
    if (input.sha) {
      // A given commit of `head` (VM-1438: what a gate tested, the branch may have moved on): a pull request merges
      // branches only, so a temporary branch at the commit is merged and removed again.
      const tip = await this.branchHead(input.repo, input.head);
      if (tip === null) return { status: 'missing', message: `branch ${input.head} not found in ${input.repo}` };
      const sha = await this.commitSha(input.repo, input.sha);
      if (sha === null) return { status: 'missing', message: `commit ${input.sha} not found in ${input.repo}` };
      // VM-1788: only a commit of `head` (its tip or an ancestor: their merge base is the commit), never one of another
      // branch.
      if (sha !== tip && (await this.mergeBase(input.repo, sha, tip)) !== sha)
        return { status: 'missing', message: notOnHead(input.sha, input.head, input.repo) };
      const temp = mergeBranchAt(sha);
      await this.deleteBranch(input.repo, temp);
      await this.request('POST', `${repo}/refs/branches`, { body: { name: temp, target: { hash: sha } } });
      try {
        const r = await this.mergeBranch({ ...input, head: temp, sha: undefined, deleteHead: false });
        if (r.status === 'conflict' || r.status === 'refused' || r.status === 'missing') return r;
        return { ...r, ...(await this.dropHead(input)) };
      } finally {
        await this.deleteBranch(input.repo, temp);
      }
    }
    const headSha = await this.branchHead(input.repo, input.head);
    if (headSha === null) return { status: 'missing', message: `branch ${input.head} not found in ${input.repo}` };
    const baseSha = await this.branchHead(input.repo, input.base);
    if (baseSha === null) {
      await this.request('POST', `${repo}/refs/branches`, { body: { name: input.base, target: { hash: headSha } } });
      return { status: 'fast_forward', sha: headSha, ...(await this.dropHead(input)) };
    }
    if (baseSha === headSha) return { status: 'up_to_date' };
    const mergeBase = await this.mergeBase(input.repo, baseSha, headSha);
    if (mergeBase === headSha) return { status: 'up_to_date' };
    const pulls = `${repo}/pullrequests`;
    let pr = await this.ownOpenPull(input.repo, input.head, input.base);
    const opened = !pr;
    if (!pr) {
      const created = await this.request<BbPull>('POST', pulls, {
        body: {
          title: input.title,
          description: '',
          source: { branch: { name: input.head } },
          destination: { branch: { name: input.base } },
          close_source_branch: false,
        },
      });
      pr = created.body!;
    }
    // A merge commit even where a fast-forward is possible when the caller asks for one (VM-1367).
    const strategies =
      mergeBase === baseSha && !input.noFastForward ? ['fast_forward', 'merge_commit'] : ['merge_commit'];
    for (const strategy of strategies) {
      const res = await this.request<BbPull>('POST', `${pulls}/${pr.id}/merge`, {
        body: {
          type: 'pullrequest',
          message: input.title,
          // Deleted apart, after the merge, so a branch that cannot be deleted is told.
          close_source_branch: false,
          merge_strategy: strategy,
        },
        allow: [202, 400, 409],
      });
      let merged: BbPull | null = res.status === 200 ? (res.body ?? null) : null;
      if (res.status === 202) merged = await this.mergeTask(res.headers.get('location'), input);
      if (merged) {
        const ff = strategy === 'fast_forward';
        // The pull request names the merge commit by an abbreviated hash: the branch has the full one.
        const sha = ff
          ? headSha
          : ((await this.branchHead(input.repo, input.base)) ?? merged.merge_commit?.hash ?? null);
        return { status: ff ? 'fast_forward' : 'merged', sha, ...(await this.dropHead(input)) };
      }
      const msg = serverMessage(res.body);
      if (strategy === 'fast_forward' && !/conflict/i.test(msg)) continue;
      if (opened) await this.request('POST', `${pulls}/${pr.id}/decline`, { allow: [400, 404, 409] });
      if (res.status === 409 || /conflict/i.test(msg)) {
        return { status: 'conflict', files: await this.changedFiles(input.repo, headSha, baseSha) };
      }
      // 400: merge checks, branch restrictions (VM-2250).
      return {
        status: 'refused',
        message: `Bitbucket refused to merge ${input.head} into ${input.base} (${res.status})${msg}`,
      };
    }
    throw new GitProviderError('invalid', `Bitbucket did not merge ${input.head} into ${input.base}`);
  }

  async deleteMergedBranch(input: DeleteMergedBranchInput): Promise<DeleteMergedBranchResult> {
    const baseSha = await this.branchHead(input.repo, input.base);
    if (baseSha === null) return 'missing';
    const sha = await this.branchHead(input.repo, input.branch);
    if (sha === null) return 'missing';
    if (sha !== baseSha && (await this.mergeBase(input.repo, baseSha, sha)) !== sha) return 'not_merged';
    return (await this.deleteMerged(input.repo, input.branch, input.base)) ? 'deleted' : 'missing';
  }

  private deleteMerged(repo: string, head: string, base: string): Promise<boolean> {
    const path = this.repoPath(repo);
    return deleteMergedHead(head, base, {
      defaultBranch: async () => (await this.request<BbRepo>('GET', path)).body?.mainbranch?.name,
      setDefaultBranch: (branch) =>
        this.request('PUT', path, { body: { mainbranch: { type: 'branch', name: branch } } }),
      remove: () => this.deleteBranch(repo, head),
    });
  }

  private dropHead(input: MergeBranchInput): Promise<{ cleanup?: string }> {
    return mergeCleanup(input.deleteHead === true && (() => this.deleteMerged(input.repo, input.head, input.base)));
  }

  /** The `uuid` of the credential's account; null when Bitbucket names none. */
  private async accountUuid(): Promise<string | null> {
    const r = await this.request<{ uuid?: string }>('GET', '/user', { allow: [401, 403, 404] });
    return r.status === 200 ? (r.body?.uuid ?? null) : null;
  }

  /** The best common ancestor of two commits; null when they share none. */
  private async mergeBase(repo: string, a: string, b: string): Promise<string | null> {
    const r = await this.request<{ hash?: string }>('GET', `${this.repoPath(repo)}/merge-base/${a}..${b}`, {
      allow: [404],
    });
    return r.status === 200 ? (r.body?.hash ?? null) : null;
  }

  /** Files `head` changes since its merge base with `base` (Bitbucket's `a..b` = what `a` adds over `b`). */
  private async changedFiles(repo: string, head: string, base: string): Promise<string[]> {
    const stats = await this.pages<BbDiffstat>(`${this.repoPath(repo)}/diffstat/${head}..${base}`);
    return [...new Set(stats.map((d) => d.new?.path ?? d.old?.path ?? '').filter(Boolean))];
  }

  private async deleteBranch(repo: string, branch: string): Promise<boolean> {
    const r = await this.request('DELETE', `${this.repoPath(repo)}/refs/branches/${encPath(branch)}`, {
      allow: [404],
    });
    return r.status !== 404;
  }

  /** Polls a merge Bitbucket finishes in the background (202 + task-status link) until it succeeds. */
  private async mergeTask(location: string | null, input: MergeBranchInput): Promise<BbPull | null> {
    const path = location?.startsWith(`${BITBUCKET_API}/`) ? location.slice(BITBUCKET_API.length) : null;
    if (!path) return null;
    const deadline = Date.now() + (this.opts.mergeWaitMs ?? 20_000);
    for (;;) {
      const t = await this.request<{ task_status?: string; merge_result?: BbPull }>('GET', path);
      if (t.body?.task_status === 'SUCCESS') return t.body.merge_result ?? { id: 0, title: '', state: 'MERGED' };
      if (Date.now() >= deadline) {
        throw new GitProviderError('unavailable', `Bitbucket did not finish merging ${input.head} into ${input.base}`);
      }
      await sleep(500);
    }
  }

  // ── webhooks (VM-1162) ───────────────────────────────────────────────────

  /**
   * The repo's webhook to the master: one hook per URL with the events and the secret (Bitbucket signs each delivery,
   * `X-Hub-Signature: sha256=…`); an existing hook with the same URL is updated (events, secret, active).
   */
  async ensureWebhook(input: EnsureWebhookInput): Promise<{ status: 'created' | 'updated'; events: string[] }> {
    const base = `${this.repoPath(input.repo)}/hooks`;
    const existing = (await this.pages<{ uuid?: string; url?: string }>(base)).find((h) => h.url === input.url);
    const body = {
      description: 'VibeMachine',
      url: input.url,
      active: true,
      secret: input.secret,
      events: input.events,
    };
    const r = existing?.uuid
      ? await this.request('PUT', `${base}/${enc(existing.uuid)}`, { body, allow: [400] })
      : await this.request('POST', base, { body, allow: [400] });
    if (r.status >= 300)
      throw new GitProviderError('invalid', `Bitbucket refused the webhook${serverMessage(r.body)}`, r.status);
    return { status: existing?.uuid ? 'updated' : 'created', events: [...input.events] };
  }

  // ── plumbing ───────────────────────────────────────────────────────────────

  private repoPath(name: string): string {
    return `/repositories/${enc(this.workspace)}/${enc(name.toLowerCase())}`;
  }

  /** A paged list, following `next` (on the API host only), at most 10 pages of 100. */
  private async pages<T>(path: string): Promise<T[]> {
    return (await this.readPages<T>(path)).items;
  }

  /** {@link pages}, and whether that was the whole list: Bitbucket named no further page. */
  private async readPages<T>(path: string): Promise<{ items: T[]; complete: boolean }> {
    const out: T[] = [];
    let complete = false;
    let next: string | undefined = `${path}${path.includes('?') ? '&' : '?'}pagelen=100`;
    for (let i = 0; i < 10 && next; i++) {
      const r: JsonResponse<Page<T>> = await this.request<Page<T>>('GET', next);
      out.push(...(r.body?.values ?? []));
      const n = r.body?.next;
      complete = !!r.body && !n;
      next = n && n.startsWith(`${BITBUCKET_API}/`) ? n.slice(BITBUCKET_API.length) : undefined;
    }
    return { items: out, complete };
  }

  private auth(): string {
    const token = this.opts.token();
    if (!token) throw new GitProviderError('not_configured', 'Bitbucket token is not set in the vault');
    return this.opts.username
      ? `Basic ${Buffer.from(`${this.opts.username}:${token}`).toString('base64')}`
      : `Bearer ${token}`;
  }

  private request<T = unknown>(method: string, path: string, opts: Opts = {}): Promise<JsonResponse<T>> {
    let authorization: string;
    try {
      authorization = this.auth();
    } catch (err) {
      return Promise.reject(err as Error);
    }
    return jsonRequest<T>({
      label: 'Bitbucket',
      fetch: opts.follow ? followSameOrigin(this.fetchFn) : this.fetchFn,
      timeoutMs: this.timeoutMs,
      url: `${BITBUCKET_API}${path}`,
      method,
      headers: { authorization, 'user-agent': 'VibeMachine' },
      ...(opts.body !== undefined ? { body: opts.body } : {}),
      ...(opts.allow ? { allow: opts.allow } : {}),
      where: path,
    });
  }

  /** A raw request (multipart bodies, file contents): the caller reads the response. */
  private async send(method: string, path: string, body?: FormData): Promise<Response> {
    const authorization = this.auth();
    try {
      return await this.fetchFn(`${BITBUCKET_API}${path}`, {
        method,
        headers: { authorization, 'user-agent': 'VibeMachine' },
        ...(body ? { body } : {}),
        signal: AbortSignal.timeout(this.timeoutMs),
        redirect: 'error',
      });
    } catch (err) {
      throw new GitProviderError(
        'unavailable',
        `Bitbucket unreachable (${method} ${stripQuery(path)}: ${fetchFailure(err, this.timeoutMs)})`,
      );
    }
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** A stable positive 31-bit id from a string (FNV-1a). */
function numericId(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 1 || 1;
}

function toPull(p: BbPull): PullRequestInfo {
  const merged = p.state === 'MERGED';
  const author = p.author?.nickname ?? p.author?.display_name;
  return {
    number: p.id,
    url: p.links?.html?.href ?? '',
    title: p.title,
    state: merged ? 'merged' : p.state === 'OPEN' ? 'open' : 'closed',
    head: p.source?.branch?.name ?? '',
    base: p.destination?.branch?.name ?? '',
    mergeSha: merged ? (p.merge_commit?.hash ?? null) : null,
    ...(author ? { author } : {}),
  };
}

function toRemote(r: BbRepo, empty: boolean): RemoteRepo {
  const clone = r.links?.clone ?? [];
  // The https clone link carries the account name (`https://user@bitbucket.org/…`): credentials come separately.
  const https = (clone.find((c) => c.name === 'https')?.href ?? '').replace(/^https:\/\/[^@/]+@/, 'https://');
  const [owner, name] = r.full_name.split('/');
  return {
    owner: owner ?? r.workspace?.slug ?? '',
    name: name ?? r.slug,
    fullName: r.full_name,
    cloneUrl: https || `https://bitbucket.org/${r.full_name}.git`,
    sshUrl: clone.find((c) => c.name === 'ssh')?.href ?? '',
    htmlUrl: r.links?.html?.href ?? `https://bitbucket.org/${r.full_name}`,
    defaultBranch: r.mainbranch?.name ?? 'main',
    private: r.is_private ?? true,
    empty,
  };
}
