/**
 * Git provider abstraction (SPEC §4.2, §17.4, DECISIONS 4): the master creates project repos in a git server and
 * hands runs repo-scoped credentials. Built-ins (master): an external Gitea and `none` (no
 * provider configured); `FakeGitProvider` (`@vibem/shared/testing`) for unit tests.
 */
import type { TaskStatus } from '../schemas/task.js';
import type { RepoRulesetSpec, RepoSettingKey, RepoSettings, RepoSettingState } from '../schemas/repo-settings.js';
import type { GitIdentity } from '../git-identity.js';
import type { Extension } from './registry.js';

/** Registry name of the implementation (`gitea`, `none`, `fake`, or a plugin's name). */
export type GitProviderKind = string;

export interface GitProviderCapabilities {
  /** Can create/delete repos and seed files (false for `none`: projects get repos without remotes). */
  repos: boolean;
  /** Can issue repo-scoped credentials for runs. */
  scopedTokens: boolean;
  /** Can open pull requests (integration strategy `pull_request`, SPEC §17.13). */
  pullRequests: boolean;
  /** Can protect branches against pushes by anyone but the master (task 287). */
  branchProtection?: boolean;
  /** Can merge a branch into another on the server (post-run merge, SPEC §6.5, task 52). */
  merge?: boolean;
  /**
   * `mergeBranch` honours `sha` (VM-1405): it merges that commit of `head`, also after `head` moved on. Hosts without
   * it merge only a branch head.
   */
  mergeCommit?: boolean;
}

export { DEFAULT_GIT_IDENTITY, gitIdentityEnv, type GitIdentity } from '../git-identity.js';

/**
 * `mergeBranch` (task 52): merge `head` into `base` on the server. Providers that create the merge commit themselves
 * (built-in git, SSH and node-side merges) write it as `identity`; API merges are the provider account's.
 */
export interface MergeBranchInput {
  /** Repo name under the provider owner. */
  repo: string;
  head: string;
  base: string;
  /** Subject of a merge commit (fast-forwards create none). */
  title: string;
  /**
   * Delete `head` after a successful merge. A host that made `head` its default branch (the first branch pushed to an
   * empty repo) gets `base` as the default branch first. A failure never fails the merge: the result's `cleanup`.
   */
  deleteHead?: boolean;
  /** Author and committer of a merge commit (VM-1337: the project's `git.identity`); default {@link DEFAULT_GIT_IDENTITY}. */
  identity?: GitIdentity;
  /**
   * Always a merge commit, never a fast-forward (VM-1359: a pipeline git step merging `develop` into `main`). GitLab
   * follows the project's merge method (the default "merge commit" never fast-forwards, "fast-forward only" does); the
   * result says which.
   */
  noFastForward?: boolean;
  /**
   * Merge this commit instead of `head`'s tip (VM-1405: the commit a nightly gate tested, while `head` moved on);
   * `head` names the branch for messages. Only with `capabilities.mergeCommit`. It must be a commit of `head` (its tip
   * or an ancestor, VM-1788): any other commit answers `missing` and merges nothing.
   */
  sha?: string;
}

/** `createTag` (task VM-1359): a tag `name` at `ref` (a branch, tag or commit); annotated when `message` is set. */
export interface CreateTagInput {
  /** Repo name under the provider owner. */
  repo: string;
  name: string;
  ref: string;
  message?: string;
  /** Tagger of an annotated tag; default {@link DEFAULT_GIT_IDENTITY}. */
  identity?: GitIdentity;
}

export type CreateTagResult =
  /** `sha` = the tagged commit. */
  | { status: 'created'; sha: string }
  /** The tag exists already (never moved): `sha` = the commit it points at. */
  | { status: 'exists'; sha: string | null }
  /** The repo or `ref` does not exist. */
  | { status: 'missing'; message: string };

export type MergeBranchResult =
  /** `base` moved to the merge commit or, fast-forwarded, to `head`. */
  | { status: 'fast_forward' | 'merged'; sha: string | null; cleanup?: string }
  /** `head` adds nothing to `base`. `cleanup` (here and above): why `head` could not be deleted, a warning. */
  | { status: 'up_to_date'; cleanup?: string }
  /** `head` does not merge cleanly; `files` = the files it changes (the conflicts are among them). */
  | { status: 'conflict'; files: string[] }
  /**
   * The server does not let `head` into `base` (VM-2250): branch protection, a ruleset, a missing approval or check, no
   * right to merge. Nothing changed and no merge run can solve it; `message` = the server's text.
   */
  | { status: 'refused'; message: string }
  /** The repo, `head` or `base` does not exist. */
  | { status: 'missing'; message: string };

/**
 * `deleteMergedBranch` (task 300): delete `branch` only when `base` already contains its head. When `branch` is the
 * host's default branch, `base` becomes the default branch first.
 */
