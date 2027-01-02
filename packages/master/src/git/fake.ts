import { createHash } from 'node:crypto';
import type {
  RepoRulesetSpec,
  RepoSettingChanges,
  RepoSettingFailure,
  RepoSettingKey,
  RepoSettingState,
  RepoSettingValue,
} from '@vibem/shared';
import { machineUsername } from './naming.js';
import {
  GitProviderError,
  type BranchChecks,
  type BranchPushAccess,
  type CiDispatchResult,
  type CiRunInfo,
  type CiArtifactInfo,
  type CheckAnnotation,
  type CiJobInfo,
  type CommitFilesInput,
  type CommitFilesResult,
  type CreateRepoInput,
  type GitProvider,
  type GitProviderStatus,
  type MachineAccount,
  type DeleteMergedBranchInput,
  type DeleteMergedBranchResult,
  type EnsureWebhookInput,
  type MergeBranchInput,
  type MergeBranchResult,
  type OpenPullRequestInput,
  type ProviderCheck,
  type CreateTagInput,
  type CreateTagResult,
  type ProviderComment,
  type ProviderIssue,
  type IssueAuthorInfo,
  type PullRequestInfo,
  type ListIssuesOptions,
  type ListPullRequestsOptions,
  pullListLimit,
  type ProtectBranchesInput,
  type ReadFileInput,
  type RepoFile,
  type RepoRuleset,
  type RemoteRepo,
  type RepoAccess,
  type ScopedToken,
  type ScopedTokenInput,
  type SeedInput,
} from './provider.js';

/** In-memory {@link GitProvider} for unit tests: records repos, machine accounts and tokens. */
export class FakeGitProvider implements GitProvider {
  readonly name: string = 'fake';
  readonly capabilities = {
    repos: true,
    scopedTokens: true,
    pullRequests: false,
    branchProtection: true,
    merge: true,
    /** VM-1405: `mergeBranch` honours `sha`; a test sets it false for a host that merges only branch heads. */
    mergeCommit: true as boolean,
  };
  /**
   * Outcome of `mergeBranch` per `repo:head` (default `merged`); a test sets `conflict` etc. Merged heads are recorded
   * in {@link merges}.
   */
  readonly mergeOutcomes = new Map<string, MergeBranchResult>();
  readonly merges: MergeBranchInput[] = [];
  /** Outcome of `deleteMergedBranch` per `repo:branch` (default `deleted`); deleted branches land in {@link deleted}. */
  readonly deleteOutcomes = new Map<string, DeleteMergedBranchResult>();
  readonly deleted: DeleteMergedBranchInput[] = [];
  /** Protected branches by repo name (task 287). */
  readonly protectedBranches = new Map<string, Set<string>>();
  /**
   * `repo:branch` protected against the provider's own identity too (VM-2184: someone else's protection on the host);
   * {@link protectBranches} protects only against runs.
   */
  readonly pushDenied = new Set<string>();
  readonly repos = new Map<string, RemoteRepo>();
  /** Machine accounts: username → repo access and live tokens (label → secret). */
  readonly principals = new Map<
    string,
    { access: Map<string, RepoAccess>; tokens: Map<string, string>; scopes?: Map<string, RepoAccess> }
  >();
  /** Files committed by `seedFiles`, by repo name → path → content. */
  readonly files = new Map<string, Map<string, string>>();
  /** Calls in order, for assertions (`createRepo:<name>` …). */
  readonly calls: string[] = [];
  /** Pull requests by repo name (task VM-21); `pullRequests` capability is off by default — tests turn it on. */
  readonly pulls = new Map<string, (PullRequestInfo & { body: string })[]>();
  /** Comments by `repo#number` (pull requests and issues share numbers, as in Gitea). */
  readonly comments = new Map<string, ProviderComment[]>();
  readonly issues = new Map<string, ProviderIssue[]>();
  /** Branch heads by `repo:branch` (task VM-14). */
  readonly heads = new Map<string, string>();
  /** The newest commits of a branch by `repo:branch`, newest first (VM-1405, `recentCommits`). */
  readonly history = new Map<string, string[]>();
  /** CI checks of a commit by `repo:sha` (task VM-1356; read by `branchChecks` once {@link withChecks} turned it on). */
  readonly checks = new Map<string, ProviderCheck[]>();
  /** Absent until a test calls {@link withChecks}: providers without it are not polled for CI. */
  branchChecks?: (repo: string, branch: string) => Promise<BranchChecks | null>;

