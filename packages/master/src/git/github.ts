/**
 * GitHub implementation of {@link GitProvider} over the REST API (task VM-16): github.com (`https://api.github.com`)
 * or GitHub Enterprise Server (`<url>/api/v3`), with a personal access token (classic: `repo`, plus `delete_repo` to
 * remove repos; fine-grained: Administration, Contents, Issues, Pull requests read/write on the repos; Commit
 * statuses read for the CI polling, VM-1356; GitHub shows such tokens no check runs, VM-2463).
 *
 * GitHub cannot mint repo-scoped tokens from a personal token, so `scopedTokens` is false: like Gitea's regular mode
 * (VM-178) the node clones, fetches and pushes with the provider token ({@link GitHubProvider.gitCredential}), which
 * never enters the run container; runs fetch through the master's read proxy.
 */
import {
  githubAppEvents,
  githubAppPermissions,
  NO_CHECKS_API,
  scopesOf,
  tokenPermissionsNote,
} from './github-permissions.js';
import { fetchFailure, followSameOrigin, type FetchLike } from './fetch.js';
import {
  blobSha,
  DEFAULT_AUTHOR,
  enc,
  encPath,
  jsonRequest,
  providerBaseUrl,
  serverMessage,
  type JsonResponse,
  deleteMergedHead,
  mergeCleanup,
  notOnHead,
} from './provider-http.js';
import type { RepoSettingFailure, RepoSettings, RepoSettingState } from '@vibem/shared';
import { changeGithubSettings, githubSettings } from './github-settings.js';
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
  type WorkflowRunInfo,
  type WorkflowRunsQuery,
  type CiRunInfo,
  type CheckAnnotation,
  type CiJobInfo,
  type CiArtifactInfo,
  type CiDispatchResult,
  type IssueAuthorInfo,
  type IssueAuthorTrust,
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
  type ReadFileInput,
  type RepoFile,
  type RepoRuleset,
  pullListLimit,
  type RemoteRepo,
  type ScopedToken,
  type SeedFile,
  type SeedInput,
} from './provider.js';

export interface GitHubProviderOptions {
  /** Web URL: `https://github.com` (default) or a GitHub Enterprise Server, e.g. `https://ghe.example.com`. */
  url?: string;
  /**
   * Personal access token, read on every call (it lives in the vault and may be rotated); with a GitHub App
   * (VM-1159) an installation token minted (and cached) on demand.
   */
  token: () => string | undefined | Promise<string | undefined>;
  /**
   * Whether the token is a GitHub App installation token now (VM-1159; read per call, like the token): such a token
   * has no user (`/user` is refused), clones as `x-access-token` and creates repos only in an organisation.
   */
  app?: () => boolean;
  /** GitHub answered 401 to this token (VM-2315); true = it was a cached App token, so `token` now mints a new one. */
  tokenRefused?: (token: string) => boolean;
  /** A GitHub App's installation as GitHub describes it (VM-1420: `check()` compares its permissions). */
  describeApp?: () => Promise<{ permissions: Record<string, string>; events?: string[] }>;
  /** Organisation or user that owns project repos; default: the token's user. */
  owner?: string;
  fetch?: FetchLike;
  /** Per-request timeout (default 15 s). */
  timeoutMs?: number;
}

/** The git login of a GitHub App installation token (GitHub's documented user name for it). */
export const APP_LOGIN = 'x-access-token';

/** What GitHub cannot do with a personal access token, shown by `check()` and Settings › Git. */
export const GITHUB_DEGRADED = [
  'No per-run tokens (GitHub mints no repo-scoped tokens from a personal token): nodes clone and push with this ' +
    "token; runs fetch through the master's read-only git proxy.",
  'Branch protection uses repository rulesets: private repos need GitHub Pro, Team or Enterprise.',
  'Webhooks need a token that may manage repo hooks (classic: admin:repo_hook; fine-grained: Webhooks read/write); ' +
    'without them pull requests and issues are polled every git.poll_minutes.',
];

const RULESET_NAME = 'VibeMachine protected branches';
/** Annotated tags `tagsAt` dereferences at most (one request each; release tags are annotated, nightly ones not). */
const ANNOTATED_DEREF = 30;

interface GhRepo {
  name: string;
  full_name: string;
  owner: { login: string };
  clone_url: string;
  ssh_url?: string;
  html_url: string;
  default_branch?: string;
  private: boolean;
  size?: number;
}

interface GhPull {
  number: number;
  html_url: string;
  title: string;
  state: string;
  merged_at?: string | null;
  merged?: boolean;
  merge_commit_sha?: string | null;
  body?: string | null;
  user?: { login?: string } | null;
  /** `repo` is null once the source repo is gone. */
  head?: { ref?: string; sha?: string; repo?: { full_name?: string } | null };
  base?: { ref?: string; repo?: { full_name?: string } | null };
}

interface GhComment {
  id: number;
  user?: { login?: string } | null;
  body?: string | null;
  path?: string;
  html_url?: string;
  created_at?: string;
  pull_request_review_id?: number | null;
}

interface GhReview {
  id: number;
  user?: { login?: string } | null;
  body?: string | null;
  state?: string;
  html_url?: string;
  submitted_at?: string;
}

interface GhIssue {
  number: number;
  title: string;
  body?: string | null;
  state: string;
  labels?: (string | { name?: string })[];
  html_url: string;
  user?: { login?: string } | null;
  updated_at: string;
  pull_request?: unknown;
  author_association?: string;
}

interface GhCheckRun {
  name: string;
  status?: string;
  conclusion?: string | null;
  started_at?: string | null;
  /** One suite per workflow run for GitHub Actions (`check_suite_id` of the run). */
  check_suite?: { id?: number } | null;
  completed_at?: string | null;
  html_url?: string | null;
  details_url?: string | null;
  output?: { title?: string | null } | null;
}

interface GhStatus {
  context?: string;
  state?: string;
  target_url?: string | null;
  description?: string | null;
}

interface Opts {
  body?: unknown;
  allow?: number[];
  /** Follow the redirect of a renamed repo within the API's origin. */
  follow?: boolean;
}

/** GitHub review states → the verdicts provider sync knows (Gitea's spelling). */
const REVIEW_STATE: Record<string, string> = {
  APPROVED: 'APPROVED',
  CHANGES_REQUESTED: 'REQUEST_CHANGES',
  COMMENTED: 'COMMENT',
};

export class GitHubProvider implements GitProvider {
  readonly name = 'github';
  readonly capabilities = {
    repos: true,
    scopedTokens: false,
    pullRequests: true,
    branchProtection: true,
    merge: true,
    mergeCommit: true,
  };
  /** The web URL (`https://github.com`). */
  readonly url: string;
  private readonly api: string;
  private readonly fetchFn: FetchLike;
  private readonly timeoutMs: number;
  private identity: Promise<string> | undefined;
  private ownerInfo: Promise<{ login: string; isOrg: boolean }> | undefined;

  constructor(private readonly opts: GitHubProviderOptions) {
    const parsed = providerBaseUrl('GitHub', opts.url ?? 'https://github.com');
    const web = parsed.toString().replace(/\/+$/, '');
    this.url = web;
    const host = parsed.hostname.toLowerCase();
    this.api =
      host === 'github.com' || host === 'www.github.com'
        ? 'https://api.github.com'
        : host.startsWith('api.')
          ? web
          : `${web}/api/v3`;
    this.fetchFn = opts.fetch ?? ((url, init) => fetch(url, init));
    this.timeoutMs = opts.timeoutMs ?? 15_000;
  }

  async check(): Promise<GitProviderStatus> {
    const status: GitProviderStatus = { kind: 'github', ok: false, url: this.url };
    this.identity = undefined;
    this.ownerInfo = undefined;
    try {
      if (this.isApp()) {
        // An installation token: no user; it reads the repositories the App may see.
        await this.request('GET', '/installation/repositories?per_page=1');
        this.identity = Promise.resolve(APP_LOGIN);
        // Its permissions against what VibeMachine uses (VM-1420); a failed lookup leaves them out.
        const inst = await this.opts.describeApp?.().catch(() => undefined);
        if (inst) {
          status.permissions = githubAppPermissions(inst.permissions, ['git']);
          status.app_events = githubAppEvents(inst.events ?? []);
        }
      } else {
        const me = await this.request<{ login?: string }>('GET', '/user');
        if (!me.body?.login) throw new GitProviderError('unavailable', 'GitHub did not name the token user');
        this.identity = Promise.resolve(me.body.login);
        status.permissions_note = tokenPermissionsNote(scopesOf(me.headers));
      }
      // GitHub Enterprise Server reports its version in /meta; github.com has none.
      const meta = await this.request<{ installed_version?: string }>('GET', '/meta', { allow: [404] });
      if (meta.body?.installed_version) status.version = meta.body.installed_version;
      status.owner = (await this.owner()).login;
      status.degraded = [...GITHUB_DEGRADED];
      status.ok = true;
    } catch (err) {
      status.error = err instanceof Error ? err.message : String(err);
      this.ownerInfo = undefined;
    }
    return status;
  }

  async gitCredential(): Promise<{ username: string; password: string } | null> {
    const token = await this.opts.token();
    if (!token) return null;
    return { username: await this.tokenUser(), password: token };
  }

  /** An App's installation token lives an hour (VM-1355); a personal token does not expire within a session. */
  gitCredentialExpires(): boolean {
    return this.isApp();
  }

  async createRepo(input: CreateRepoInput): Promise<RemoteRepo> {
    const owner = await this.owner();
    if (!owner.isOrg && this.isApp()) {
      throw new GitProviderError(
        'unauthorized',
        `a GitHub App creates repos only in an organisation; ${owner.login} is a user (create the repo there yourself)`,
        403,
      );
    }
    const me = await this.tokenUser();
    if (!owner.isOrg && owner.login.toLowerCase() !== me.toLowerCase()) {
      throw new GitProviderError(
        'unauthorized',
        `GitHub creates repos only for the token user (${me}) or an organisation; ${owner.login} is another user`,
        403,
      );
    }
    const path = owner.isOrg ? `/orgs/${enc(owner.login)}/repos` : '/user/repos';
    const res = await this.request<GhRepo>('POST', path, {
      body: {
        name: input.name,
        description: input.description ?? '',
        private: input.private ?? true,
        auto_init: input.autoInit ?? false,
      },
      allow: [422],
    });
    if (res.status === 422) {
      const msg = serverMessage(res.body);
      if (/already exists/i.test(msg)) {
        throw new GitProviderError('exists', `repo ${owner.login}/${input.name} already exists`, 409);
      }
      throw new GitProviderError('invalid', `GitHub rejected the repo${msg}`, 422);
    }
    const repo = res.body as GhRepo;
    // GitHub names the first branch after the account's default; an auto-initialised repo is renamed to the wish.
    const want = input.defaultBranch ?? 'main';
    if (input.autoInit && repo.default_branch && repo.default_branch !== want) {
      await this.request(
        'POST',
        `/repos/${enc(owner.login)}/${enc(input.name)}/branches/${enc(repo.default_branch)}/rename`,
        {
          body: { new_name: want },
        },
      );
      repo.default_branch = want;
    }
    return toRemote(repo, !input.autoInit);
  }