export interface DeleteMergedBranchInput {
  /** Repo name under the provider owner. */
  repo: string;
  branch: string;
  base: string;
}

/** `deleted`; `not_merged` = `branch` has commits `base` lacks (kept); `missing` = repo or a branch does not exist. */
export type DeleteMergedBranchResult = 'deleted' | 'not_merged' | 'missing';

/** `openPullRequest` (SPEC §17.13, task VM-21): a pull request of `head` into `base`; an open one for them is reused. */
export interface OpenPullRequestInput {
  /** Repo name under the provider owner. */
  repo: string;
  head: string;
  base: string;
  title: string;
  /** Markdown body: task summary, artifact links, test results. */
  body: string;
}

/** `ensureWebhook` (task VM-14): a repo webhook to the master, signed with `secret` (HMAC-SHA256 of the body). */
export interface EnsureWebhookInput {
  /** Repo name under the provider owner. */
  repo: string;
  url: string;
  secret: string;
  /** Provider event names (Gitea: `issues`, `issue_comment`, `pull_request`, `status`, …). */
  events: string[];
}

/** A pull request as the git server reports it. */
export interface PullRequestInfo {
  number: number;
  /** Web page of the pull request. */
  url: string;
  title: string;
  /** `merged` = closed by a merge; `closed` = closed without one. */
  state: 'open' | 'merged' | 'closed';
  head: string;
  base: string;
  /** Merge commit (or the fast-forwarded head) once merged. */
  mergeSha: string | null;
  /** Login of who opened it, where the host says. */
  author?: string;
  /** Its text (markdown); only `getPullRequest` reads it. */
  body?: string;
  /** Head commit, which names the checks of a fork's branch too; only `getPullRequest` reads it. */
  headSha?: string;
}

/** `listPullRequests` (task VM-1056). */
export interface ListPullRequestsOptions {
  /** open (default), closed (merged ones included) or all. */
  state?: 'open' | 'closed' | 'all';
  /** At most this many, newest first (default 30, capped at {@link PULL_LIST_MAX}). */
  limit?: number;
  /** Older ones, `limit` per page (default 1). */
  page?: number;
}
/** `listIssues`. */
export interface ListIssuesOptions {
  /** Changed since (ISO time). */
  since?: string;
  /** Default all. */
  state?: 'open' | 'closed' | 'all';
  /** Stop reading once this many are found (more may come back); default: everything the host pages through. */
  max?: number;
}
export const PULL_LIST_DEFAULT = 30;
export const PULL_LIST_MAX = 50;
/** The page size `listPullRequests` asks for: the limit within 1…{@link PULL_LIST_MAX}. */
export function pullListLimit(limit: number | undefined): number {
  return Math.min(PULL_LIST_MAX, Math.max(1, Math.floor(limit ?? PULL_LIST_DEFAULT)));
}

/** A conversation or review comment of a pull request or issue. */
export interface ProviderComment {
  /** Unique per repo and kind (`comment` and `review` ids are separate sequences). */
  id: number;
  kind: 'comment' | 'review';
  author: string;
  body: string;
  /** File a review comment is on (null for conversation comments). */
  path: string | null;
  /** Review verdict for `review` entries (`APPROVED`, `REQUEST_CHANGES`, `COMMENT`). */
  state: string | null;
  url: string | null;
  createdAt: string;
}

/**
 * One CI check of a commit (task VM-1356): a check run (GitHub Actions job) or a commit status. `state` is
 * `pending` while it runs (or was cancelled), `failure` for a failed, errored or timed-out check, `success` for a
 * passed, neutral or skipped one.
 */
export interface ProviderCheck {
  /** Check run name (the workflow job name) or status context. */
  name: string;
  state: 'pending' | 'success' | 'failure';
  url: string | null;
  /** Short reason (check run output title, status description); empty when none. */
  description: string;
  /** When it completed (ISO), where the host says; with `history` the newest completed run of a name decides. */
  completed_at?: string | null;
}

/** The CI checks of a branch's head commit (task VM-1356). */
export interface BranchChecks {
  sha: string;
  checks: ProviderCheck[];
}

/** An issue as the git server reports it (pull requests excluded). */
export interface ProviderIssue {
  number: number;
  title: string;
  body: string;
  state: 'open' | 'closed';
  labels: string[];
  url: string;
  author: string;
  /**
   * Trackers only: the author's account id, what `issueAuthor` and the daily limit go by (`author` is a display name
   * there); null = the tracker names no account. Absent for git providers, whose `author` is a unique login.
   */
  authorId?: string | null;
  /**
   * Trackers where the author can be set to someone else: the account that filed the issue, which nobody can change;
   * null = not known. The issue is trusted only as far as both. Absent = the author filed it.
   */
  creatorId?: string | null;
  updatedAt: string;
  /**
   * How far the provider trusts the author in this repo (task VM-1226, issue intake VM-843), when the issue itself says
   * so (GitHub's `author_association`); absent = not reported, ask `issueAuthor`. null = no relation to the repo.
   */
  authorTrust?: IssueAuthorTrust | null;
  /**
   * Trackers only (task VM-846): the task status the issue's tracker status maps to (the integration's status mapping);
   * absent/null = no mapping. Git providers leave it out (their issues are open or closed).
   */
  taskStatus?: TaskStatus | null;
}