  /** Test helper: the provider reports CI checks of branch heads (`heads` + `checks`). */
  withChecks(): this {
    this.branchChecks = async (repo, branch) => {
      this.guard(`branchChecks:${repo}:${branch}`);
      const sha = this.heads.get(`${repo}:${branch}`);
      return sha ? { sha, checks: this.checks.get(`${repo}:${sha}`) ?? [] } : null;
    };
    return this;
  }
  /** Tags by `repo:name` → commit (task VM-1359); `createTag` adds to it. */
  readonly tags = new Map<string, string>();
  /** `createTag` calls that created a tag. */
  readonly tagged: CreateTagInput[] = [];
  /** Webhooks by repo name (task VM-14). */
  readonly webhooks = new Map<string, EnsureWebhookInput[]>();
  /** `commentIssue` calls. */
  readonly posted: { repo: string; number: number; body: string; close: boolean }[] = [];
  private numbers = 0;
  /** When set, the next calls fail with this error. */
  failWith: GitProviderError | undefined;
  private seq = 0;

  constructor(readonly owner = 'vibem') {}

  /** The provider identity for git over http (task 335). */
  gitCredential(): Promise<{ username: string; password: string } | null> {
    return Promise.resolve({ username: this.owner, password: 'fake-admin-token' });
  }

  async check(): Promise<GitProviderStatus> {
    if (this.failWith) return { kind: 'fake', ok: false, error: this.failWith.message };
    return { kind: 'fake', ok: true, owner: this.owner, version: 'fake' };
  }

  async createRepo(input: CreateRepoInput): Promise<RemoteRepo> {
    this.guard(`createRepo:${input.name}`);
    if (this.repos.has(input.name)) throw new GitProviderError('exists', `repo ${input.name} already exists`, 409);
    const repo: RemoteRepo = {
      owner: this.owner,
      name: input.name,
      fullName: `${this.owner}/${input.name}`,
      cloneUrl: `http://git.fake/${this.owner}/${input.name}.git`,
      sshUrl: `ssh://git@git.fake:2222/${this.owner}/${input.name}.git`,
      htmlUrl: `http://git.fake/${this.owner}/${input.name}`,
      defaultBranch: input.defaultBranch ?? 'main',
      private: input.private ?? true,
      empty: !input.autoInit,
    };
    this.repos.set(input.name, repo);
    return { ...repo };
  }

  /** Renamed repos: old name → new name (VM-2312). */
  readonly renamed = new Map<string, string>();

  resolveRepo(name: string): Promise<RemoteRepo | null> {
    return this.getRepo(this.renamed.get(name) ?? name);
  }

  async getRepo(name: string): Promise<RemoteRepo | null> {
    this.guard(`getRepo:${name}`);
    const repo = this.repos.get(name);
    return repo ? { ...repo } : null;
  }

  async deleteRepo(name: string): Promise<boolean> {
    this.guard(`deleteRepo:${name}`);
    for (const p of this.principals.values()) p.access.delete(name);
    return this.repos.delete(name);
  }

  async seedFiles(input: SeedInput): Promise<void> {
    this.guard(`seedFiles:${input.repo}`);
    const repo = this.repos.get(input.repo);
    if (!repo) throw new GitProviderError('not_found', `repo ${input.repo} not found`, 404);
    const files = this.files.get(input.repo) ?? new Map<string, string>();
    for (const f of input.files) {
      if (files.has(f.path)) throw new GitProviderError('exists', `file ${f.path} already exists`, 422);
      files.set(f.path, f.content);
    }
    this.files.set(input.repo, files);
    repo.empty = false;
  }

  /** Commits by repo name, oldest first (sha, message, changed paths). */
  readonly commits = new Map<string, { sha: string; message: string; changed: string[] }[]>();