  async getRepo(name: string): Promise<RemoteRepo | null> {
    return this.readRepo(name);
  }

  async resolveRepo(name: string): Promise<RemoteRepo | null> {
    return this.readRepo(name, true);
  }

  private async readRepo(name: string, follow = false): Promise<RemoteRepo | null> {
    const res = await this.request<GhRepo>('GET', await this.repoPath(name), { allow: [404], follow });
    return res.status === 404 || !res.body ? null : toRemote(res.body);
  }

  async repoSettings(name: string): Promise<RepoSettingState[] | null> {
    const res = await this.request<Record<string, unknown>>('GET', await this.repoPath(name), { allow: [404] });
    return res.status === 404 || !res.body ? null : githubSettings(res.body);
  }

  async changeRepoSettings(name: string, changes: RepoSettings): Promise<RepoSettingFailure[]> {
    const repo = await this.repoPath(name);
    return changeGithubSettings(changes, {
      patch: async (body) => (await this.request<Record<string, unknown>>('PATCH', repo, { body })).body ?? {},
      topics: async (names) =>
        (await this.request<{ names?: string[] }>('PUT', `${repo}/topics`, { body: { names } })).body?.names ?? names,
    });
  }

  async deleteRepo(name: string): Promise<boolean> {
    const res = await this.request('DELETE', await this.repoPath(name), { allow: [404] });
    return res.status !== 404;
  }

  async seedFiles(input: SeedInput): Promise<void> {
    await this.commit(input, false);
  }

  async commitFiles(input: CommitFilesInput): Promise<CommitFilesResult> {
    return this.commit(input, true);
  }

  /**
   * One file of a branch (contents API; task VM-1361 for the release pipeline's version, also config as code);
   * null when the repo, the branch or the file is missing, or the path is a directory.
   */
  async readFile(input: ReadFileInput): Promise<RepoFile | null> {
    const repo = await this.repoPath(input.repo);
    const branch = input.branch ?? 'main';
    const r = await this.request<{ type?: string; content?: string; encoding?: string; sha?: string }>(
      'GET',
      `${repo}/contents/${encPath(input.path.replace(/^\/+/, ''))}?ref=${enc(branch)}`,
      { allow: [404] },
    );
    const f = r.body;
    if (r.status !== 200 || !f || Array.isArray(f) || f.type !== 'file' || !f.sha) return null;
    // Files over 1 MB come without content (encoding "none"): read the blob instead.
    if (f.encoding !== 'base64') {
      const blob = await this.request<{ content?: string }>('GET', `${repo}/git/blobs/${f.sha}`);
      return { content: Buffer.from(blob.body?.content ?? '', 'base64').toString('utf8'), sha: f.sha };
    }
    return { content: Buffer.from(f.content ?? '', 'base64').toString('utf8'), sha: f.sha };
  }

  /**
   * One commit with the files through the Git Data API (blobs, tree, commit, ref). An empty repo has no history the
   * Git Data API could build on: the first file goes in through the contents API (which creates the default branch),
   * then the commit with every file replaces it as a root commit, so the repo starts with exactly one commit.
   */
  private async commit(input: CommitFilesInput, skipUnchanged: boolean): Promise<CommitFilesResult> {
    const repo = await this.repoPath(input.repo);
    const branch = input.branch ?? 'main';
    const identity = input.author ?? DEFAULT_AUTHOR;
    const info = await this.request<GhRepo>('GET', repo, { allow: [404] });
    if (info.status === 404) throw new GitProviderError('not_found', `repo ${input.repo} not found`, 404);
    const heads = await this.request<unknown[]>('GET', `${repo}/branches?per_page=1`, { allow: [409] });
    const empty = heads.status === 409 || (heads.body ?? []).length === 0;
    let files: SeedFile[] = input.files;
    if (empty) {
      if (files.length === 0) return { commit: null, changed: [] };
      const first = files[0]!;
      const created = await this.request<{ commit?: { sha?: string } }>(
        'PUT',
        `${repo}/contents/${encPath(first.path)}`,
        {
          body: {
            message: input.message,
            content: Buffer.from(first.content, 'utf8').toString('base64'),
            author: identity,
            committer: identity,
          },
        },
      );
      const after = await this.request<GhRepo>('GET', repo);
      const made = after.body?.default_branch ?? branch;
      let sha = await this.writeCommit(repo, files, input.message, identity, null);
      if (made === branch) {
        const moved = await this.request('PATCH', `${repo}/git/refs/heads/${encPath(branch)}`, {
          body: { sha, force: true },
          allow: [422],
        });
        // A ruleset already forbids force pushes there: the other files follow in a second commit instead.
        const firstSha = created.body?.commit?.sha;
        if (moved.status === 422 && firstSha) {
          sha = firstSha;
          if (files.length > 1) {
            sha = await this.writeCommit(repo, files.slice(1), input.message, identity, firstSha);
            await this.request('PATCH', `${repo}/git/refs/heads/${encPath(branch)}`, { body: { sha, force: false } });
          }
        } else if (moved.status === 422) {
          throw new GitProviderError(
            'invalid',
            `GitHub refused to seed ${input.repo}${serverMessage(moved.body)}`,
            422,
          );
        }
      } else {
        await this.request('POST', `${repo}/git/refs`, { body: { ref: `refs/heads/${branch}`, sha } });
        await this.request('PATCH', repo, { body: { default_branch: branch } });
        await this.request('DELETE', `${repo}/git/refs/heads/${encPath(made)}`, { allow: [404, 422] });
      }
      return { commit: sha, changed: files.map((f) => f.path) };
    }
    const ref = await this.request<{ object?: { sha?: string } }>('GET', `${repo}/git/ref/heads/${encPath(branch)}`, {
      allow: [404],
    });
    const parent = ref.status === 404 ? undefined : ref.body?.object?.sha;
    if (!parent) throw new GitProviderError('not_found', `branch ${branch} not found in ${input.repo}`, 404);
    if (skipUnchanged) {
      const changed: SeedFile[] = [];
      for (const f of files) {
        const cur = await this.request<{ type?: string; sha?: string }>(
          'GET',
          `${repo}/contents/${encPath(f.path)}?ref=${enc(branch)}`,
          { allow: [404] },
        );
        if (cur.status === 200 && cur.body?.type === 'file' && cur.body.sha === blobSha(f.content)) continue;
        changed.push(f);
      }
      files = changed;
      if (files.length === 0) return { commit: null, changed: [] };
    }
    const sha = await this.writeCommit(repo, files, input.message, identity, parent);
    await this.request('PATCH', `${repo}/git/refs/heads/${encPath(branch)}`, { body: { sha, force: false } });
    return { commit: sha, changed: files.map((f) => f.path) };
  }

  /** Blobs + tree (+ the parent's tree) + commit; returns the commit sha (no ref moved). */
  private async writeCommit(
    repo: string,
    files: readonly SeedFile[],
    message: string,
    identity: { name: string; email: string },
    parent: string | null,
  ): Promise<string> {
    let baseTree: string | undefined;
    if (parent) {
      const c = await this.request<{ tree?: { sha?: string } }>('GET', `${repo}/git/commits/${parent}`);
      baseTree = c.body?.tree?.sha;
    }
    const tree = await this.request<{ sha: string }>('POST', `${repo}/git/trees`, {
      body: {
        ...(baseTree ? { base_tree: baseTree } : {}),
        // Inline `content` creates the blobs (utf-8 text, which is what the master writes).
        tree: files.map((f) => ({ path: f.path, mode: '100644', type: 'blob', content: f.content })),
      },
    });
    const commit = await this.request<{ sha: string }>('POST', `${repo}/git/commits`, {
      body: {
        message,
        tree: tree.body!.sha,
        parents: parent ? [parent] : [],
        author: identity,
        committer: identity,
      },
    });
    return commit.body!.sha;
  }

  issueScopedToken(): Promise<ScopedToken> {
    return Promise.reject(
      new GitProviderError(
        'unauthorized',
        'GitHub mints no per-run tokens from a personal access token; nodes push with the provider token',
        403,
      ),
    );
  }

  /** Nothing to revoke: no per-run tokens are minted. */
  revokeScopedTokens(): Promise<void> {
    return Promise.resolve();
  }

  revokePrincipal(): Promise<boolean> {
    return Promise.resolve(false);
  }

  /**
   * One repository ruleset (`VibeMachine protected branches`) on the listed branches: no deletion, no force push. It
   * applies before a branch exists. Runs never hold a GitHub credential (no per-run tokens), so only the master and
   * the run's node — both with the provider token — push at all. Created or updated in place.
   */
  async protectBranches(input: ProtectBranchesInput): Promise<void> {
    const repo = await this.repoPath(input.repo);
    const sets = await this.request<{ id: number; name: string; source_type?: string }[]>(
      'GET',
      `${repo}/rulesets?per_page=100&includes_parents=false`,
    );
    const existing = (sets.body ?? []).find((s) => s.name === RULESET_NAME);
    let include = [...new Set(input.branches)].map((b) => `refs/heads/${b}`);
    if (existing) {
      const cur = await this.request<{ conditions?: { ref_name?: { include?: string[] } } }>(
        'GET',
        `${repo}/rulesets/${existing.id}`,
      );
      include = [...new Set([...(cur.body?.conditions?.ref_name?.include ?? []), ...include])];
    }
    const body = {
      name: RULESET_NAME,
      target: 'branch',
      enforcement: 'active',
      conditions: { ref_name: { include, exclude: [] } },
      rules: [{ type: 'deletion' }, { type: 'non_fast_forward' }],
    };
    if (existing) await this.request('PUT', `${repo}/rulesets/${existing.id}`, { body });
    else await this.request('POST', `${repo}/rulesets`, { body });
  }