/** An issue author's relation to the repo (task VM-1226): `contributor` = has merged pull requests there. */
export type IssueAuthorTrust = 'owner' | 'collaborator' | 'contributor';

/** What a provider knows about an issue author in a repo (task VM-1226): trust and merged pull requests (null = unknown). */
export interface IssueAuthorInfo {
  trust: IssueAuthorTrust | null;
  merged_prs: number | null;
}

export interface ProtectBranchesInput {
  /** Repo name under the provider owner. */
  repo: string;
  /** Branch names (a rule applies before the branch exists). */
  branches: string[];
}

/** A repository as the git server reports it. */
export interface RemoteRepo {
  /** Owner (organisation or user) of the repo on the server. */
  owner: string;
  name: string;
  /** `owner/name`. */
  fullName: string;
  /** HTTP(S) clone URL. */
  cloneUrl: string;
  /** What the server itself gives as its clone URL, where the integration's own address replaces it (VM-3182). */
  advertisedCloneUrl?: string;
  /** SSH clone URL (empty when the server has SSH disabled). */
  sshUrl: string;
  /** Web page of the repo. */
  htmlUrl: string;
  defaultBranch: string;
  private: boolean;
  /** True while the repo has no commits. */
  empty: boolean;
}

export interface CreateRepoInput {
  name: string;
  description?: string;
  /** Default true: project repos are private. */
  private?: boolean;
  /** Default `main`. */
  defaultBranch?: string;
  /** Create an initial commit so the default branch exists (default false: the master seeds the repo itself). */
  autoInit?: boolean;
}

export type RepoAccess = 'read' | 'write';

export interface ScopedTokenInput {
  /** Stable principal name the credentials belong to (e.g. the project slug); one machine account per principal. */
  principal: string;
  /** Repos (names under the provider owner) the principal may reach, with the access level. */
  repos: { name: string; access: RepoAccess }[];
  /** Token label; an existing token with the same label is replaced. */
  tokenName: string;
  /**
   * Token scope. Default: `write` when any repo has write access, else `read`. `read` gives a read-only token even
   * when the account has write access to some repos (run containers get one, the node keeps the push token, task 238).
   */
  scope?: RepoAccess;
}

export interface ScopedToken {
  /** Login of the machine account on the git server. */
  username: string;
  tokenName: string;
  /** Token secret: store it in the vault, never log it. */
  token: string;
}

/** A principal's machine account as the provider sees it ({@link GitProvider.machineAccount}, task VM-795). */
export interface MachineAccount {
  /** Login of the machine account (`vibem-<slug>`). */
  username: string;
  /** The account exists on the server (it is created by the first token issued for the principal). */
  exists: boolean;
  /** When the account was created, when the provider knows it. */
  createdAt?: string | null;
  /** Tokens the account holds now, when the provider can tell without side effects (null: unknown). */
  tokens?: number | null;
}

/** A file written by {@link GitProvider.seedFiles}. */
export interface SeedFile {
  /** Repo-relative path with `/` separators. */
  path: string;
  content: string;
}

export interface SeedInput {
  /** Repo name under the provider owner. */
  repo: string;
  files: SeedFile[];
  message: string;
  /** Branch to commit to (created in an empty repo); default `main`. */
  branch?: string;
  author?: { name: string; email: string };
}

export interface CommitFilesInput {
  /** Repo name under the provider owner. */
  repo: string;
  /** Files to create or overwrite (repo-relative paths with `/`). */
  files: SeedFile[];
  message: string;
  /** Branch to commit to (created in an empty repo); default `main`. */
  branch?: string;
  /** Author and committer (VM-1337: the project's `git.identity`); default {@link DEFAULT_GIT_IDENTITY}. */
  author?: GitIdentity;
}

export interface CommitFilesResult {
  /** Sha of the new commit; null when every file already had this content (nothing committed). */
  commit: string | null;
  /** Paths that changed. */
  changed: string[];
}

/** {@link GitProvider.readFile} (task VM-24): one file of a branch. */
export interface ReadFileInput {
  /** Repo name under the provider owner. */
  repo: string;
  /** Repo-relative path with `/` separators. */
  path: string;
  /** Default `main`. Hosts that run CI workflows (GitHub) also take a commit sha: the file as of that commit. */
  branch?: string;
}