  async commitFiles(input: CommitFilesInput): Promise<CommitFilesResult> {
    this.guard(`commitFiles:${input.repo}`);
    const repo = this.repos.get(input.repo);
    if (!repo) throw new GitProviderError('not_found', `repo ${input.repo} not found`, 404);
    const files = this.files.get(input.repo) ?? new Map<string, string>();
    const changed = input.files.filter((f) => files.get(f.path) !== f.content).map((f) => f.path);
    if (changed.length === 0) return { commit: null, changed };
    for (const f of input.files) files.set(f.path, f.content);
    this.files.set(input.repo, files);
    repo.empty = false;
    const sha = `fake${String(++this.seq).padStart(36, '0')}`;
    const log = this.commits.get(input.repo) ?? [];
    log.push({ sha, message: input.message, changed });
    this.commits.set(input.repo, log);
    return { commit: sha, changed };
  }

  /** A committed or seeded file (branches are not modelled: every branch sees the same files). */
  async readFile(input: ReadFileInput): Promise<RepoFile | null> {
    this.guard(`readFile:${input.repo}`);
    const content = this.files.get(input.repo)?.get(input.path);
    if (content === undefined) return null;
    return { content, sha: createHash('sha1').update(content).digest('hex') };
  }

  async issueScopedToken(input: ScopedTokenInput): Promise<ScopedToken> {
    this.guard(`issueScopedToken:${input.principal}`);
    for (const r of input.repos) {
      if (!this.repos.has(r.name)) throw new GitProviderError('not_found', `repo ${r.name} not found`, 404);
    }
    const username = machineUsername(input.principal);
    const p = this.principals.get(username) ?? {
      access: new Map<string, RepoAccess>(),
      tokens: new Map<string, string>(),
      scopes: new Map<string, RepoAccess>(),
    };
    p.access = new Map(input.repos.map((r) => [r.name, r.access]));
    const token = `fake-token-${++this.seq}`;
    p.tokens.set(input.tokenName, token);
    p.scopes ??= new Map();
    p.scopes.set(input.tokenName, input.scope ?? (input.repos.some((r) => r.access === 'write') ? 'write' : 'read'));
    this.principals.set(username, p);
    return { username, tokenName: input.tokenName, token };
  }

  async revokeScopedTokens(principal: string, tokenNames: readonly string[]): Promise<void> {
    this.guard(`revokeScopedTokens:${principal}:${tokenNames.join(',')}`);
    const p = this.principals.get(machineUsername(principal));
    for (const name of tokenNames) {
      p?.tokens.delete(name);
      p?.scopes?.delete(name);
    }
  }

  async protectBranches(input: ProtectBranchesInput): Promise<void> {
    this.guard(`protectBranches:${input.repo}:${input.branches.join(',')}`);
    if (!this.repos.has(input.repo)) throw new GitProviderError('not_found', `repo ${input.repo} not found`, 404);
    const set = this.protectedBranches.get(input.repo) ?? new Set<string>();
    for (const b of input.branches) set.add(b);
    this.protectedBranches.set(input.repo, set);
  }

  async branchPushAccess(repo: string, branch: string): Promise<BranchPushAccess | null> {
    this.guard(`branchPushAccess:${repo}:${branch}`);
    if (!this.repos.has(repo)) throw new GitProviderError('not_found', `repo ${repo} not found`, 404);
    if (!this.heads.has(`${repo}:${branch}`)) return null;
    const denied = this.pushDenied.has(`${repo}:${branch}`);
    return {
      protected: denied || (this.protectedBranches.get(repo)?.has(branch) ?? false),
      canPush: !denied,
      ...(denied ? { rule: branch } : {}),
    };
  }

  async mergeBranch(input: MergeBranchInput): Promise<MergeBranchResult> {
    this.guard(`mergeBranch:${input.repo}:${input.head}->${input.base}`);
    if (!this.repos.has(input.repo)) return { status: 'missing', message: `repo ${input.repo} not found` };
    const outcome = this.mergeOutcomes.get(`${input.repo}:${input.head}`) ?? {
      status: 'merged',
      sha: `m${++this.seq}`,
    };
    if (outcome.status === 'merged' || outcome.status === 'fast_forward') this.merges.push({ ...input });
    return outcome;
  }