  /**
   * Post-run merge on the server: fast-forward (`base` is an ancestor of `head`: the ref moves, no force), else a
   * merge commit through the merges API. A conflict changes nothing and lists the files `head` changes. The merges API
   * answers 409 for both a conflict ("Merge conflict") and a branch rule that forbids the merge (VM-2250): its text tells.
   */
  async mergeBranch(input: MergeBranchInput): Promise<MergeBranchResult> {
    const repo = await this.repoPath(input.repo);
    const tip = await this.branchHead(input.repo, input.head);
    if (tip === null) return { status: 'missing', message: `branch ${input.head} not found in ${input.repo}` };
    // VM-1405: a given commit of `head` (what a gate tested) instead of its tip; the ref moves and merges use the sha.
    const headSha = input.sha ? await this.commitSha(input.repo, input.sha) : tip;
    if (headSha === null) return { status: 'missing', message: `commit ${input.sha} not found in ${input.repo}` };
    // VM-1788: only a commit of `head` (its tip or an ancestor: the tip is ahead of it), never one of another branch.
    if (headSha !== tip) {
      const onHead = await this.compare(repo, headSha, tip);
      if (onHead?.status !== 'ahead' && onHead?.status !== 'identical')
        return { status: 'missing', message: notOnHead(input.sha!, input.head, input.repo) };
    }
    const headRef = input.sha ? headSha : input.head;
    const baseSha = await this.branchHead(input.repo, input.base);
    const drop = () =>
      mergeCleanup(input.deleteHead === true && (() => this.deleteMerged(repo, input.head, input.base)));
    if (baseSha === null) {
      await this.request('POST', `${repo}/git/refs`, { body: { ref: `refs/heads/${input.base}`, sha: headSha } });
      return { status: 'fast_forward', sha: headSha, ...(await drop()) };
    }
    if (baseSha === headSha) return { status: 'up_to_date' };
    const cmp = await this.compare(repo, input.base, headRef);
    if (cmp?.status === 'identical' || cmp?.status === 'behind') return { status: 'up_to_date' };
    // The merges API always writes a merge commit: `noFastForward` (VM-1359) only skips the ref move.
    if (cmp?.status === 'ahead' && !input.noFastForward) {
      const ff = await this.request('PATCH', `${repo}/git/refs/heads/${encPath(input.base)}`, {
        body: { sha: headSha, force: false },
        allow: [422],
      });
      if (ff.status < 300) {
        return { status: 'fast_forward', sha: headSha, ...(await drop()) };
      }
      // `base` moved since the compare: a merge commit then.
    }
    const merged = await this.request<{ sha?: string }>('POST', `${repo}/merges`, {
      body: { base: input.base, head: headRef, commit_message: input.title },
      allow: [204, 409],
    });
    if (merged.status === 204) return { status: 'up_to_date' };
    if (merged.status === 409) {
      const said = serverMessage(merged.body);
      if (said && !/merge conflict/i.test(said)) {
        return { status: 'refused', message: `GitHub refused to merge ${input.head} into ${input.base} (409)${said}` };
      }
      const files = (await this.compare(repo, input.base, headRef))?.files ?? [];
      return { status: 'conflict', files };
    }
    return { status: 'merged', sha: merged.body?.sha ?? null, ...(await drop()) };
  }

  async deleteMergedBranch(input: DeleteMergedBranchInput): Promise<DeleteMergedBranchResult> {
    const repo = await this.repoPath(input.repo);
    if ((await this.branchHead(input.repo, input.base)) === null) return 'missing';
    if ((await this.branchHead(input.repo, input.branch)) === null) return 'missing';
    const cmp = await this.compare(repo, input.base, input.branch);
    if (!cmp) return 'missing';
    if (cmp.aheadBy > 0) return 'not_merged';
    return (await this.deleteMerged(repo, input.branch, input.base)) ? 'deleted' : 'missing';
  }

  private deleteMerged(repo: string, head: string, base: string): Promise<boolean> {
    return deleteMergedHead(head, base, {
      defaultBranch: async () => (await this.request<GhRepo>('GET', repo)).body?.default_branch,
      setDefaultBranch: (branch) => this.request('PATCH', repo, { body: { default_branch: branch } }),
      remove: async () => {
        const del = await this.request('DELETE', `${repo}/git/refs/heads/${encPath(head)}`, { allow: [404, 422] });
        if (del.status === 404) return false;
        if (del.status !== 422) return true;
        // 422 is both "Reference does not exist" and a rule that keeps the branch.
        const said = serverMessage(del.body);
        if (/does not exist/i.test(said)) return false;
        throw new GitProviderError('invalid', `GitHub refused to delete ${head}${said}`, 422);
      },
    });
  }

  async openPullRequest(input: OpenPullRequestInput): Promise<PullRequestInfo> {
    const repo = await this.repoPath(input.repo);
    const created = await this.request<GhPull>('POST', `${repo}/pulls`, {
      body: { head: input.head, base: input.base, title: input.title, body: input.body },
      allow: [422],
    });
    if (created.status < 300) return toPull(created.body!);
    const owner = await this.owner();
    const open = await this.request<GhPull[]>(
      'GET',
      `${repo}/pulls?state=open&head=${enc(`${owner.login}:${input.head}`)}&base=${enc(input.base)}&per_page=100`,
    );
    // `head` names the owner only, who may have more than one repo of the network: the repo's own branch (VM-2413).
    const found = (open.body ?? []).find(
      (p) => !!p.head?.repo?.full_name && p.head.repo.full_name === p.base?.repo?.full_name,
    );
    if (!found)
      throw new GitProviderError('invalid', `GitHub refused the pull request${serverMessage(created.body)}`, 422);
    const updated = await this.request<GhPull>('PATCH', `${repo}/pulls/${found.number}`, {
      body: { title: input.title, body: input.body },
    });
    return toPull(updated.body!);
  }

  async getPullRequest(name: string, number: number): Promise<PullRequestInfo | null> {
    const repo = await this.repoPath(name);
    const r = await this.request<GhPull>('GET', `${repo}/pulls/${number}`, { allow: [404] });
    return r.status === 404 || !r.body
      ? null
      : { ...toPull(r.body), body: r.body.body ?? '', ...(r.body.head?.sha ? { headSha: r.body.head.sha } : {}) };
  }