export interface RepoFile {
  /** UTF-8 content. */
  content: string;
  /** Git blob sha of the content. */
  sha: string;
}

/** A completed CI workflow run (VM-1421). */
export interface WorkflowRunInfo extends Pick<CiRunInfo, 'event' | 'head_repo' | 'fork'> {
  /** The host's id of the run. */
  id: string;
  /** Which attempt completed, from 1: a rerun keeps the id (VM-2469); absent when the host does not say. */
  attempt?: number | undefined;
  /** The workflow's name. */
  name: string;
  /** The workflow's file name (GitHub: `nightly.yml` of `.github/workflows/nightly.yml`; VM-1710), when the host says. */
  file?: string | undefined;
  branch: string;
  sha: string;
  /** success, failure, cancelled, skipped, timed_out, … (the host's word). */
  conclusion: string;
  url: string;
  completed_at: string;
  /** Names of the jobs that failed (failure only; may be empty when the host did not say). */
  failed_jobs: string[];
}

/** Which completed workflow runs to read (VM-1421, VM-2394). */
export interface WorkflowRunsQuery {
  branch?: string;
  /** Only runs completed at or after this time. */
  since?: string;
  /** Only runs of the workflow with this file name (`nightly.yml`); a host that does not know it lists all runs. */
  workflow?: string;
  /** Only the run with this id, whenever it completed; the other filters do not apply. */
  run?: string;
  /** Asked before a run costs further calls (its failed jobs); a run it refuses is left out. */
  wanted?: (run: Omit<WorkflowRunInfo, 'failed_jobs'>) => boolean;
}

/** A CI workflow run in any state (VM-1470: `vibem ci ls|run|wait`, the `ci.*` integration ops). */
export interface CiRunInfo {
  /** The host's id of the run. */
  id: string;
  /** The workflow's name (`Nightly`). */
  workflow: string;
  /** The workflow file in the repo (`.github/workflows/nightly.yml`); empty when the host does not say. */
  path: string;
  /** The run's title (often the head commit's message). */
  title: string;
  branch: string;
  sha: string;
  /** What started it: push, schedule, workflow_dispatch, … */
  event: string;
  /** The repo the run's code came from (`owner/name`), when the host says. */
  head_repo?: string;
  /**
   * The code came from another repo than the one the run belongs to: a pull request from a fork (VM-1538: its output is
   * untrusted). Absent when the host does not say.
   */
  fork?: boolean;
  /** Who started it (the host's login), when the host says. */
  actor?: string;
  /** queued, in_progress, waiting, requested, pending or completed (the host's word). */
  status: string;
  /** success, failure, cancelled, skipped, timed_out, … once completed, else null. */
  conclusion: string | null;
  url: string;
  created_at: string;
  started_at: string | null;
  updated_at: string;
  /** Seconds from start to the last update once completed, else null. */
  duration_s: number | null;
  attempt: number;
  /** Names of the jobs that failed (one run read with `ciRun` and a failing conclusion; else empty). */
  failed_jobs: string[];
}

/** A job of a CI workflow run (VM-1382: `vibem ci logs`). */
export interface CiJobInfo {
  /** The host's id of the job (its log is read by it). */
  id: string;
  name: string;
  status: string;
  conclusion: string | null;
  url: string;
  started_at: string | null;
  completed_at: string | null;
  /** The first step that failed, when the host says. */
  failed_step: string | null;
}

/** A job with its log as `ci.logs` answers it (`log`: none = the host has no log, e.g. still running or expired). */
export interface CiJobLog extends CiJobInfo {
  log: 'ok' | 'none';
  /** Lines of the whole log. */
  lines: number;
  tail: string;
  highlights: string[];
  /** With `first_error` (VM-2838): the number of the first line in `tail`, and the first error's (null: none found). */
  from?: number;
  error_line?: number | null;
}

/** A file package a CI workflow run kept (VM-3094: `vibem ci artifacts`); a zip at the host. */
export interface CiArtifactInfo {
  /** The host's id (the content is read by it). */
  id: string;
  name: string;
  /** Bytes of the zip. */
  size: number;
  /** The host deleted the content (the entry stays listed). */
  expired: boolean;
  created_at: string | null;
  expires_at: string | null;
}

/** An annotation of a check run (VM-1469: `::error`/`::warning` of a CI step, e.g. one per failed e2e test). */
export interface CheckAnnotation {
  /** failure, warning or notice (GitHub's word). */
  level: string;
  /** File path (GitHub puts `.github` for annotations without one). */
  path: string;
  line: number | null;
  title: string;
  message: string;
}

/** One rule of a repository ruleset (VM-1769), as the host names it (`deletion`, `pull_request`, `required_status_checks`). */
export interface RepoRule {
  type: string;
  /** The rule's settings as the host gives them (required checks, review counts, …); absent when it has none. */
  parameters?: Record<string, unknown>;
}