  async deleteMergedBranch(input: DeleteMergedBranchInput): Promise<DeleteMergedBranchResult> {
    this.guard(`deleteMergedBranch:${input.repo}:${input.branch}->${input.base}`);
    if (!this.repos.has(input.repo)) return 'missing';
    const outcome = this.deleteOutcomes.get(`${input.repo}:${input.branch}`) ?? 'deleted';
    if (outcome === 'deleted') {
      this.deleted.push({ ...input });
      this.deleteOutcomes.set(`${input.repo}:${input.branch}`, 'missing');
    }
    return outcome;
  }

  async openPullRequest(input: OpenPullRequestInput): Promise<PullRequestInfo> {
    this.guard(`openPullRequest:${input.repo}:${input.head}->${input.base}`);
    if (!this.repos.has(input.repo)) throw new GitProviderError('not_found', `repo ${input.repo} not found`, 404);
    const list = this.pulls.get(input.repo) ?? [];
    const open = list.find((p) => p.state === 'open' && p.head === input.head && p.base === input.base);
    if (open) {
      Object.assign(open, { title: input.title, body: input.body });
      return pullInfo(open);
    }
    const number = ++this.numbers;
    const pr = {
      number,
      url: `https://git.example.com/${this.owner}/${input.repo}/pulls/${number}`,
      title: input.title,
      state: 'open' as const,
      head: input.head,
      base: input.base,
      mergeSha: null,
      body: input.body,
    };
    this.pulls.set(input.repo, [...list, pr]);
    return pullInfo(pr);
  }

  async getPullRequest(repo: string, number: number): Promise<PullRequestInfo | null> {
    this.guard(`getPullRequest:${repo}#${number}`);
    const pr = this.pulls.get(repo)?.find((p) => p.number === number);
    return pr ? { ...pullInfo(pr), ...(pr.body !== undefined ? { body: pr.body } : {}) } : null;
  }

  async listComments(repo: string, number: number): Promise<ProviderComment[]> {
    this.guard(`listComments:${repo}#${number}`);
    return [...(this.comments.get(`${repo}#${number}`) ?? [])];
  }

  async listPullRequests(repo: string, opts: ListPullRequestsOptions = {}): Promise<PullRequestInfo[]> {
    this.guard(`listPullRequests:${repo}`);
    const state = opts.state ?? 'open';
    return (this.pulls.get(repo) ?? [])
      .filter((p) => state === 'all' || (state === 'open' ? p.state === 'open' : p.state !== 'open'))
      .sort((a, b) => b.number - a.number)
      .slice(((opts.page ?? 1) - 1) * pullListLimit(opts.limit), (opts.page ?? 1) * pullListLimit(opts.limit))
      .map(pullInfo);
  }

  async listIssues(repo: string, opts: ListIssuesOptions = {}): Promise<ProviderIssue[]> {
    this.guard(`listIssues:${repo}`);
    const state = opts.state ?? 'all';
    return (this.issues.get(repo) ?? []).filter((i) => state === 'all' || i.state === state).slice(0, opts.max);
  }

  async getIssue(repo: string, number: number): Promise<ProviderIssue | null> {
    this.guard(`getIssue:${repo}#${number}`);
    return this.issues.get(repo)?.find((i) => i.number === number) ?? null;
  }

  /**
   * Issue authors (task VM-1226): `setIssueAuthor` entries per `<repo>:<login>` or `<login>`; the fake's owner is the
   * owner; everyone else has no relation and no merged pull requests.
   */
  async issueAuthor(repo: string, login: string): Promise<IssueAuthorInfo> {
    this.guard(`issueAuthor:${repo}:${login}`);
    this.authorLookups.push(`${repo}:${login}`);
    const set = this.authors.get(`${repo}:${login}`) ?? this.authors.get(login);
    if (set) return { ...set };
    return login === this.owner ? { trust: 'owner', merged_prs: 0 } : { trust: null, merged_prs: 0 };
  }

  /** Test helper: what `issueAuthor` answers for a login (in one repo, or every repo). */
  setIssueAuthor(login: string, info: IssueAuthorInfo, repo?: string): void {
    this.authors.set(repo ? `${repo}:${login}` : login, { ...info });
  }