  /**
   * Conversation comments (`kind: comment`) and, for pull requests, submitted reviews (`kind: review`, review ids).
   * GitHub numbers inline review comments in a sequence of their own, so they are folded into their review's entry
   * (one inline comment without a review body keeps its file as `path`).
   */
  async listComments(name: string, number: number, opts: { pullRequest?: boolean } = {}): Promise<ProviderComment[]> {
    const repo = await this.repoPath(name);
    const out: ProviderComment[] = [];
    for (const c of await this.pages<GhComment>(`${repo}/issues/${number}/comments`)) {
      out.push({
        id: c.id,
        kind: 'comment',
        author: c.user?.login ?? '',
        body: c.body ?? '',
        path: null,
        state: null,
        url: c.html_url ?? null,
        createdAt: c.created_at ?? '',
      });
    }
    if (opts.pullRequest) {
      const inline = new Map<number, GhComment[]>();
      for (const c of await this.pages<GhComment>(`${repo}/pulls/${number}/comments`)) {
        const id = c.pull_request_review_id;
        if (!id) continue;
        inline.set(id, [...(inline.get(id) ?? []), c]);
      }
      for (const r of await this.pages<GhReview>(`${repo}/pulls/${number}/reviews`)) {
        if (!r.state || r.state === 'PENDING' || r.state === 'DISMISSED') continue;
        const mine = inline.get(r.id) ?? [];
        const text = r.body?.trim() ?? '';
        if (!text && mine.length === 0 && r.state !== 'CHANGES_REQUESTED') continue;
        const single = !text && mine.length === 1 ? mine[0]! : undefined;
        const body = single
          ? (single.body ?? '')
          : [text, ...mine.map((c) => `- \`${c.path ?? ''}\`: ${(c.body ?? '').trim()}`)].filter(Boolean).join('\n');
        out.push({
          id: r.id,
          kind: 'review',
          author: r.user?.login ?? '',
          body,
          path: single?.path ?? null,
          state: REVIEW_STATE[r.state] ?? r.state,
          url: r.html_url ?? null,
          createdAt: r.submitted_at ?? '',
        });
      }
    }
    return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id - b.id);
  }

  /** One page of pull requests, newest first (`closed` includes merged ones). */
  async listPullRequests(name: string, opts: ListPullRequestsOptions = {}): Promise<PullRequestInfo[]> {
    const repo = await this.repoPath(name);
    const limit = pullListLimit(opts.limit);
    const page = Math.max(1, Math.floor(opts.page ?? 1));
    const r = await this.request<GhPull[]>(
      'GET',
      `${repo}/pulls?state=${opts.state ?? 'open'}&sort=created&direction=desc&per_page=${limit}&page=${page}`,
    );
    return (r.body ?? []).map(toPull).slice(0, limit);
  }

  async listIssues(name: string, opts: ListIssuesOptions = {}): Promise<ProviderIssue[]> {
    const repo = await this.repoPath(name);
    const since = opts.since ? `&since=${enc(opts.since)}` : '';
    const path = `${repo}/issues?state=${opts.state ?? 'all'}&sort=updated&direction=desc${since}`;
    // Pull requests are among them and do not count.
    const issues = await this.pages<GhIssue>(
      path,
      (found) => !!opts.max && found.filter((i) => !i.pull_request).length >= opts.max,
    );
    return issues.filter((i) => !i.pull_request).map(toIssue);
  }

  async getIssue(name: string, number: number): Promise<ProviderIssue | null> {
    const repo = await this.repoPath(name);
    const r = await this.request<GhIssue>('GET', `${repo}/issues/${number}`, { allow: [404, 410] });
    return r.status >= 400 || !r.body || r.body.pull_request ? null : toIssue(r.body);
  }

  /**
   * An issue author's trust and merged pull requests (task VM-1226): the owner by name; a collaborator (org members
   * with access are collaborators too) by `GET /repos/{repo}/collaborators/{login}` (204/404; needs push access, a
   * 403 counts as unknown, except the rate limit's: that one throws, asking again later answers); merged pull requests by one search (`total_count`, search API: 30 calls a minute).
   */
  async issueAuthor(name: string, login: string): Promise<IssueAuthorInfo> {
    const owner = await this.owner();
    const repo = await this.repoPath(name);
    const q = `repo:${owner.login}/${name} type:pr is:merged author:${login}`;
    const search = await this.request<{ total_count?: number }>('GET', `/search/issues?q=${enc(q)}&per_page=1`, {
      allow: [403, 422],
    });
    const merged = search.status < 400 && typeof search.body?.total_count === 'number' ? search.body.total_count : null;
    if (login.toLowerCase() === owner.login.toLowerCase()) return { trust: 'owner', merged_prs: merged };
    const collab = await this.request('GET', `${repo}/collaborators/${enc(login)}`, { allow: [403, 404] });
    if (collab.status === 204) return { trust: 'collaborator', merged_prs: merged };
    if (collab.status === 403 && rateLimited(collab)) {
      throw new GitProviderError('unavailable', `GitHub rate limit reached (collaborators of ${name})`, 403);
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
   * The repo's webhook to the master (task VM-781): one `web` hook per URL, JSON, signed with the secret
   * (`X-Hub-Signature-256`); an existing hook with the same URL is updated (events, secret, active).
   */
  async ensureWebhook(input: EnsureWebhookInput): Promise<{ status: 'created' | 'updated'; events: string[] }> {
    const repo = await this.repoPath(input.repo);
    const hooks = await this.pages<{ id: number; config?: { url?: string } }>(`${repo}/hooks`);
    const existing = hooks.find((h) => h.config?.url === input.url);
    const body = {
      ...(existing ? {} : { name: 'web' }),
      active: true,
      events: input.events,
      config: { url: input.url, content_type: 'json', secret: input.secret, insecure_ssl: '0' },
    };
    const r = existing
      ? await this.request('PATCH', `${repo}/hooks/${existing.id}`, { body, allow: [422] })
      : await this.request('POST', `${repo}/hooks`, { body, allow: [422] });
    if (r.status >= 300)
      throw new GitProviderError('invalid', `GitHub refused the webhook${serverMessage(r.body)}`, 422);
    return { status: existing ? 'updated' : 'created', events: [...input.events] };
  }

  /** GitHub's `ping` to the hook with this URL (VM-2195). */
  async pingWebhook(input: { repo: string; url: string }): Promise<boolean> {
    const repo = await this.repoPath(input.repo);
    const hooks = await this.pages<{ id: number; config?: { url?: string } }>(`${repo}/hooks`);
    const hook = hooks.find((h) => h.config?.url === input.url);
    if (!hook) return false;
    await this.request('POST', `${repo}/hooks/${hook.id}/pings`);
    return true;
  }

  async branchHead(name: string, branch: string): Promise<string | null> {
    const repo = await this.repoPath(name);
    const r = await this.request<{ object?: { sha?: string } }>('GET', `${repo}/git/ref/heads/${encPath(branch)}`, {
      allow: [404, 409],
    });
    return r.status === 200 ? (r.body?.object?.sha ?? null) : null;
  }

  /**
   * Branch protection of a branch (VM-2184): the branch answer's `protected` (classic protection and rulesets). Who
   * may still push (bypass lists, admins when not enforced) needs the administration permission, so `canPush` is
   * null for a protected branch; null when the branch does not exist.
   */
  async branchPushAccess(name: string, branch: string): Promise<BranchPushAccess | null> {
    const repo = await this.repoPath(name);
    const r = await this.request<{ protected?: boolean }>('GET', `${repo}/branches/${encPath(branch)}`, {
      allow: [404],
    });
    if (r.status === 404 || !r.body) return null;
    return r.body.protected === true ? { protected: true, canPush: null } : { protected: false, canPush: true };
  }

  /**
   * The CI checks of a branch head (task VM-1356): its check runs (GitHub Actions jobs and other apps, the latest run
   * of each) and its commit statuses (the newest per context). A token that may read neither is reported as forbidden;
   * one list alone still counts, as the poll only files the failures it sees.
   */
  async branchChecks(name: string, branch: string): Promise<BranchChecks | null> {
    const sha = await this.branchHead(name, branch);
    return sha ? this.checksOf(name, sha, branch, { partial: true }) : null;
  }

  /**
   * Completed GitHub Actions workflow runs (VM-1421: `ci:<workflow>` follow-ups without a webhook), newest first: on
   * `branch` when given, completed at or after `since`; failing ones with their failed jobs (one more call each).
   * GitHub sorts by creation, so a long run ends behind younger ones: all pages of runs created since a day before
   * `since` are read (VM-2394), of one workflow when its file is named. `run` reads that run alone.
   */
  async workflowRuns(name: string, opts: WorkflowRunsQuery = {}): Promise<WorkflowRunInfo[]> {
    const repo = await this.repoPath(name);
    const since = opts.since && !opts.run ? Date.parse(opts.since) : -Infinity;
    const out: WorkflowRunInfo[] = [];
    for (const r of opts.run ? await this.runById(repo, opts.run) : await this.completedRuns(repo, opts)) {
      const completed = r.updated_at ?? r.run_started_at ?? r.created_at ?? '';
      if (!r.conclusion || !completed || Date.parse(completed) < since) continue;
      const run = {
        id: String(r.id),
        ...(typeof r.run_attempt === 'number' ? { attempt: r.run_attempt } : {}),
        event: r.event ?? '',
        ...workflowOrigin(
          r.head_repository?.full_name,
          r.repository?.full_name || decodeURIComponent(repo.slice('/repos/'.length)),
        ),
        name: r.name ?? r.display_title ?? 'workflow',
        ...(workflowFileOf(r.path) ? { file: workflowFileOf(r.path) } : {}),
        branch: r.head_branch ?? '',
        sha: r.head_sha ?? '',
        conclusion: r.conclusion,
        url: r.html_url ?? '',
        completed_at: completed,
      };
      if (opts.wanted && !opts.wanted(run)) continue;
      out.push({ ...run, failed_jobs: r.conclusion === 'failure' ? await this.failedJobs(repo, run.id) : [] });
    }
    return out;
  }

  private async runById(repo: string, id: string): Promise<GhWorkflowRun[]> {
    const res = await this.request<GhWorkflowRun>('GET', `${repo}/actions/runs/${enc(id)}`, { allow: [403, 404] });
    if (res.status === 403) throw actionsDenied('read the Actions run', 'read');
    return res.status === 404 || !res.body ? [] : [res.body];
  }

  /** The completed runs of the time window, all pages up to {@link WORKFLOW_RUN_PAGES}, each run once. */
  private async completedRuns(repo: string, opts: WorkflowRunsQuery): Promise<GhWorkflowRun[]> {
    const q = new URLSearchParams({ status: 'completed', per_page: '100' });
    if (opts.branch) q.set('branch', opts.branch);
    // A nightly that started before `since` and finished after it still counts: all pages a day further back are read.
    // A rerun keeps its run's creation time (VM-2469): older runs count too, as far as those pages hold them.
    const since = opts.since ? Date.parse(opts.since) : 0;
    if (opts.since) q.set('created', `>=${new Date(since - RERUN_DAYS * 86_400_000).toISOString()}`);
    let base = opts.workflow
      ? `${repo}/actions/workflows/${enc(workflowFile(opts.workflow))}/runs`
      : `${repo}/actions/runs`;
    // By id: a run that completes while the pages are read moves others to the next page.
    const runs = new Map<number, GhWorkflowRun>();
    for (let page = 1; page <= WORKFLOW_RUN_PAGES; page++) {
      if (page > 1) q.set('page', String(page));
      const read = () =>
        this.request<{ workflow_runs?: GhWorkflowRun[] }>('GET', `${base}?${q}`, { allow: [403, 404] });
      let res = await read();
      if (res.status === 404 && opts.workflow && page === 1) {
        // Not a file of this repo as written (another case, a workflow whose name looks like a file): all runs.
        base = `${repo}/actions/runs`;
        res = await read();
      }
      if (res.status === 403) {
        throw new GitProviderError(
          'unauthorized',
          'GitHub refused to list the Actions runs: the token needs Actions read access',
          403,
        );
      }
      const list = res.body?.workflow_runs ?? [];
      for (const r of list) runs.set(r.id, r);
      // Without a time window the newest page is enough.
      if (list.length < 100 || !opts.since) break;
      if (Date.parse(list.at(-1)!.created_at ?? '') < since - 86_400_000) break;
    }
    return [...runs.values()];
  }

  /** CI runs in any state (VM-1470: `vibem ci ls`), newest first; of one workflow and branch when given. */
  async ciRuns(
    name: string,
    opts: { workflow?: string; branch?: string; sha?: string; limit?: number; page?: number } = {},
  ): Promise<CiRunInfo[]> {
    const repo = await this.repoPath(name);
    const limit = Math.min(Math.max(Math.trunc(opts.limit ?? 20), 1), 100);
    const q = new URLSearchParams({ per_page: String(limit) });
    if (opts.branch) q.set('branch', opts.branch);
    if (opts.sha) q.set('head_sha', opts.sha);
    if (opts.page && opts.page > 1) q.set('page', String(Math.trunc(opts.page)));
    const base = opts.workflow
      ? `${repo}/actions/workflows/${enc(workflowFile(opts.workflow))}/runs`
      : `${repo}/actions/runs`;
    const res = await this.request<{ workflow_runs?: GhWorkflowRun[] }>('GET', `${base}?${q}`, {
      allow: [403, 404],
    });
    if (res.status === 403) throw actionsDenied('list the Actions runs', 'read');
    if (res.status === 404) {
      if (opts.workflow) {
        throw new GitProviderError('not_found', `GitHub: workflow ${opts.workflow} not found in ${name}`, 404);
      }
      throw new GitProviderError('not_found', `GitHub: repo ${name} not found`, 404);
    }
    return (res.body?.workflow_runs ?? []).slice(0, limit).map((r) => ciRunOf(r));
  }

  /** One CI run with its failed jobs when it failed (VM-1470: `vibem ci wait`); null when GitHub does not know it. */
  async ciRun(name: string, id: string): Promise<CiRunInfo | null> {
    const repo = await this.repoPath(name);
    const res = await this.request<GhWorkflowRun>('GET', `${repo}/actions/runs/${enc(id)}`, { allow: [403, 404] });
    if (res.status === 403) throw actionsDenied('read the Actions run', 'read');
    if (res.status === 404 || !res.body) return null;
    const failed = res.body.conclusion === 'failure' || res.body.conclusion === 'timed_out';
    return ciRunOf(res.body, failed ? await this.failedJobs(repo, id) : []);
  }

  /** The jobs of a run's latest attempt with the first failed step of each (VM-1382). */
  async ciJobs(name: string, runId: string): Promise<CiJobInfo[]> {
    const repo = await this.repoPath(name);
    const res = await this.request<{ jobs?: GhJob[] }>(
      'GET',
      `${repo}/actions/runs/${enc(runId)}/jobs?filter=latest&per_page=100`,
      { allow: [403, 404] },
    );
    if (res.status === 403) throw actionsDenied('list the jobs of the Actions run', 'read');
    if (res.status === 404) return [];
    return (res.body?.jobs ?? []).map((j) => ({
      id: String(j.id),
      name: j.name ?? '',
      status: j.status ?? 'unknown',
      conclusion: j.status === 'completed' ? (j.conclusion ?? null) : null,
      url: j.html_url ?? '',
      started_at: j.started_at ?? null,
      completed_at: j.completed_at ?? null,
      failed_step:
        (j.steps ?? []).find((s) => s.conclusion === 'failure' || s.conclusion === 'timed_out')?.name ?? null,
    }));
  }

  /**
   * The repository rulesets (VM-1769), the organisation's that apply included, each read with its rules (at most
   * {@link RULESETS_MAX}); with `branch` only those that apply to it (GitHub's `rules/branches/<branch>` names them).
   */
  async rulesets(name: string, opts: { branch?: string } = {}): Promise<RepoRuleset[]> {
    const repo = await this.repoPath(name);
    const denied = () =>
      new GitProviderError(
        'unauthorized',
        "GitHub refused to read the repository rulesets: the GitHub App needs the repository permission 'Administration: " +
          "Read' (a personal token: the fine-grained permission Administration read, or the classic scope repo)",
        403,
      );
    const list = await this.request<GhRulesetSummary[]>('GET', `${repo}/rulesets?includes_parents=true&per_page=100`, {
      allow: [403, 404],
    });
    if (list.status === 403) throw denied();
    if (list.status === 404) return [];
    let ids = (list.body ?? []).map((r) => r.id);
    if (opts.branch) {
      const applied = await this.request<{ ruleset_id?: number }[]>(
        'GET',
        `${repo}/rules/branches/${encPath(opts.branch)}?per_page=100`,
        { allow: [403, 404] },
      );
      if (applied.status === 403) throw denied();
      const on = new Set((applied.body ?? []).map((r) => r.ruleset_id));
      ids = ids.filter((id) => on.has(id));
    }
    const out: RepoRuleset[] = [];
    for (const id of ids.slice(0, RULESETS_MAX)) {
      const r = await this.request<GhRuleset>('GET', `${repo}/rulesets/${id}?includes_parents=true`, {
        allow: [403, 404],
      });
      if (r.status === 403) throw denied();
      if (r.status === 200 && r.body) out.push(rulesetOf(r.body));
    }
    return out;
  }

  /** A check run's annotations (VM-1469): the `::error`/`::warning` lines of its steps, at most 50. */
  async checkAnnotations(name: string, checkRunId: string): Promise<CheckAnnotation[]> {
    const repo = await this.repoPath(name);
    const res = await this.request<GhAnnotation[]>(
      'GET',
      `${repo}/check-runs/${enc(checkRunId)}/annotations?per_page=50`,
      { allow: [403, 404] },
    );
    if (res.status === 403) {
      throw new GitProviderError(
        'unauthorized',
        "GitHub refused to read the check run's annotations: the GitHub App needs the repository permission 'Checks: Read'",
        403,
      );
    }
    if (res.status === 404 || !Array.isArray(res.body)) return [];
    return res.body.map((a) => ({
      level: a.annotation_level ?? 'notice',
      path: a.path ?? '',
      line: typeof a.start_line === 'number' ? a.start_line : null,
      title: a.title ?? '',
      message: a.message ?? '',
    }));
  }

  /**
   * A job's whole log (VM-1382): GitHub answers a redirect to a short-lived download URL, which is fetched without the
   * token (it must not leave GitHub's API). Null when there is none (a running job, an expired log); at most
   * {@link CI_LOG_MAX_BYTES} are kept, the end of the log.
   */
  async ciJobLog(name: string, jobId: string): Promise<string | null> {
    const repo = await this.repoPath(name);
    const res = await this.redirected(`${repo}/actions/jobs/${enc(jobId)}/logs`, 'read the job log', () =>
      AbortSignal.timeout(Math.max(this.timeoutMs, 60_000)),
    );
    if (!res) return null;
    const text = await res.text();
    return text.length > CI_LOG_MAX_BYTES ? text.slice(-CI_LOG_MAX_BYTES) : text;
  }

  /**
   * Reads content GitHub answers with a redirect to a short-lived download URL (job logs, artifacts), which is fetched
   * without the token: it must not leave GitHub's API. Null when there is none (any more).
   */
  private async redirected(where: string, what: string, signal: () => AbortSignal): Promise<Response | null> {
    const token = await this.token();
    const get = (url: string, headers: Record<string, string>) =>
      this.fetchFn(url, {
        method: 'GET',
        headers: { 'user-agent': 'VibeMachine', ...headers },
        redirect: 'manual',
        signal: signal(),
      });
    let res: Response;
    let storage = false;
    try {
      res = await get(`${this.api}${where}`, {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${token}`,
        'x-github-api-version': '2022-11-28',
      });
      const location = res.headers.get('location');
      if (res.status >= 300 && res.status < 400 && location) {
        await res.body?.cancel().catch(() => undefined);
        storage = true;
        res = await get(location, {});
      }
    } catch (err) {
      if (err instanceof GitProviderError) throw err;
      throw new GitProviderError(
        'unavailable',
        `GitHub: reading ${where} failed: ${fetchFailure(err, this.timeoutMs)}`,
      );
    }
    if (res.ok) return res;
    await res.body?.cancel().catch(() => undefined);
    if (res.status === 401 && !storage) this.opts.tokenRefused?.(token);
    if (res.status === 403 && !storage) throw actionsDenied(what, 'read');
    if (res.status === 404 || res.status === 410) return null;
    throw new GitProviderError('unavailable', `GitHub error on ${where} (${res.status})`, res.status);
  }

  /** The artifacts of a run (VM-3094), expired ones included; at most {@link ARTIFACT_PAGES} pages of 100. */
  async ciArtifacts(name: string, runId: string): Promise<CiArtifactInfo[]> {
    const repo = await this.repoPath(name);
    const out: CiArtifactInfo[] = [];
    for (let page = 1; page <= ARTIFACT_PAGES; page++) {
      const res = await this.request<{ artifacts?: GhArtifact[] }>(
        'GET',
        `${repo}/actions/runs/${enc(runId)}/artifacts?per_page=100${page > 1 ? `&page=${page}` : ''}`,
        { allow: [403, 404] },
      );
      if (res.status === 403 && rateLimited(res)) {
        throw new GitProviderError('unavailable', `GitHub rate limit reached (artifacts of CI run ${runId})`, 403);
      }
      if (res.status === 403) throw actionsDenied('list the artifacts of the Actions run', 'read');
      const list = res.body?.artifacts ?? [];
      for (const a of list) {
        out.push({
          id: String(a.id),
          name: a.name ?? '',
          size: a.size_in_bytes ?? 0,
          expired: a.expired === true,
          created_at: a.created_at ?? null,
          expires_at: a.expires_at ?? null,
        });
      }
      if (list.length < 100) break;
    }
    return out;
  }

  /** An artifact's zip as a stream (VM-3094); it fails when GitHub's storage sends nothing for a minute. */
  async ciArtifactZip(name: string, artifactId: string): Promise<AsyncIterable<Uint8Array> | null> {
    const repo = await this.repoPath(name);
    const where = `${repo}/actions/artifacts/${enc(artifactId)}/zip`;
    const idleMs = Math.max(this.timeoutMs, 60_000);
    const stop = new AbortController();
    const waiting = async <T>(step: () => Promise<T>): Promise<T> => {
      const timer = setTimeout(() => stop.abort(new DOMException('no data', 'TimeoutError')), idleMs);
      try {
        return await step();
      } finally {
        clearTimeout(timer);
      }
    };
    const res = await waiting(() => this.redirected(where, 'read the artifact', () => stop.signal));
    if (!res) return null;
    const reader = res.body?.getReader();
    return (async function* () {
      try {
        while (reader) {
          const { done, value } = await waiting(() => reader.read());
          if (done) return;
          yield value;
        }
      } catch (err) {
        // Never the download address: its signature opens the artifact to anyone.
        throw new GitProviderError('unavailable', `GitHub: reading ${where} failed: ${fetchFailure(err, idleMs)}`);
      } finally {
        stop.abort();
      }
    })();
  }

  /**
   * Starts a `workflow_dispatch` workflow on `ref` (VM-1470: `vibem ci run`). GitHub answers the run's id when asked
   * for it (`return_run_details`); an older server answers 204 without it, then the newest manual run of the workflow
   * on `ref` created since the call is looked up once (null when GitHub does not list it yet).
   */
  async dispatchWorkflow(
    name: string,
    input: { workflow: string; ref: string; inputs?: Record<string, string> },
  ): Promise<CiDispatchResult> {
    const repo = await this.repoPath(name);
    const wf = enc(workflowFile(input.workflow));
    const since = Date.now() - 60_000;
    const dispatch = (details: boolean) =>
      this.request<{ workflow_run_id?: number }>('POST', `${repo}/actions/workflows/${wf}/dispatches`, {
        body: { ref: input.ref, inputs: input.inputs ?? {}, ...(details ? { return_run_details: true } : {}) },
        allow: [403, 404, 422],
      });
    let res = await dispatch(true);
    // A GitHub Enterprise Server without run details refuses the unknown key: start it the old way.
    if (res.status === 422 && /return_run_details/.test(serverMessage(res.body))) res = await dispatch(false);
    if (res.status === 403) throw actionsDenied(`start ${input.workflow}`, 'write');
    if (res.status === 404) {
      throw new GitProviderError('not_found', `GitHub: workflow ${input.workflow} not found in ${name}`, 404);
    }
    if (res.status === 422) {
      throw new GitProviderError(
        'invalid',
        `GitHub refused to start ${input.workflow} on ${input.ref}${serverMessage(res.body)} (does the workflow have ` +
          'a workflow_dispatch trigger, does the ref exist, are the inputs declared?)',
        422,
      );
    }
    const runsUrl = `${this.url}/${repo.replace(/^\/repos\//, '')}/actions/workflows/${wf}`;
    let run: CiRunInfo | null;
    const id = res.body?.workflow_run_id;
    if (id) {
      // Started either way: a failed read must not look like a failed start.
      run = await this.ciRun(name, String(id)).catch(() => null);
    } else {
      const recent = await this.ciRuns(name, { workflow: input.workflow, branch: input.ref, limit: 5 }).catch(() => []);
      run = recent.find((r) => r.event === 'workflow_dispatch' && Date.parse(r.created_at) >= since) ?? null;
    }
    return { workflow: input.workflow, ref: input.ref, run, runs_url: runsUrl };
  }

  /** Runs a completed workflow run again, all jobs or the failed ones with what depends on them (VM-3073). */
  async rerunWorkflow(name: string, id: string, opts: { failed?: boolean } = {}): Promise<CiRunInfo | null> {
    const repo = await this.repoPath(name);
    const res = await this.request(
      'POST',
      `${repo}/actions/runs/${enc(id)}/${opts.failed ? 'rerun-failed-jobs' : 'rerun'}`,
      { allow: [403, 404, 409, 422] },
    );
    if (res.status === 404) throw new GitProviderError('not_found', `GitHub: CI run ${id} not found in ${name}`, 404);
    if (res.status === 403 && rateLimited(res)) {
      throw new GitProviderError('unavailable', `GitHub rate limit reached (rerun of CI run ${id})`, 403);
    }
    // 403 is also GitHub's answer for a run that is still going or too old: only a missing right names the permission.
    if (res.status === 403 && /not accessible|admin rights|permission/i.test(serverMessage(res.body))) {
      throw actionsDenied(`run CI run ${id} again`, 'write');
    }
    if (res.status >= 400) {
      throw new GitProviderError(
        'invalid',
        `GitHub refused to run CI run ${id} again${serverMessage(res.body)} (it must be completed and not too old)`,
        res.status,
      );
    }
    return this.ciRun(name, id);
  }

  /**
   * Cancels a workflow run (VM-3163), then force-cancels it: a plain cancel still runs `if: always()` steps. One of the
   * two accepted is enough (an older GitHub Enterprise Server has no force-cancel).
   */
  async cancelWorkflow(name: string, id: string): Promise<void> {
    const repo = await this.repoPath(name);
    const post = (action: string) =>
      this.request('POST', `${repo}/actions/runs/${enc(id)}/${action}`, { allow: [403, 404, 409, 422] });
    const res = await post('cancel');
    const forced = await post('force-cancel').catch(() => null);
    if (res.status < 300 || (forced && forced.status < 300)) return;
    if (res.status === 404) throw new GitProviderError('not_found', `GitHub: CI run ${id} not found in ${name}`, 404);
    if (res.status === 403 && rateLimited(res)) {
      throw new GitProviderError('unavailable', `GitHub rate limit reached (cancel of CI run ${id})`, 403);
    }
    if (res.status === 403) throw actionsDenied(`cancel CI run ${id}`, 'write');
    throw new GitProviderError(
      'invalid',
      `GitHub refused to cancel CI run ${id}${serverMessage(res.body)}`,
      res.status,
    );
  }

  /** The names of a workflow run's failed jobs (empty when GitHub does not list them). */
  async failedJobs(repoOrName: string, runId: string): Promise<string[]> {
    const repo = repoOrName.startsWith('/repos/') ? repoOrName : await this.repoPath(repoOrName);
    const jobs = await this.request<{ jobs?: { name?: string; conclusion?: string | null }[] }>(
      'GET',
      `${repo}/actions/runs/${enc(runId)}/jobs?filter=latest&per_page=100`,
      { allow: [403, 404] },
    );
    return (jobs.body?.jobs ?? [])
      .filter((j) => j.conclusion === 'failure' || j.conclusion === 'timed_out')
      .map((j) => j.name ?? '')
      .filter(Boolean);
  }

  /** The checks of the commit a branch, tag or sha names (task VM-1359); all of them or an error (VM-2463). */
  async commitChecks(
    name: string,
    ref: string,
    opts: { history?: boolean; partial?: boolean } = {},
  ): Promise<BranchChecks | null> {
    const sha = await this.commitSha(name, ref);
    return sha ? this.checksOf(name, sha, ref, opts) : null;
  }

  /** The newest commits of a branch, newest first (VM-1405: where `check_ci` searches for a green gate). */
  async recentCommits(name: string, ref: string, limit: number): Promise<string[] | null> {
    const repo = await this.repoPath(name);
    if ((await this.branchHead(name, ref)) === null) return null;
    const per = Math.max(1, Math.min(100, limit));
    const r = await this.request<{ sha?: string }[]>(
      'GET',
      `${repo}/commits?sha=${encodeURIComponent(ref)}&per_page=${per}`,
      {
        allow: [404, 409],
      },
    );
    if (r.status !== 200 || !Array.isArray(r.body)) return null;
    return r.body.map((c) => c.sha ?? '').filter(Boolean);
  }

  /** The commit a branch, tag or (short) sha names; null when none does. */
  private async commitSha(name: string, ref: string): Promise<string | null> {
    const repo = await this.repoPath(name);
    const r = await this.request<{ sha?: string }>('GET', `${repo}/commits/${encPath(ref)}`, {
      allow: [404, 409, 422],
    });
    return r.status === 200 ? (r.body?.sha ?? null) : null;
  }

  async tagSha(name: string, tag: string): Promise<string | null> {
    const repo = await this.repoPath(name);
    const r = await this.request<{ object?: { sha?: string; type?: string } }>(
      'GET',
      `${repo}/git/ref/tags/${encPath(tag)}`,
      { allow: [404, 409] },
    );
    if (r.status !== 200 || !r.body?.object?.sha) return null;
    if (r.body.object.type !== 'tag') return r.body.object.sha;
    // Annotated: the tag object names the commit.
    const t = await this.request<{ object?: { sha?: string } }>('GET', `${repo}/git/tags/${r.body.object.sha}`, {
      allow: [404],
    });
    return t.body?.object?.sha ?? null;
  }

  /**
   * The tags at a commit (VM-1846): every tag ref (at most 1000), lightweight ones by their commit, annotated ones (at
   * most {@link ANNOTATED_DEREF} of them, the newest names last) dereferenced; sorted by name.
   */
  async tagsAt(name: string, sha: string): Promise<string[]> {
    const repo = await this.repoPath(name);
    const refs = await this.pages<{ ref?: string; object?: { sha?: string; type?: string } }>(
      `${repo}/git/matching-refs/tags`,
    );
    const out: string[] = [];
    const annotated: { tag: string; object: string }[] = [];
    for (const r of refs) {
      const tag = r.ref?.replace(/^refs\/tags\//, '');
      if (!tag || !r.object?.sha) continue;
      if (r.object.type === 'tag') annotated.push({ tag, object: r.object.sha });
      else if (r.object.sha === sha) out.push(tag);
    }
    for (const a of annotated.slice(-ANNOTATED_DEREF)) {
      const t = await this.request<{ object?: { sha?: string } }>('GET', `${repo}/git/tags/${a.object}`, {
        allow: [404],
      });
      if (t.body?.object?.sha === sha) out.push(a.tag);
    }
    return out.sort();
  }

  /** The release of a tag (VM-3119). GitHub answers 404 for a draft too. */
  async releaseUrl(name: string, tag: string): Promise<string | null> {
    const repo = await this.repoPath(name);
    const r = await this.request<{ html_url?: string }>('GET', `${repo}/releases/tags/${encPath(tag)}`, {
      allow: [404],
    });
    return r.status === 200 ? (r.body?.html_url ?? null) : null;
  }

  /**
   * A tag (task VM-1359): a lightweight ref, or with `message` an annotated tag object first. An existing tag is never
   * moved; a ruleset that refuses the tag is an error with GitHub's message.
   */
  async createTag(input: CreateTagInput): Promise<CreateTagResult> {
    const repo = await this.repoPath(input.repo);
    const existing = await this.tagSha(input.repo, input.name);
    if (existing) return { status: 'exists', sha: existing };
    const sha = await this.commitSha(input.repo, input.ref);
    if (!sha) return { status: 'missing', message: `ref ${input.ref} not found in ${input.repo}` };
    let target = sha;
    if (input.message) {
      const identity = input.identity ?? DEFAULT_AUTHOR;
      const tag = await this.request<{ sha?: string }>('POST', `${repo}/git/tags`, {
        body: {
          tag: input.name,
          message: input.message,
          object: sha,
          type: 'commit',
          tagger: { name: identity.name, email: identity.email, date: new Date().toISOString() },
        },
      });
      if (!tag.body?.sha) throw new GitProviderError('unavailable', 'GitHub did not answer the tag object');
      target = tag.body.sha;
    }
    const ref = await this.request('POST', `${repo}/git/refs`, {
      body: { ref: `refs/tags/${input.name}`, sha: target },
      allow: [422],
    });
    if (ref.status === 422) {
      const now = await this.tagSha(input.repo, input.name);
      if (now) return { status: 'exists', sha: now };
      throw new GitProviderError('invalid', `GitHub refused the tag ${input.name}${serverMessage(ref.body)}`, 422);
    }
    return { status: 'created', sha };
  }

  /**
   * A commit's check runs and commit statuses. A list the token may not read is an error, because "no checks" reads as
   * green (VM-2463); with `partial` one readable list is enough.
   */
  private async checksOf(
    name: string,
    sha: string,
    ref: string,
    opts: { history?: boolean; partial?: boolean } = {},
  ): Promise<BranchChecks> {
    const { history = false, partial = false } = opts;
    const commit = `${await this.repoPath(name)}/commits/${sha}`;
    const readRuns = () =>
      this.checkPages<GhCheckRun>(
        `${commit}/check-runs?filter=${history ? 'all' : 'latest'}`,
        'check_runs',
        ref,
        partial,
      );
    let runs = await readRuns();
    // `latest` is per check suite, so per workflow run: a second run on the commit adds its checks (VM-3073).
    let unfinished: ProviderCheck[] = [];
    if (!history && !partial && !runs.refused && repeatedAcrossSuites(runs.items)) {
      const workflowRuns = await this.runsOfCommit(name, sha, ref);
      if (workflowRuns) {
        // Read again after the runs: the checks of a run listed as completed are final then.
        runs = await readRuns();
        ({ checks: runs.items, unfinished } = newestRunChecks(runs.items, workflowRuns));
      }
    }
    const statuses = await this.checkPages<GhStatus>(`${commit}/status?`, 'statuses', ref, partial);
    if (runs.refused === 403 && statuses.refused === 403) {
      throw new GitProviderError(
        'unauthorized',
        `GitHub refused to show the checks of ${ref}: the token needs Checks and Commit statuses read access ` +
          `(${NO_CHECKS_API})`,
        403,
      );
    }
    if (!partial && runs.refused) {
      throw new GitProviderError(
        'unauthorized',
        `GitHub refused to show the check runs of ${ref} (${runs.refused}): the GitHub App needs the repository ` +
          `permission 'Checks: Read' (a personal token: the classic scope repo; ${NO_CHECKS_API})`,
        runs.refused,
      );
    }
    if (!partial && statuses.refused) {
      throw new GitProviderError(
        'unauthorized',
        `GitHub refused to show the commit statuses of ${ref} (${statuses.refused}): the GitHub App needs the ` +
          "repository permission 'Commit statuses: Read' (a personal token: the fine-grained permission Commit " +
          'statuses read, or the classic scope repo)',
        statuses.refused,
      );
    }
    const checks: ProviderCheck[] = [
      // With `history` (VM-1563) each run says when it completed: the newest completed one of a name decides.
      ...runs.items.map((c) => {
        const check = toCheck(c);
        return history && c.completed_at ? { ...check, completed_at: c.completed_at } : check;
      }),
      ...unfinished,
      ...statuses.items.map(statusCheck),
    ];
    return { sha, checks };
  }

  /** The workflow runs on a commit; null when the token may not read Actions (then every check counts, VM-3073). */
  private async runsOfCommit(name: string, sha: string, ref: string): Promise<GhWorkflowRun[] | null> {
    const base = `${await this.repoPath(name)}/actions/runs?head_sha=${sha}&per_page=100`;
    const out: GhWorkflowRun[] = [];
    for (let page = 1; page <= WORKFLOW_RUN_PAGES; page++) {
      const r = await this.request<{ workflow_runs?: GhWorkflowRun[] }>('GET', `${base}&page=${page}`, {
        allow: [403, 404],
      });
      if (r.status === 403 && rateLimited(r)) {
        throw new GitProviderError('unavailable', `GitHub rate limit reached (workflow runs of ${ref})`, 403);
      }
      if (r.status !== 200) return null;
      const got = r.body?.workflow_runs ?? [];
      out.push(...got);
      if (got.length < 100) break;
    }
    return out;
  }

  /**
   * One of a commit's two check lists, all pages of it (`total_count` says how many there are); `refused` is the
   * status when the token may not read it. More than {@link CHECK_PAGES} pages are an error, unless `partial`.
   */
  private async checkPages<T>(
    path: string,
    key: 'check_runs' | 'statuses',
    ref: string,
    partial: boolean,
  ): Promise<{ items: T[]; refused?: number }> {
    const items: T[] = [];
    for (let page = 1; page <= CHECK_PAGES; page++) {
      const r = await this.request<{ total_count?: number } & Partial<Record<typeof key, T[]>>>(
        'GET',
        `${path}&per_page=100&page=${page}`,
        { allow: [403, 404] },
      );
      if (r.status === 403 && rateLimited(r)) {
        throw new GitProviderError('unavailable', `GitHub rate limit reached (checks of ${ref})`, 403);
      }
      if (r.status !== 200) return { items, refused: r.status };
      const got = r.body?.[key] ?? [];
      items.push(...got);
      const total = r.body?.total_count;
      if (!got.length || (total === undefined ? got.length < 100 : items.length >= total)) return { items };
    }
    if (partial) return { items };
    throw new GitProviderError(
      'unavailable',
      `${ref} has more than ${CHECK_PAGES * 100} ${key === 'statuses' ? 'commit statuses' : 'check runs'} on GitHub: not all of them were read`,
    );
  }

  /** `base...head`: GitHub's verdict (`ahead`, `behind`, `diverged`, `identical`), commits ahead and changed files. */
  private async compare(
    repo: string,
    base: string,
    head: string,
  ): Promise<{ status: string; aheadBy: number; files: string[] } | null> {
    const r = await this.request<{ status?: string; ahead_by?: number; files?: { filename: string }[] }>(
      'GET',
      `${repo}/compare/${encPath(base)}...${encPath(head)}?per_page=100`,
      { allow: [404] },
    );
    if (r.status === 404 || !r.body) return null;
    return {
      status: r.body.status ?? '',
      aheadBy: r.body.ahead_by ?? 0,
      files: (r.body.files ?? []).map((f) => f.filename),
    };
  }

  private async repoPath(name: string): Promise<string> {
    const owner = await this.owner();
    return `/repos/${enc(owner.login)}/${enc(name)}`;
  }

  /** A list endpoint read page by page (100 per page, at most 10 pages), until `enough` says so. */
  private async pages<T>(path: string, enough?: (items: T[]) => boolean): Promise<T[]> {
    const out: T[] = [];
    const sep = path.includes('?') ? '&' : '?';
    for (let page = 1; page <= 10; page++) {
      const r = await this.request<T[]>('GET', `${path}${sep}per_page=100&page=${page}`);
      const items = r.body ?? [];
      out.push(...items);
      if (items.length < 100 || enough?.(out)) break;
    }
    return out;
  }

  private isApp(): boolean {
    return this.opts.app?.() ?? false;
  }

  private tokenUser(): Promise<string> {
    if (this.isApp()) return Promise.resolve(APP_LOGIN);
    this.identity ??= (async () => {
      const me = await this.request<{ login?: string }>('GET', '/user');
      if (!me.body?.login) throw new GitProviderError('unavailable', 'GitHub did not name the token user');
      return me.body.login;
    })();
    this.identity.catch(() => (this.identity = undefined));
    return this.identity;
  }

  /** The repo owner: the configured organisation/user (its type from `/users/{login}`) or the token's own user. */
  private owner(): Promise<{ login: string; isOrg: boolean }> {
    this.ownerInfo ??= (async () => {
      if (!this.opts.owner) {
        if (this.isApp()) {
          throw new GitProviderError(
            'not_configured',
            'a GitHub App integration needs an owner (organisation or user)',
          );
        }
        return { login: await this.tokenUser(), isOrg: false };
      }
      const login = this.opts.owner;
      const user = await this.request<{ login?: string; type?: string }>('GET', `/users/${enc(login)}`, {
        allow: [404],
      });
      if (user.status === 404) throw new GitProviderError('not_found', `GitHub owner "${login}" does not exist`, 404);
      return { login: user.body?.login ?? login, isOrg: user.body?.type === 'Organization' };
    })();
    this.ownerInfo.catch(() => (this.ownerInfo = undefined));
    return this.ownerInfo;
  }

  private async token(): Promise<string> {
    let token: string | undefined;
    try {
      token = await this.opts.token();
    } catch (err) {
      throw new GitProviderError('unavailable', err instanceof Error ? err.message : String(err));
    }
    if (!token) throw new GitProviderError('not_configured', 'GitHub token is not set in the vault');
    return token;
  }

  private async request<T = unknown>(method: string, path: string, opts: Opts = {}): Promise<JsonResponse<T>> {
    const token = await this.token();
    try {
      return await this.send<T>(token, method, path, opts);
    } catch (err) {
      // A cached App token of an installation that is gone (VM-2315): once more with a new one. A 401 changed nothing.
      if (!(err instanceof GitProviderError && err.status === 401 && this.opts.tokenRefused?.(token))) throw err;
      return this.send<T>(await this.token(), method, path, opts);
    }
  }

  private send<T>(token: string, method: string, path: string, opts: Opts): Promise<JsonResponse<T>> {
    return jsonRequest<T>({
      label: 'GitHub',
      fetch: opts.follow ? followSameOrigin(this.fetchFn) : this.fetchFn,
      timeoutMs: this.timeoutMs,
      url: `${this.api}${path}`,
      method,
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${token}`,
        'x-github-api-version': '2022-11-28',
        'user-agent': 'VibeMachine',
      },
      ...(opts.body !== undefined ? { body: opts.body } : {}),
      ...(opts.allow ? { allow: opts.allow } : {}),
      where: path,
    });
  }
}

/** GitHub's rate limits answer 403 like a missing right: told apart by their headers or message. */
function rateLimited(res: JsonResponse<unknown>): boolean {
  return (
    res.headers.get('x-ratelimit-remaining') === '0' ||
    res.headers.has('retry-after') ||
    /rate limit/i.test(serverMessage(res.body))
  );
}

/** Pages of 100 check runs or statuses of one commit read at most (VM-2463). */
const CHECK_PAGES = 20;

/** Pages of 100 runs read at most: GitHub lists no more than 1000 runs of a filtered list (VM-2394). */
const WORKFLOW_RUN_PAGES = 10;

/** How long before the time window a run that was run again may have been created (VM-2469). */
const RERUN_DAYS = 7;

/** A GitHub Actions workflow run as `GET /repos/:o/:r/actions/runs` lists it (the fields VM-1421 reads). */
interface GhWorkflowRun {
  id: number;
  workflow_id?: number | null;
  check_suite_id?: number | null;
  name?: string | null;
  display_title?: string | null;
  head_branch?: string | null;
  head_sha?: string | null;
  conclusion?: string | null;
  html_url?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
  run_started_at?: string | null;
  status?: string | null;
  event?: string | null;
  path?: string | null;
  head_repository?: { full_name?: string | null } | null;
  repository?: { full_name?: string | null } | null;
  actor?: { login?: string | null } | null;
  triggering_actor?: { login?: string | null } | null;
  run_attempt?: number | null;
}

/** The end of a job log a read keeps (VM-1382): enough for any tail, not a whole 50 MB log in memory twice. */
export const CI_LOG_MAX_BYTES = 8 * 1024 * 1024;

/** Pages of 100 artifacts of one run read at most (VM-3094). */
const ARTIFACT_PAGES = 10;

/** An artifact of a workflow run as GitHub lists it (VM-3094). */
interface GhArtifact {
  id: number;
  name?: string | null;
  size_in_bytes?: number | null;
  expired?: boolean | null;
  created_at?: string | null;
  expires_at?: string | null;
}

/** A check run annotation as GitHub lists it (VM-1469). */
interface GhAnnotation {
  path?: string | null;
  start_line?: number | null;
  annotation_level?: string | null;
  title?: string | null;
  message?: string | null;
}

/** A job as `GET /repos/:o/:r/actions/runs/:id/jobs` lists it (VM-1382). */
interface GhJob {
  id: number;
  name?: string | null;
  status?: string | null;
  conclusion?: string | null;
  html_url?: string | null;
  started_at?: string | null;
  completed_at?: string | null;
  steps?: { name?: string; conclusion?: string | null }[] | null;
}

/** Compare the head repository with the workflow owner for both webhooks and Actions polling (VM-2016). */
export function workflowOrigin(head: unknown, own: unknown): Pick<CiRunInfo, 'head_repo' | 'fork'> {
  if (typeof head !== 'string' || !head) return {};
  return { head_repo: head, fork: typeof own !== 'string' || head.toLowerCase() !== own.toLowerCase() };
}

function ciOrigin(r: GhWorkflowRun): Pick<CiRunInfo, 'head_repo' | 'fork' | 'actor'> {
  const head = r.head_repository?.full_name ?? '';
  const own = r.repository?.full_name ?? '';
  const actor = r.triggering_actor?.login ?? r.actor?.login ?? '';
  return {
    ...(own ? workflowOrigin(head, own) : head ? { head_repo: head } : {}),
    ...(actor ? { actor } : {}),
  };
}

/** A GitHub run as {@link CiRunInfo} (VM-1470). */
function ciRunOf(r: GhWorkflowRun, failedJobs: string[] = []): CiRunInfo {
  const status = r.status ?? 'unknown';
  const started = r.run_started_at ?? null;
  const updated = r.updated_at ?? r.created_at ?? '';
  const done = status === 'completed';
  const duration =
    done && started && updated ? Math.max(0, Math.round((Date.parse(updated) - Date.parse(started)) / 1000)) : null;
  return {
    id: String(r.id),
    workflow: r.name ?? 'workflow',
    path: r.path ?? '',
    title: r.display_title ?? '',
    branch: r.head_branch ?? '',
    sha: r.head_sha ?? '',
    event: r.event ?? '',
    ...ciOrigin(r),
    status,
    conclusion: done ? (r.conclusion ?? null) : null,
    url: r.html_url ?? '',
    created_at: r.created_at ?? '',
    started_at: started,
    updated_at: updated,
    duration_s: Number.isFinite(duration) ? duration : null,
    attempt: r.run_attempt ?? 1,
    failed_jobs: failedJobs,
  };
}

/** `nightly.yml` of a run's `path` (`.github/workflows/nightly.yml`, sometimes with `@<ref>`; VM-1710), or ''. */
export function workflowFileOf(path: string | null | undefined): string {
  return (path ?? '').split('@')[0]!.trim().split('/').pop() ?? '';
}

/** A workflow named by its path (`.github/workflows/nightly.yml`) as GitHub's API takes it: the file name or id. */
function workflowFile(workflow: string): string {
  return workflow.trim().split('/').pop() ?? workflow;
}

/** GitHub refused an Actions call: name the permission the owner adds (VM-1470). */
/** Rulesets read with their rules by `rulesets` (one call each). */
const RULESETS_MAX = 30;

interface GhRulesetSummary {
  id: number;
}

/** A ruleset as `GET /repos/:o/:r/rulesets/:id` answers it (the fields VM-1769 reads). */
interface GhRuleset {
  id: number;
  name?: string | null;
  target?: string | null;
  enforcement?: string | null;
  source_type?: string | null;
  source?: string | null;
  conditions?: { ref_name?: { include?: string[] | null; exclude?: string[] | null } | null } | null;
  rules?: { type?: string | null; parameters?: Record<string, unknown> | null }[] | null;
  bypass_actors?: { actor_id?: number | null; actor_type?: string | null; bypass_mode?: string | null }[] | null;
}

export function rulesetOf(r: GhRuleset): RepoRuleset {
  return {
    id: String(r.id),
    name: r.name ?? '',
    target: r.target ?? 'branch',
    enforcement: r.enforcement ?? 'unknown',
    source: [r.source_type, r.source].filter(Boolean).join(' '),
    include: r.conditions?.ref_name?.include ?? [],
    exclude: r.conditions?.ref_name?.exclude ?? [],
    rules: (r.rules ?? []).map((x) => ({
      type: x.type ?? 'unknown',
      ...(x.parameters && Object.keys(x.parameters).length ? { parameters: x.parameters } : {}),
    })),
    bypass: (r.bypass_actors ?? []).map(
      (a) =>
        `${a.actor_type ?? 'actor'}${a.actor_id != null ? ` ${a.actor_id}` : ''}${a.bypass_mode ? ` (${a.bypass_mode})` : ''}`,
    ),
  };
}

function actionsDenied(what: string, level: 'read' | 'write'): GitProviderError {
  const perm = level === 'write' ? 'Actions: Read and write' : 'Actions: Read';
  return new GitProviderError(
    'unauthorized',
    `GitHub refused to ${what}: the GitHub App needs the repository permission '${perm}' (a personal token: the ` +
      `fine-grained permission Actions ${level}, or the classic scope repo)`,
    403,
  );
}

/** A check run's state: completed with a failing conclusion → failure, a passing one → success, else pending. */
function toCheck(c: GhCheckRun): ProviderCheck {
  const conclusion = c.status === 'completed' ? (c.conclusion ?? '') : '';
  const state = ['failure', 'timed_out', 'startup_failure'].includes(conclusion)
    ? 'failure'
    : ['success', 'neutral', 'skipped'].includes(conclusion)
      ? 'success'
      : 'pending';
  return {
    name: c.name,
    state,
    url: c.html_url ?? c.details_url ?? null,
    description: state === 'failure' ? (c.output?.title ?? '').slice(0, 300) : '',
  };
}

/** Whether a check name appears in more than one check suite: the commit may have several runs of a workflow. */
function repeatedAcrossSuites(checks: readonly GhCheckRun[]): boolean {
  const suites = new Map<string, number>();
  for (const c of checks) {
    const suite = c.check_suite?.id;
    if (suite === undefined) continue;
    const seen = suites.get(c.name);
    if (seen !== undefined && seen !== suite) return true;
    suites.set(c.name, suite);
  }
  return false;
}

/**
 * The checks of a commit without those a newer run of the same workflow answered again, whatever event started either
 * (VM-3073). Strict where it could hide a failure: the newer run must have completed, a check it skipped answers
 * nothing, and results whose order is unclear both stay. `unfinished`: workflows whose newest run still goes on
 * while none of its checks says so (a job waiting for others has no check yet).
 */
function newestRunChecks(
  checks: readonly GhCheckRun[],
  runs: readonly GhWorkflowRun[],
): { checks: GhCheckRun[]; unfinished: ProviderCheck[] } {
  const bySuite = new Map(runs.flatMap((r) => (r.check_suite_id ? [[r.check_suite_id, r] as const] : [])));
  const placed = checks.map((check) => {
    const run = bySuite.get(check.check_suite?.id ?? -1);
    return { check, run, when: run ? attemptSpan(check, run) : null };
  });
  type Placed = (typeof placed)[number];
  const answers = (newer: Placed, older: Placed) =>
    newer.check.name === older.check.name &&
    !!newer.run?.workflow_id &&
    newer.run.workflow_id === older.run?.workflow_id &&
    newer.run.id !== older.run.id &&
    newer.run.status === 'completed' &&
    newer.check.conclusion !== 'skipped' &&
    newer.when!.from > older.when!.to;
  const kept = placed.filter((c) => !placed.some((o) => answers(o, c)));

  const newest = new Map<number, GhWorkflowRun>();
  const startOf = (r: GhWorkflowRun) => Date.parse(r.run_started_at ?? r.created_at ?? '') || 0;
  for (const r of runs) {
    const seen = r.workflow_id ? newest.get(r.workflow_id) : undefined;
    if (r.workflow_id && (!seen || startOf(r) > startOf(seen))) newest.set(r.workflow_id, r);
  }
  const unfinished = [...newest.values()]
    .filter((r) => r.status !== 'completed')
    .filter((r) => !kept.some((c) => c.run?.id === r.id && toCheck(c.check).state === 'pending'))
    .map((r): ProviderCheck => ({
      name: r.name ?? 'workflow',
      state: 'pending',
      url: r.html_url ?? null,
      description: 'the workflow run is not completed',
    }));
  return { checks: kept.map((c) => c.check), unfinished };
}

/**
 * When the attempt of a run that gave this check started. "Re-run failed jobs" keeps the other jobs' results, so a
 * check older than its run's newest attempt is of some earlier one: between the run's creation and the check's start.
 */
function attemptSpan(check: GhCheckRun, run: GhWorkflowRun): { from: number; to: number } {
  const created = Date.parse(run.created_at ?? '');
  if ((run.run_attempt ?? 1) <= 1) return { from: created, to: created };
  const attempt = Date.parse(run.run_started_at ?? '');
  const started = Date.parse(check.started_at ?? '');
  if (started >= attempt) return { from: attempt, to: attempt };
  return { from: created, to: Number.isNaN(started) ? attempt : started };
}

/** A commit status: `failure`/`error` → failure, `success` → success, `pending` → pending. */
function statusCheck(s: GhStatus): ProviderCheck {
  const state =
    s.state === 'failure' || s.state === 'error' ? 'failure' : s.state === 'success' ? 'success' : 'pending';
  return {
    name: s.context || 'ci',
    state,
    url: s.target_url ?? null,
    description: (s.description ?? '').slice(0, 300),
  };
}

function toIssue(i: GhIssue): ProviderIssue {
  return {
    number: i.number,
    title: i.title,
    body: i.body ?? '',
    state: i.state === 'closed' ? 'closed' : 'open',
    labels: (i.labels ?? []).map((l) => (typeof l === 'string' ? l : (l.name ?? ''))).filter(Boolean),
    url: i.html_url,
    author: i.user?.login ?? '',
    updatedAt: i.updated_at,
    ...(i.author_association ? { authorTrust: associationTrust(i.author_association) } : {}),
  };
}

/**
 * GitHub's `author_association` as issue-intake trust (task VM-1226): OWNER = the repo owner, MEMBER/COLLABORATOR =
 * an organisation member or collaborator, CONTRIBUTOR = has commits in the repo; first-timers and NONE have none.
 */
export function associationTrust(association: string): IssueAuthorTrust | null {
  switch (association.toUpperCase()) {
    case 'OWNER':
      return 'owner';
    case 'MEMBER':
    case 'COLLABORATOR':
      return 'collaborator';
    case 'CONTRIBUTOR':
      return 'contributor';
    default:
      return null;
  }
}

function toPull(p: GhPull): PullRequestInfo {
  const merged = Boolean(p.merged_at) || p.merged === true;
  return {
    number: p.number,
    url: p.html_url,
    title: p.title,
    state: merged ? 'merged' : p.state === 'closed' ? 'closed' : 'open',
    head: p.head?.ref ?? '',
    base: p.base?.ref ?? '',
    mergeSha: merged ? (p.merge_commit_sha ?? null) : null,
    ...(p.user?.login ? { author: p.user.login } : {}),
  };
}

function toRemote(r: GhRepo, empty?: boolean): RemoteRepo {
  return {
    owner: r.owner.login,
    name: r.name,
    fullName: r.full_name,
    cloneUrl: r.clone_url,
    sshUrl: r.ssh_url ?? '',
    htmlUrl: r.html_url,
    defaultBranch: r.default_branch ?? 'main',
    private: r.private,
    // GitHub reports no emptiness; `size` 0 is the closest (seeding checks the branches itself).
    empty: empty ?? r.size === 0,
  };
}