/** Branch protection of one branch as the provider's identity sees it (VM-2184). */
export interface BranchPushAccess {
  /** Any protection (protected branch, ruleset) applies to the branch. */
  protected: boolean;
  /** The provider's identity may push to it; null when the host does not tell (GitHub: protection read only). */
  canPush: boolean | null;
  /** What protects it, in the host's words (rule name, `push: maintainers`, …); absent when unknown. */
  rule?: string;
}

/** What a provider is asked to set: {@link RepoSettings} with the secrets' plain values, never to be put in a message. */
export type RepoSettingChanges = Omit<RepoSettings, 'secrets' | 'rulesets'> & {
  secrets?: Record<string, string | null>;
  /** Complete ones: what the caller left out is filled in from the host. */
  rulesets?: RepoRulesetSpec[];
};

/** A setting `changeRepoSettings` did not apply (VM-3118): `failed` = no clear answer, or not tried after one. */
export interface RepoSettingFailure {
  setting: RepoSettingKey;
  /** The variable, secret or ruleset. */
  name?: string;
  outcome: 'refused' | 'failed';
  /** The host's words. */
  reason: string;
}

/** A repository ruleset (VM-1769: `vibem repo rulesets`, op `repo.rulesets`; GitHub rulesets). */
export interface RepoRuleset {
  id: string;
  name: string;
  /** branch, tag or push. */
  target: string;
  /** active, evaluate or disabled. */
  enforcement: string;
  /** Where it is defined: `Repository acme/shop`, `Organization acme`. */
  source: string;
  /** Ref patterns it applies to (`~DEFAULT_BRANCH`, `refs/heads/release/*`, `~ALL`). */
  include: string[];
  exclude: string[];
  rules: RepoRule[];
  /** Who may bypass it: `<actor type> <id> (<mode>)`, e.g. `RepositoryRole 5 (always)`. */
  bypass: string[];
}

/** A started workflow (VM-1470): the run when the host names it (at once or by a lookup right after), else null. */
export interface CiDispatchResult {
  workflow: string;
  ref: string;
  run: CiRunInfo | null;
  /** The workflow's runs page, for when `run` is null. */
  runs_url: string;
}

export interface GitProviderStatus {
  kind: GitProviderKind;
  ok: boolean;
  url?: string;
  owner?: string;
  version?: string;
  error?: string;
  /**
   * Gitea (task VM-64): `admin` = the token's user is a site admin (machine accounts, per-run tokens); `regular` = a
   * normal user token (repos, branch protection and merges work; per-run tokens do not, see `degraded`).
   */
  mode?: 'admin' | 'regular';
  /** What does not work in this mode, in plain words (empty or absent = nothing). */
  degraded?: string[];
  /** GitHub App (VM-1420): each permission with its required and granted level and the feature it serves. */
  permissions?: GitProviderPermission[];
  /** GitHub App (VM-1420): the events VibeMachine reacts to and whether the App subscribes to them. */
  app_events?: { name: string; subscribed: boolean; feature: string }[];
  /** A personal token (VM-1420): its classic scopes, or that a fine-grained token's permissions cannot be listed. */
  permissions_note?: string;
}

/** One permission of a provider's permission check (VM-1420; the shape of `IntegrationPermission`). */
export interface GitProviderPermission {
  name: string;
  required: string;
  granted: string | null;
  ok: boolean;
  feature: string;
}

export type GitProviderErrorCode =
  'not_configured' | 'unauthorized' | 'exists' | 'not_found' | 'invalid' | 'unavailable';

/** Provider failure. Messages never contain tokens or passwords. */
export class GitProviderError extends Error {
  constructor(
    public readonly code: GitProviderErrorCode,
    message: string,
    public readonly status?: number,
    /** `unknown`: the request may have taken effect although it failed (no answer, or a 5xx to a change; VM-3164). */
    public readonly outcome?: 'unknown',
  ) {
    super(message);
    this.name = 'GitProviderError';
  }
}