  private readonly authors = new Map<string, IssueAuthorInfo>();
  /** `issueAuthor` calls made, `<repo>:<login>` (tests check the sync caches them). */
  readonly authorLookups: string[] = [];

  async commentIssue(repo: string, number: number, body: string, opts: { close?: boolean } = {}): Promise<void> {
    this.guard(`commentIssue:${repo}#${number}`);
    this.posted.push({ repo, number, body, close: opts.close === true });
    if (!opts.close) return;
    const pr = this.pulls.get(repo)?.find((p) => p.number === number);
    if (pr && pr.state === 'open') pr.state = 'closed';
    const issue = this.issues.get(repo)?.find((i) => i.number === number);
    if (issue) issue.state = 'closed';
  }

  async commentPullRequest(repo: string, number: number, body: string): Promise<void> {
    this.guard(`commentPullRequest:${repo}#${number}`);
    this.posted.push({ repo, number, body, close: false });
  }

  /** CI workflow runs per repo, newest first (VM-1470: `ci.*` ops). */
  readonly ciRunList = new Map<string, CiRunInfo[]>();
  /** `dispatchWorkflow` calls. */
  readonly dispatched: { repo: string; workflow: string; ref: string; inputs?: Record<string, string> }[] = [];
  /** Called on every `ciRun` read: tests move a run along (queued → completed). */
  onCiRead?: (run: CiRunInfo) => void;

  async ciRuns(
    repo: string,
    opts: { workflow?: string; branch?: string; sha?: string; limit?: number; page?: number } = {},
  ): Promise<CiRunInfo[]> {
    this.guard(`ciRuns:${repo}`);
    const limit = opts.limit ?? 20;
    const from = ((opts.page ?? 1) - 1) * limit;
    return (this.ciRunList.get(repo) ?? [])
      .filter(
        (r) =>
          (!opts.workflow || r.path.endsWith(`/${opts.workflow}`)) &&
          (!opts.branch || r.branch === opts.branch) &&
          (!opts.sha || r.sha === opts.sha),
      )
      .slice(from, from + limit);
  }

  async ciRun(repo: string, id: string): Promise<CiRunInfo | null> {
    this.guard(`ciRun:${repo}:${id}`);
    const run = this.ciRunList.get(repo)?.find((r) => r.id === id);
    if (run) this.onCiRead?.(run);
    return run ?? null;
  }

  /** Jobs per run id and logs per job id (VM-1382: `ci.logs`, CI-failure log tails). */
  readonly ciJobList = new Map<string, CiJobInfo[]>();
  readonly ciLogs = new Map<string, string>();

  /** Annotations per check run id (VM-1469). */
  readonly annotations = new Map<string, CheckAnnotation[]>();

  async checkAnnotations(repo: string, checkRunId: string): Promise<CheckAnnotation[]> {
    this.guard(`checkAnnotations:${repo}:${checkRunId}`);
    return this.annotations.get(checkRunId) ?? [];
  }

  /**
   * Settings by repo name (VM-3118) as the host shows them, absent ones are unsupported; {@link refuse} names those the
   * host refuses (`issues`, `variables:NAME`).
   */
  readonly settings = new Map<string, Partial<Record<RepoSettingKey, RepoSettingValue>>>();
  readonly refuse = new Map<string, string>();
  /** CI secrets as sent, by `<repo>:<NAME>`; the host never shows them. */
  readonly ciSecrets = new Map<string, string>();

  async repoSettings(repo: string, _only?: readonly RepoSettingKey[]): Promise<RepoSettingState[] | null> {
    this.guard(`repoSettings:${repo}`);
    if (!this.repos.has(repo)) return null;
    return Object.entries(this.settings.get(repo) ?? {}).map(([setting, value]) => ({
      setting: setting as RepoSettingKey,
      state: 'ok',
      value,
      reason: null,
    }));
  }

  async changeRepoSettings(repo: string, changes: RepoSettingChanges): Promise<RepoSettingFailure[]> {
    this.guard(`changeRepoSettings:${repo}:${Object.keys(changes).join(',')}`);
    const failures: RepoSettingFailure[] = [];
    const now = { ...this.settings.get(repo) };
    const ok = (setting: RepoSettingKey, name?: string) => {
      const reason = this.refuse.get(name === undefined ? setting : `${setting}:${name}`);
      if (reason) failures.push({ setting, ...(name === undefined ? {} : { name }), outcome: 'refused', reason });
      return !reason;
    };
    const { variables, secrets, rulesets, ...flat } = changes;
    for (const [k, v] of Object.entries(flat) as [RepoSettingKey, RepoSettingValue][]) if (ok(k)) now[k] = v;
    const vars = { ...(now.variables as Record<string, string> | undefined) };
    for (const [name, v] of Object.entries(variables ?? {})) {
      if (!ok('variables', name)) continue;
      if (v === null) delete vars[name];
      else vars[name] = v;
    }
    if (variables) now.variables = vars;
    const names = new Set(now.secrets as string[] | undefined);
    for (const [name, v] of Object.entries(secrets ?? {})) {
      if (!ok('secrets', name)) continue;
      if (v === null) names.delete(name);
      else {
        names.add(name);
        this.ciSecrets.set(`${repo}:${name}`, v);
      }
    }
    if (secrets) now.secrets = [...names].sort();
    const sets = new Map(((now.rulesets as RepoRulesetSpec[] | undefined) ?? []).map((r) => [r.name, r]));
    for (const r of rulesets ?? []) if (ok('rulesets', r.name)) sets.set(r.name, r);
    if (rulesets) now.rulesets = [...sets.values()];
    this.settings.set(repo, now);
    return failures;
  }

  /** Rulesets by repo name (VM-1769), each with the branches it applies to (absent: every branch). */
  readonly rulesetList = new Map<string, (RepoRuleset & { branches?: string[] })[]>();

  async rulesets(repo: string, opts: { branch?: string } = {}): Promise<RepoRuleset[]> {
    this.guard(`rulesets:${repo}`);
    return (this.rulesetList.get(repo) ?? [])
      .filter((r) => !opts.branch || !r.branches || r.branches.includes(opts.branch))
      .map(({ branches: _b, ...r }) => r);
  }

  async ciJobs(repo: string, runId: string): Promise<CiJobInfo[]> {
    this.guard(`ciJobs:${repo}:${runId}`);
    return this.ciJobList.get(runId) ?? [];
  }

  async ciJobLog(repo: string, jobId: string): Promise<string | null> {
    this.guard(`ciJobLog:${repo}:${jobId}`);
    return this.ciLogs.get(jobId) ?? null;
  }

  /** Artifacts per run id and zips per artifact id (VM-3094: `ci.artifacts`). */
  readonly ciArtifactList = new Map<string, CiArtifactInfo[]>();
  readonly ciArtifactZips = new Map<string, Uint8Array>();

  async ciArtifacts(repo: string, runId: string): Promise<CiArtifactInfo[]> {
    this.guard(`ciArtifacts:${repo}:${runId}`);
    return this.ciArtifactList.get(runId) ?? [];
  }

  async ciArtifactZip(repo: string, artifactId: string): Promise<AsyncIterable<Uint8Array> | null> {
    this.guard(`ciArtifactZip:${repo}:${artifactId}`);
    const data = this.ciArtifactZips.get(artifactId);
    if (!data) return null;
    return (async function* () {
      yield data;
    })();
  }

  async dispatchWorkflow(
    repo: string,
    input: { workflow: string; ref: string; inputs?: Record<string, string> },
  ): Promise<CiDispatchResult> {
    this.guard(`dispatchWorkflow:${repo}:${input.workflow}@${input.ref}`);
    this.dispatched.push({ repo, ...input });
    const list = this.ciRunList.get(repo) ?? [];
    const at = new Date().toISOString();
    const run: CiRunInfo = {
      id: String(1000 + list.length),
      workflow: input.workflow.replace(/\.ya?ml$/, ''),
      path: `.github/workflows/${input.workflow}`,
      title: input.workflow,
      branch: input.ref,
      sha: this.heads.get(`${repo}:${input.ref}`) ?? '',
      event: 'workflow_dispatch',
      status: 'queued',
      conclusion: null,
      url: `https://forge.example.com/${this.owner}/${repo}/actions/runs/${1000 + list.length}`,
      created_at: at,
      started_at: null,
      updated_at: at,
      duration_s: null,
      attempt: 1,
      failed_jobs: [],
    };
    this.ciRunList.set(repo, [run, ...list]);
    return { workflow: input.workflow, ref: input.ref, run, runs_url: `https://forge.example.com/${repo}/actions` };
  }