export interface GitProvider extends Extension<GitProviderCapabilities> {
  readonly name: GitProviderKind;
  /** Base URL when the provider knows it without a check (the built-in provider: `<master>/git/`). */
  readonly url?: string;
  /** Reachability + credentials check (never throws). */
  check(): Promise<GitProviderStatus>;
  /** Creates a repo under the provider owner; `exists` error when the name is taken. */
  createRepo(input: CreateRepoInput): Promise<RemoteRepo>;
  /** Repo under the provider owner, or null. */
  getRepo(name: string): Promise<RemoteRepo | null>;
  /**
   * The repo a name leads to now, or null: like {@link getRepo}, following the redirect a provider keeps for a renamed
   * or transferred repo (VM-2312: its pull requests and issues keep their numbers). Absent = names lead nowhere else.
   */
  resolveRepo?(name: string): Promise<RemoteRepo | null>;
  /**
   * The repo's settings at the host (VM-3118), or null when it does not exist. A setting left out is unsupported
   * there; one the host has but does not show is `unreadable`. Topics are sorted. With `only` at least those are read.
   * Together with {@link changeRepoSettings}; absent = none.
   */
  repoSettings?(name: string, only?: readonly RepoSettingKey[]): Promise<RepoSettingState[] | null>;
  /**
   * Changes the named settings and no other, each as far as the host allows: what it refuses is in the answer and does
   * not stop the rest. Never throws for a refusal.
   */
  changeRepoSettings?(name: string, changes: RepoSettingChanges): Promise<RepoSettingFailure[]>;
  /** Deletes a repo under the provider owner; false when it did not exist. */
  deleteRepo(name: string): Promise<boolean>;
  /** Commits new files in one commit (also into an empty repo, creating the branch). */
  seedFiles(input: SeedInput): Promise<void>;
  /** Creates or overwrites files in one commit; unchanged files are skipped (no commit when nothing changed). */
  commitFiles(input: CommitFilesInput): Promise<CommitFilesResult>;
  /**
   * Reads one file of a branch (task VM-24, config as code); null when the repo, the branch or the file does not
   * exist. Providers without it cannot sync `.vibemachine/project.yaml`.
   */
  readFile?(input: ReadFileInput): Promise<RepoFile | null>;
  /**
   * Issues a token that reaches exactly the listed repos: a dedicated machine account per principal is created (or
   * reused), granted collaborator access to those repos and given a fresh token; access to repos no longer listed
   * is removed.
   */
  issueScopedToken(input: ScopedTokenInput): Promise<ScopedToken>;
  /** Deletes the principal's tokens with these labels (missing ones are fine); the account itself stays. */
  revokeScopedTokens(principal: string, tokenNames: readonly string[]): Promise<void>;
  /** Deletes the principal's machine account and with it every token it holds; false when it did not exist. */
  revokePrincipal(principal: string): Promise<boolean>;
  /**
   * The principal's machine account (task VM-795), read without side effects; null when this provider (or the
   * token's mode, e.g. a Gitea regular-mode token) has no machine accounts. Absent = no machine accounts either.
   */
  machineAccount?(principal: string): Promise<MachineAccount | null>;
  /**
   * The provider's own identity for git over http(s) (task 335: the master fetches a hosted repo to push it to a
   * mirror); null when it has none. Never log the password.
   */
  gitCredential?(): Promise<{ username: string; password: string } | null>;
  /**
   * True when {@link gitCredential} expires within a session (a GitHub App installation token lives an hour, VM-1355):
   * nodes then reach the provider's repos through the master's git proxy, which reads the credential per request,
   * instead of holding a copy that is stale by the post-run push. Absent = it does not expire.
   */
  gitCredentialExpires?(): boolean;
  /**
   * Protects branches (task 287): no force push or deletion, and only the provider's own identity (the admin account
   * the master acts as — merges, seeding) may push; machine accounts of runs cannot, whatever their token. Idempotent.
   */
  protectBranches?(input: ProtectBranchesInput): Promise<void>;
  /**
   * Merges `head` into `base` on the server (task 52): fast-forward when possible, else a merge commit; a conflict
   * changes nothing. Only with `capabilities.merge`.
   */
  mergeBranch?(input: MergeBranchInput): Promise<MergeBranchResult>;
  /**
   * Deletes a branch whose head `base` already contains (task 300: a conflicting run branch after a merge run merged
   * it); a branch with commits of its own is kept. Only with `capabilities.merge`.
   */
  deleteMergedBranch?(input: DeleteMergedBranchInput): Promise<DeleteMergedBranchResult>;
  /**
   * Opens a pull request of `head` into `base` (integration strategy `pull_request`, SPEC §17.13, task VM-21); an open
   * one for the same branches is reused (its body updated). Only with `capabilities.pullRequests`.
   */
  openPullRequest?(input: OpenPullRequestInput): Promise<PullRequestInfo>;
  /** A pull request by number; null when it does not exist. */
  getPullRequest?(repo: string, number: number): Promise<PullRequestInfo | null>;
  /**
   * Pull requests of a repo, newest first (task VM-1056, op `pr.list`): `state` open (default), closed (merged ones
   * included) or all; at most `limit` (default 30, at most 50), older ones by `page`.
   */
  listPullRequests?(repo: string, opts?: ListPullRequestsOptions): Promise<PullRequestInfo[]>;
  /** Conversation comments and review comments of a pull request or issue, oldest first. */
  listComments?(repo: string, number: number, opts?: { pullRequest?: boolean }): Promise<ProviderComment[]>;
  /** Issues of a repo (no pull requests), open and closed, most recently updated first. */
  listIssues?(repo: string, opts?: ListIssuesOptions): Promise<ProviderIssue[]>;
  /** One issue by number (task VM-1056, op `issue.get`); null when it does not exist or is a pull request. */
  getIssue?(repo: string, number: number): Promise<ProviderIssue | null>;
  /**
   * The trust of an issue author in a repo and their merged pull requests there (task VM-1226): the repo owner,
   * a collaborator or member of the owning organisation, else a contributor when they have merged pull requests.
   * Callers cache it per author for a sync pass. Trackers take the issue's `authorId` as `login`.
   */
  issueAuthor?(repo: string, login: string): Promise<IssueAuthorInfo>;
  /** Comments on an issue or pull request, then closes it when `close` is set. */
  commentIssue?(
    repo: string,
    number: number,
    body: string,
    opts?: {
      close?: boolean;
      /** Trackers: the task status the closing reports (picks the tracker status). */ status?: TaskStatus;
    },
  ): Promise<void>;
  /** Comments on a pull request (op `pr.comment`), also where an issue may have the same number (GitLab). */
  commentPullRequest?(repo: string, number: number, body: string): Promise<void>;
  /**
   * Creates the repo's webhook to `url`, or updates the one already pointing there (secret and events); returns which
   * events the server accepted (older servers lack some, e.g. `workflow_job`).
   */
  /** Head commit of a branch; null when it does not exist (task VM-14: which branch a commit status is about). */
  branchHead?(repo: string, branch: string): Promise<string | null>;
  /**
   * The CI checks of a branch's head commit (task VM-1356): what the provider sync polls on `merge_to` and the
   * default branch where webhooks cannot reach the master. Null when the branch does not exist.
   */
  branchChecks?(repo: string, branch: string): Promise<BranchChecks | null>;
  /**
   * Completed CI workflow runs of a repo (VM-1421: GitHub Actions; follow-ups `ci:<workflow>`), newest first: on
   * `branch` when given, completed at or after `since`; failing ones with their failed jobs' names.
   */
  workflowRuns?(repo: string, opts: WorkflowRunsQuery): Promise<WorkflowRunInfo[]>;
  /**
   * CI workflow runs of a repo in any state, newest first (VM-1470: GitHub Actions): of one `workflow` (file name like
   * `nightly.yml` or its id), on `branch` and of the head commit `sha` when given, at most `limit` (default 20, max 100);
   * `page` (from 1) reads the older ones, `limit` per page (VM-2838).
   */
  ciRuns?(
    repo: string,
    opts: { workflow?: string; branch?: string; sha?: string; limit?: number; page?: number },
  ): Promise<CiRunInfo[]>;
  /** The jobs of a CI workflow run (latest attempt), in the host's order (VM-1382). */
  ciJobs?(repo: string, runId: string): Promise<CiJobInfo[]>;
  /**
   * A CI job's whole log as text (VM-1382; GitHub: needs Actions: Read); null when the host has none (still running,
   * expired).
   */
  ciJobLog?(repo: string, jobId: string): Promise<string | null>;
  /** The artifacts a CI workflow run kept, expired ones included (VM-3094; GitHub: needs Actions: Read). */
  ciArtifacts?(repo: string, runId: string): Promise<CiArtifactInfo[]>;
  /**
   * The zip of a CI artifact as a stream (VM-3094), read only as fast as the caller takes it; null when the host has
   * none any more. The provider's token goes to the provider's API only, never to the storage a redirect names.
   */
  ciArtifactZip?(repo: string, artifactId: string): Promise<AsyncIterable<Uint8Array> | null>;
  /**
   * The annotations of a check run (VM-1469; GitHub: an Actions job's check run has the job's id), at most 50; empty
   * when there are none. Needs only read access to checks.
   */
  checkAnnotations?(repo: string, checkRunId: string): Promise<CheckAnnotation[]>;
  /** One CI workflow run with its failed jobs when it failed; null when the host does not know it. */
  ciRun?(repo: string, id: string): Promise<CiRunInfo | null>;
  /**
   * Starts a workflow that has a manual trigger (GitHub: `workflow_dispatch`) on `ref` with `inputs` (VM-1470). Needs
   * the host's permission to run workflows (GitHub: repository permission Actions: Read and write). A failure after
   * which the workflow may run anyway has `outcome: 'unknown'` (VM-3164).
   */
  dispatchWorkflow?(
    repo: string,
    input: { workflow: string; ref: string; inputs?: Record<string, string> },
  ): Promise<CiDispatchResult>;
  /**
   * Runs a completed CI workflow run again (VM-3073), all its jobs or with `failed` only the failed ones and those that
   * depend on them; answers the run as the host shows it right after. Needs the same permission as a start.
   */
  rerunWorkflow?(repo: string, id: string, opts?: { failed?: boolean }): Promise<CiRunInfo | null>;
  /**
   * Stops a CI workflow run, also steps that would run after a cancel where the host can (VM-3163). Resolves when the
   * host took the cancel; an error when it did not, also for a run that is completed. Same permission as a start.
   */
  cancelWorkflow?(repo: string, id: string): Promise<void>;
  /**
   * The CI checks of the commit `ref` names (a branch, tag or commit; task VM-1359, the pipeline `git` step's
   * `check_ci`); null when the ref does not exist. `history` (VM-1563): every run of each check, not only the newest
   * (GitHub: `filter=all`), so a completed run counts while a newer one of the same name still runs; hosts that keep
   * one result per name ignore it. The answer is complete: checks the token may not read, or too many to read, are an
   * error, as no checks count as green (VM-2463). `partial` takes what can be read, for a caller that only
   * wants the commit. Without either, a check that a newer completed run of the same workflow answered again counts by
   * that run only (GitHub, VM-3073).
   */
  commitChecks?(
    repo: string,
    ref: string,
    opts?: { history?: boolean; partial?: boolean },
  ): Promise<BranchChecks | null>;
  /**
   * The newest commits of a branch (VM-1405), newest first, at most `limit` (≤ 100): first parents where the host can
   * tell (built-in git), else its commit list. Null when the branch does not exist.
   */
  recentCommits?(repo: string, ref: string, limit: number): Promise<string[] | null>;
  /** Creates a tag (task VM-1359); an existing tag is never moved (`exists`). */
  createTag?(input: CreateTagInput): Promise<CreateTagResult>;
  /** The commit a tag points at (annotated tags dereferenced); null when it does not exist (task VM-1359). */
  tagSha?(repo: string, name: string): Promise<string | null>;
  /**
   * The tags at the commit `sha` (VM-1846: the pipeline `git` step's `wait_ci` names the nightly pre-release tag the
   * Images run wrote), sorted by name; annotated tags dereferenced. Empty when there are none.
   */
  tagsAt?(repo: string, sha: string): Promise<string[]>;
  /** The address of the published release of a tag (VM-3119: what `wait_ci` reports); null without one. */
  releaseUrl?(repo: string, tag: string): Promise<string | null>;
  /**
   * The repository rulesets (VM-1769; GitHub rulesets, the organisation's that apply included), with their rules; only
   * those that apply to `branch` when given. Needs read access to the repo's administration settings where the host
   * asks for it.
   */
  rulesets?(repo: string, opts?: { branch?: string }): Promise<RepoRuleset[]>;
  /**
   * Whether the provider's own identity (the user VibeMachine acts as) may push to `branch` (VM-2184, repo "Test
   * access"): branch protection read through the API, nothing written. Null when the branch does not exist.
   */
  branchPushAccess?(repo: string, branch: string): Promise<BranchPushAccess | null>;
  ensureWebhook?(input: EnsureWebhookInput): Promise<{ status: 'created' | 'updated'; events: string[] }>;
  /**
   * Asks the provider to deliver a harmless test event to the repo's webhook with this URL now (VM-2195: Gitea's test
   * delivery, a push of the head with before = after; GitHub's `ping`). False when there is no such hook. Providers
   * whose test re-sends a real event (GitLab) leave it out.
   */
  pingWebhook?(input: { repo: string; url: string }): Promise<boolean>;
}