  /** `rerunWorkflow` calls. */
  readonly reruns: { repo: string; id: string; failed: boolean }[] = [];

  async rerunWorkflow(repo: string, id: string, opts: { failed?: boolean } = {}): Promise<CiRunInfo | null> {
    this.guard(`rerunWorkflow:${repo}:${id}`);
    const run = this.ciRunList.get(repo)?.find((r) => r.id === id);
    if (!run) throw new GitProviderError('not_found', `CI run ${id} not found in ${repo}`, 404);
    this.reruns.push({ repo, id, failed: opts.failed === true });
    Object.assign(run, { status: 'queued', conclusion: null, attempt: run.attempt + 1, failed_jobs: [] });
    return run;
  }

  /** `cancelWorkflow` calls. */
  readonly cancelled: { repo: string; id: string }[] = [];

  async cancelWorkflow(repo: string, id: string): Promise<void> {
    this.guard(`cancelWorkflow:${repo}:${id}`);
    const run = this.ciRunList.get(repo)?.find((r) => r.id === id);
    if (!run) throw new GitProviderError('not_found', `CI run ${id} not found in ${repo}`, 404);
    if (run.status === 'completed') throw new GitProviderError('invalid', `CI run ${id} is completed`, 409);
    this.cancelled.push({ repo, id });
    Object.assign(run, { status: 'completed', conclusion: 'cancelled' });
  }

  async ensureWebhook(input: EnsureWebhookInput): Promise<{ status: 'created' | 'updated'; events: string[] }> {
    this.guard(`ensureWebhook:${input.repo}`);
    if (!this.repos.has(input.repo)) throw new GitProviderError('not_found', `repo ${input.repo} not found`, 404);
    const list = this.webhooks.get(input.repo) ?? [];
    const i = list.findIndex((h) => h.url === input.url);
    if (i >= 0) list[i] = { ...input };
    else list.push({ ...input });
    this.webhooks.set(input.repo, list);
    return { status: i >= 0 ? 'updated' : 'created', events: [...input.events] };
  }

  /** Pings requested (VM-2195): `repo url`; `onPing` delivers it like the provider would. */
  readonly pings: string[] = [];
  onPing?: (input: { repo: string; url: string }) => void;

  async pingWebhook(input: { repo: string; url: string }): Promise<boolean> {
    this.guard(`pingWebhook:${input.repo}`);
    if (!(this.webhooks.get(input.repo) ?? []).some((h) => h.url === input.url)) return false;
    this.pings.push(`${input.repo} ${input.url}`);
    this.onPing?.(input);
    return true;
  }

  async branchHead(repo: string, branch: string): Promise<string | null> {
    this.guard(`branchHead:${repo}:${branch}`);
    return this.heads.get(`${repo}:${branch}`) ?? null;
  }

  /** The newest commits of a branch (VM-1405): its `history` (newest first), else just its head. */
  async recentCommits(repo: string, ref: string, limit: number): Promise<string[] | null> {
    this.guard(`recentCommits:${repo}:${ref}`);
    const head = this.heads.get(`${repo}:${ref}`);
    if (!head) return null;
    return (this.history.get(`${repo}:${ref}`) ?? [head]).slice(0, limit);
  }

  /** A branch (`heads`), a tag (`tags`) or a commit sha seen in either or a `history` → the commit; else null (task VM-1359). */
  private commitOf(repo: string, ref: string): string | null {
    const known = [
      ...[...this.heads.entries(), ...this.tags.entries()].filter(([k]) => k.startsWith(`${repo}:`)).map(([, v]) => v),
      ...[...this.history.entries()].filter(([k]) => k.startsWith(`${repo}:`)).flatMap(([, v]) => v),
    ];
    return (
      this.heads.get(`${repo}:${ref}`) ??
      this.tags.get(`${repo}:${ref}`) ??
      (/^[0-9a-f]{7,64}$/.test(ref) ? (known.find((sha) => sha.startsWith(ref)) ?? null) : null)
    );
  }

  /** `history` is recorded in {@link historyReads} (the fake keeps every check it was given either way). */
  readonly historyReads: string[] = [];

  async commitChecks(repo: string, ref: string, opts: { history?: boolean } = {}): Promise<BranchChecks | null> {
    this.guard(`commitChecks:${repo}:${ref}`);
    if (opts.history) this.historyReads.push(`${repo}:${ref}`);
    const sha = this.commitOf(repo, ref);
    return sha ? { sha, checks: this.checks.get(`${repo}:${sha}`) ?? [] } : null;
  }

  async tagsAt(repo: string, sha: string): Promise<string[]> {
    this.guard(`tagsAt:${repo}:${sha}`);
    return [...this.tags.entries()]
      .filter(([k, v]) => k.startsWith(`${repo}:`) && v === sha)
      .map(([k]) => k.slice(repo.length + 1))
      .sort();
  }

  /** Release addresses by `<repo>:<tag>`. */
  readonly releases = new Map<string, string>();

  async releaseUrl(repo: string, tag: string): Promise<string | null> {
    this.guard(`releaseUrl:${repo}:${tag}`);
    return this.releases.get(`${repo}:${tag}`) ?? null;
  }

  async tagSha(repo: string, name: string): Promise<string | null> {
    this.guard(`tagSha:${repo}:${name}`);
    return this.tags.get(`${repo}:${name}`) ?? null;
  }

  async createTag(input: CreateTagInput): Promise<CreateTagResult> {
    this.guard(`createTag:${input.repo}:${input.name}`);
    if (!this.repos.has(input.repo)) return { status: 'missing', message: `repo ${input.repo} not found` };
    const existing = this.tags.get(`${input.repo}:${input.name}`);
    if (existing) return { status: 'exists', sha: existing };
    const sha = this.commitOf(input.repo, input.ref);
    if (!sha) return { status: 'missing', message: `ref ${input.ref} not found in ${input.repo}` };
    this.tags.set(`${input.repo}:${input.name}`, sha);
    this.tagged.push({ ...input });
    return { status: 'created', sha };
  }

  /** Test helper: a new issue (numbers shared with pull requests). */
  addIssue(repo: string, input: Partial<ProviderIssue> & { title: string }): ProviderIssue {
    const number = ++this.numbers;
    const issue: ProviderIssue = {
      number,
      body: '',
      state: 'open',
      labels: [],
      url: `https://git.example.com/${this.owner}/${repo}/issues/${number}`,
      author: 'alice',
      updatedAt: new Date(0).toISOString(),
      ...input,
    };
    this.issues.set(repo, [...(this.issues.get(repo) ?? []), issue]);
    return issue;
  }

  /** Test helper: a comment or review on a pull request or issue. */
  addComment(repo: string, number: number, input: Partial<ProviderComment> & { body: string }): ProviderComment {
    const comment: ProviderComment = {
      id: ++this.seq,
      kind: 'comment',
      author: 'owner',
      path: null,
      state: null,
      url: null,
      createdAt: new Date(this.seq * 1000).toISOString(),
      ...input,
    };
    this.comments.set(`${repo}#${number}`, [...(this.comments.get(`${repo}#${number}`) ?? []), comment]);
    return comment;
  }

  async revokePrincipal(principal: string): Promise<boolean> {
    this.guard(`revokePrincipal:${principal}`);
    return this.principals.delete(machineUsername(principal));
  }

  async machineAccount(principal: string): Promise<MachineAccount | null> {
    this.guard(`machineAccount:${principal}`);
    if (!this.capabilities.scopedTokens) return null;
    const username = machineUsername(principal);
    const p = this.principals.get(username);
    return { username, exists: !!p, createdAt: null, tokens: p ? p.tokens.size : null };
  }

  private guard(call: string): void {
    this.calls.push(call);
    if (this.failWith) throw this.failWith;
  }
}

function pullInfo(p: PullRequestInfo & { body?: string }): PullRequestInfo {
  return {
    number: p.number,
    url: p.url,
    title: p.title,
    state: p.state,
    head: p.head,
    base: p.base,
    mergeSha: p.mergeSha,
  };
}