/** Provider used when none is configured: every operation fails with `not_configured`. */
export class NoGitProvider implements GitProvider {
  readonly name = 'none';
  readonly capabilities = { repos: false, scopedTokens: false, pullRequests: false };
  check(): Promise<GitProviderStatus> {
    return Promise.resolve({ kind: 'none', ok: false, error: 'no git provider configured' });
  }
  createRepo(): Promise<RemoteRepo> {
    return Promise.reject(notConfigured());
  }
  getRepo(): Promise<RemoteRepo | null> {
    return Promise.reject(notConfigured());
  }
  deleteRepo(): Promise<boolean> {
    return Promise.reject(notConfigured());
  }
  seedFiles(): Promise<void> {
    return Promise.reject(notConfigured());
  }
  commitFiles(): Promise<CommitFilesResult> {
    return Promise.reject(notConfigured());
  }
  issueScopedToken(): Promise<ScopedToken> {
    return Promise.reject(notConfigured());
  }
  revokeScopedTokens(): Promise<void> {
    return Promise.reject(notConfigured());
  }
  revokePrincipal(): Promise<boolean> {
    return Promise.reject(notConfigured());
  }
}

function notConfigured(): GitProviderError {
  return new GitProviderError('not_configured', 'no git provider configured (set VIBEM_GITEA_URL)');
}
