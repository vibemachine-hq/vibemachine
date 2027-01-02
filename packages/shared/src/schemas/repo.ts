import { z } from 'zod';
import { LINE_CONTROL_CHARS, NonEmptyString, Ulid, Version } from './common.js';
import { named } from './registry.js';
import { IntegrationPermissionCheck } from './integration.js';
import { SecretInput, SecretName } from './misc.js';
import { agentBranchPatternProblem } from '../format/run-branch.js';

/** SPEC §4.2 */
export const REPO_ROLES = ['workspace', 'code', 'reference'] as const;
export const RepoRole = named('RepoRole', z.enum(REPO_ROLES));
export type RepoRole = z.infer<typeof RepoRole>;

export const DEFAULT_AGENT_BRANCH_PATTERN = 'vibem/run-{run}';

/**
 * How a run's branch reaches `merge_to` (SPEC §17.13, task VM-21): `direct` merges it after the run; `pull_request`
 * opens a pull request in the git provider instead, which the owner reviews and merges (needs `pull_requests`).
 */
export const REPO_INTEGRATIONS = ['direct', 'pull_request'] as const;
export const RepoIntegration = named('RepoIntegration', z.enum(REPO_INTEGRATIONS));
export type RepoIntegration = z.infer<typeof RepoIntegration>;

const noControl = (max: number) =>
  z
    .string()
    .max(max)
    .refine((s) => !LINE_CONTROL_CHARS.test(s), { message: 'Must not contain control characters' });

/** Git branch name (git check-ref-format rules, simplified): no spaces, `..`, `~^:?*[\`, leading `-`/`/`, `.lock`. */
export const BranchName = z
  .string()
  .min(1)
  .max(200)
  // eslint-disable-next-line no-control-regex -- git forbids control characters in ref names
  .regex(/^(?![-/.])(?!.*(?:\.\.|\/\/|@\{|\/\.|\.lock$|\/$|\.$))[^\x00-\x20\x7f~^:?*[\\]+$/, 'invalid branch name');
const RepoName = NonEmptyString.max(64);
/**
 * A provider ref `<provider>:owner/repo` (task VM-48): the prefix is a git provider's name (`home-gitea`) or kind
 * (`gitea`). The master resolves it to the project's provider clone URL on save; null for anything else.
 */
export function parseProviderRef(remote: string): { provider: string; owner: string; repo: string } | null {
  const m = /^([a-z][a-z0-9-]{0,39}):([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)$/.exec(remote);
  return m ? { provider: m[1]!, owner: m[2]!, repo: m[3]! } : null;
}

/**
 * Why a repo remote is refused (task 235), or undefined when it is fine: http(s) URLs (no password in the URL),
 * `ssh://` and `user@host:path`, or a provider ref like `gitea:owner/repo` /
 * `<provider-name>:owner/repo`; never local paths, `file://` or git
 * remote helpers (`ext::…` runs commands on the node). Empty = no remote yet.
 */
export function repoRemoteProblem(remote: string): string | undefined {
  if (remote === '') return undefined;
  if (/^[A-Za-z][A-Za-z0-9+.-]*::/.test(remote)) return 'git remote helpers (<transport>::…) are not allowed';
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//.exec(remote)?.[1]?.toLowerCase();
  if (scheme) {
    if (!['http', 'https', 'ssh', 'git+ssh', 'ssh+git'].includes(scheme)) {
      return `remote scheme ${scheme}:// is not allowed (http, https or ssh)`;
    }
    let u: URL;
    try {
      u = new URL(remote);
    } catch {
      return 'invalid remote URL';
    }
    if (!u.hostname) return 'remote URL needs a host';
    // ssh would read `-oProxyCommand=…` as an option (CVE-2017-1000117 class, task 244).
    if (u.hostname.startsWith('-') || /^(?:-|%2d)/i.test(u.username)) {
      return 'remote host and user must not start with "-"';
    }
    if (u.password) return 'put credentials in the vault, not in the remote URL';
    return undefined;
  }
  const ref = parseProviderRef(remote);
  if (ref) {
    // Resolved to <base>/<owner>/<repo>.git: dot segments would walk the provider's paths (task 244).
    if ([ref.owner, ref.repo].some((seg) => /^\.+$/.test(seg)))
      return 'provider ref owner/repo must not be "." or ".."';
    return undefined;
  }
  const scp = /^([A-Za-z0-9._-]+)@([A-Za-z0-9.-]+):[^:\s]+$/.exec(remote);
  if (scp) {
    if (scp[1]!.startsWith('-') || scp[2]!.startsWith('-')) return 'remote host and user must not start with "-"';
    return undefined;
  }
  return 'expected an http(s) or ssh URL, user@host:path, or a provider ref like gitea:owner/repo';
}

const RepoRemote = noControl(500).superRefine((s, ctx) => {
  const problem = repoRemoteProblem(s);
  if (problem) ctx.addIssue({ code: 'custom', message: problem });
});
const RepoPath = NonEmptyString.max(255);
/** Name of a vault secret (the remote's credential). */
const SecretRef = SecretName;
const RemoteNames = z.array(NonEmptyString.max(100)).max(20);
/** Branch pattern for run branches; must contain `{run}` so every run gets its own branch. */
const AgentBranchPattern = NonEmptyString.max(200).superRefine((s, ctx) => {
  const problem = agentBranchPatternProblem(s);
  if (problem) ctx.addIssue({ code: 'custom', message: problem });
});

/**
 * A push-only mirror of a repo (SPEC §17.33, task 335): VibeMachine pushes branches there, never fetches from it.
 * Auto pushes of a public mirror are gated like `push_public`; `auto` pushes after every merge into `merge_to`.
 */
export const RepoMirror = named(
  'RepoMirror',
  z.object({
    /** Unique per repo: letters, digits, `.`, `_`, `-`. */
    name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/, 'expected letters, digits, ".", "_" or "-"'),
    /** http(s) URL of the mirror (ssh mirrors come with deploy keys, task 323). */
    url: noControl(500).regex(/^https?:\/\/[^\s@/]+\//i, 'expected an http(s) URL without a password'),
    /** Vault secret with the mirror's credential (`user:password` or a token); null = anonymous. */
    credential: SecretName.nullable().default(null),
    /** Push `merge_to` after every merge (through the `push_public` gate when that gate is on). */
    auto: z.boolean().default(false),
    /**
     * A public mirror (task VM-1365; absent = true): its auto pushes go through the `push_public` gate. `false` for a
     * private backup mirror, pushed without asking (the pre-push scan still runs).
     */
    public: z.boolean().optional(),
    /**
     * A one-way mirror (task VM-1561; absent = false): a branch that diverged on the mirror is overwritten with the
     * source's (force with lease), and the dropped commits go to the job log and the activity log
     * (`repo.mirror_reset`). Without it a diverged mirror fails the push and asks the owner (gate `mirror_reset`).
     */
    force: z.boolean().optional(),
  }),
);
export type RepoMirror = z.infer<typeof RepoMirror>;
/** A mirror on write: `credential` may be pasted (`{"value"}`) or picked (`{"secret"}`) in place (task VM-68). */
export const RepoMirrorInput = RepoMirror.extend({ credential: SecretInput.nullable().default(null) });
export type RepoMirrorInput = z.infer<typeof RepoMirrorInput>;
const RepoMirrors = z
  .array(RepoMirrorInput)
  .max(10)
  .refine((ms) => new Set(ms.map((m) => m.name.toLowerCase())).size === ms.length, {
    message: 'mirror names must be unique',
  });

export const Repo = named(
  'Repo',
  z.object({
    id: Ulid,
    version: Version,
    project_id: Ulid,
    name: NonEmptyString,
    role: RepoRole,
    /** Git provider ref or URL. */
    remote: z.string(),
    /**
     * The git integration that hosts this repo when it is not the project's (VM-3117); null = the project's
     * `git_provider`. Set when the repo is added. Absent from an older master.
     */
    host: z.string().nullable().optional(),
    /** Relative mount path in the workspace; the workspace repo is ".". */
    path: z.string(),
    default_branch: z.string(),
    readonly: z.boolean(),
    /** Remote names agents may push to. */
    push_allow: z.array(z.string()),
    push_deny: z.array(z.string()),
    agent_branch_pattern: z.string(),
    /** Branch run branches are merged into (defaults to `default_branch`). */
    merge_to: z.string(),
    /**
     * Vault secret holding the credential of a remote that is not on the git provider (SPEC §17.33, task 332):
     * `user:password` or a bare token. Only the node uses it (fetch, push, merges); runs never see it. Null = none.
     */
    credential: z.string().nullable(),
    /** Push-only mirror remotes (task 335). */
    mirrors: z.array(RepoMirror),
    /** `direct` (merge after the run) or `pull_request` (open a pull request; SPEC §17.13, task VM-21). */
    integration: RepoIntegration,
    /** Issues of this repo on the git provider become tasks, and closing a synced task closes its issue (VM-21). */
    issue_sync: z.boolean(),
    /**
     * Read-only. Whether the project's runs get git-provider access to this repo (scoped tokens, provider merges,
     * branch protection, task 414): true when the provider provisioned the repo for the project or the owner set its
     * remote; repos a controller added never get it.
     */
    provider_access: z.boolean(),
    /**
     * Read-only (VM-2270). The remote was set by the owner or provisioned; integration calls and pipeline git steps
     * act only on such repos. False for a remote a controller added, until the owner sets it again. Absent from an
     * older master.
     */
    remote_trusted: z.boolean().optional(),
    /**
     * Read-only (VM-2272). The owner set the repo's name; only then does the name pick an entry of an issue tracker's
     * `projects` setting. False for a name a controller chose, until the owner sets it. Absent from an older master.
     */
    name_trusted: z.boolean().optional(),
    /**
     * Only in the answer of an add or change (task VM-69): what the remote lacks — `remote_empty` (no branches yet:
     * the first run starts without history and its merge creates the branch) or `branch_missing` (the default or merge
     * branch does not exist there). Never stored. `credential_dropped` (VM-1380): the change moved the remote to
     * another host (scheme, host or port) and removed the old host's `credential` (a call that sets one keeps it).
     * `links_dropped` (VM-2312): the remote is another repository now, so the pull request and issue links of the old
     * one were removed and the tasks waiting for its pull requests went back to ready.
     * `ssh_key_missing` (VM-2176): an ssh remote without its own key: the project deploy key is used, which the remote
     * must know (for a controller the message says how to ask the owner for a key). `clone_host_unreachable` (VM-3176):
     * the clone URL its git host gives does not answer from the master; the message has the cause and the fix.
     */
    warnings: z
      .array(
        z.object({
          code: z.enum([
            'remote_empty',
            'branch_missing',
            'credential_dropped',
            'links_dropped',
            'ssh_key_missing',
            'clone_host_unreachable',
          ]),
          message: z.string(),
        }),
      )
      .optional(),
  }),
  'A git repository of a project (SPEC §4.2)',
);
export type Repo = z.infer<typeof Repo>;

/** Name of a repo at its git host: what every supported host takes. */
const RemoteRepoName = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/, 'expected letters, digits, ".", "_" or "-" (at most 100 characters)')
  .refine((s) => !/\.(git|wiki|rss|atom)$/i.test(s), 'must not end in .git, .wiki, .rss or .atom');

export const REPO_VISIBILITIES = ['private', 'public'] as const;

/** A repo of a new project (`ProjectCreate.repos`): created on the project's own git provider, always private. */
export const ProjectRepoCreate = named(
  'ProjectRepoCreate',
  z.object({
    name: RepoName,
    role: RepoRole.default('code'),
    remote: RepoRemote.optional(),
    path: RepoPath.optional(),
    default_branch: BranchName.optional(),
    readonly: z.boolean().optional(),
    push_allow: RemoteNames.optional(),
    push_deny: RemoteNames.optional(),
    agent_branch_pattern: AgentBranchPattern.optional(),
    merge_to: BranchName.optional(),
    /** A vault secret name, or `{"value"}` / `{"secret"}` (inline secrets, task VM-68; owner only). */
    credential: SecretInput.nullable().optional(),
    mirrors: RepoMirrors.optional(),
    integration: RepoIntegration.optional(),
    issue_sync: z.boolean().optional(),
    /** Only when a repo is added to a project that exists (VM-3117). */
    host: z.never({ error: 'add the repo after the project exists to choose its git host' }).optional(),
    remote_name: z.never({ error: 'add the repo after the project exists to choose its remote name' }).optional(),
    visibility: z.never({ error: 'add the repo after the project exists to choose its visibility' }).optional(),
  }),
);
export type ProjectRepoCreate = z.input<typeof ProjectRepoCreate>;

export const RepoCreate = named(
  'RepoCreate',
  ProjectRepoCreate.extend({
    /**
     * The git integration (name or id) that hosts the repo (VM-3117); default the project's git provider. Without
     * `remote` the repo is created there, with it the integration must host that repo.
     */
    host: NonEmptyString.max(100).optional(),
    /**
     * Its name at the host when it is created there; default `<project>-<repo>`. With `host`, `remote_name` or
     * `visibility` given exactly this name is used: a taken one is a 409 and nothing changes.
     */
    remote_name: RemoteRepoName.optional(),
    /** Visibility of a repo created at the host; default `private`. A controller's `public` waits for the owner. */
    visibility: z.enum(REPO_VISIBILITIES).optional(),
  }),
);
export type RepoCreate = z.input<typeof RepoCreate>;

export const RepoPatch = named(
  'RepoPatch',
  z
    .object({
      name: RepoName,
      remote: RepoRemote,
      path: RepoPath,
      default_branch: BranchName,
      readonly: z.boolean(),
      push_allow: RemoteNames,
      push_deny: RemoteNames,
      agent_branch_pattern: AgentBranchPattern,
      merge_to: BranchName,
      credential: SecretInput.nullable(),
      mirrors: RepoMirrors,
      integration: RepoIntegration,
      issue_sync: z.boolean(),
    })
    .partial(),
);
export type RepoPatch = z.input<typeof RepoPatch>;

export const GIT_LINK_KINDS = ['pull_request', 'issue'] as const;
export const GitLinkKind = named('GitLinkKind', z.enum(GIT_LINK_KINDS));
export type GitLinkKind = z.infer<typeof GitLinkKind>;
export const GIT_LINK_STATES = ['open', 'merged', 'closed'] as const;
export const GitLinkState = named('GitLinkState', z.enum(GIT_LINK_STATES));
export type GitLinkState = z.infer<typeof GitLinkState>;
/**
 * What the issue intake (task VM-1227) did with an issue: `task` = it became a task (auto, or a confirm card answered
 * with create), `pending` = an inbox card waits for the owner, `ignored` = no rule or the daily limit (never a task),
 * `declined` = the owner declined the card, `merged` = linked to an existing task. Null for pull requests and issues
 * synced before the intake rules.
 */
export const GIT_LINK_INTAKES = ['task', 'pending', 'ignored', 'declined', 'merged'] as const;
export const GitLinkIntake = named('GitLinkIntake', z.enum(GIT_LINK_INTAKES));
export type GitLinkIntake = z.infer<typeof GitLinkIntake>;

/**
 * A pull request VibeMachine opened for a run (integration `pull_request`) or an issue it synced into a task (SPEC
 * §17.13, task VM-21).
 */
export const GitLink = named(
  'GitLink',
  z.object({
    id: Ulid,
    version: Version,
    project_id: Ulid,
    repo_id: Ulid,
    kind: GitLinkKind,
    /** Number on the git provider. */
    number: z.int(),
    url: z.string(),
    title: z.string(),
    /** `merged` only for pull requests. */
    state: GitLinkState,
    /** The run whose branch the pull request carries (null for issues). */
    run_id: Ulid.nullable(),
    /** Tasks the object belongs to: the run's tasks, or the task an issue became. */
    task_ids: z.array(Ulid),
    head: z.string().nullable(),
    base: z.string().nullable(),
    /**
     * Highest comment / review id already turned into task notes. Pull requests go by `ids`, every id read so far: a
     * review has its id since its draft, so one submitted later may have a lower id than one already read.
     */
    seen: z.object({
      comment: z.int(),
      review: z.int(),
      ids: z.object({ comment: z.array(z.int()), review: z.array(z.int()) }).optional(),
    }),
    /** Issues: the author's login on the provider, a tracker's display name (the intake's daily limit counts by login). */
    author: z.string().nullable(),
    /** Issues of a tracker: the author's account id (the daily limit counts by it); null for git issues. */
    author_id: z.string().nullable(),
    /** Issues: what the intake did with it (task VM-1227); null for pull requests and older issue links. */
    intake: GitLinkIntake.nullable(),
    /** Issues: why, in one line (the matching rule, the limit, a duplicate, the owner's answer). */
    intake_reason: z.string().nullable(),
    /** Issues: the task status already reported on the issue (done/cancelled), so it is reported once. */
    reported: z.string().nullable(),
    /**
     * Issues of a tracker: the task status the issue's own status mapped to when both were last compared (VM-2426); the
     * task follows the issue only once this changes. Null = not compared yet, and for git issues.
     */
    remote_status: z.string().nullable(),
    created_at: z.string(),
    updated_at: z.string(),
  }),
);
export type GitLink = z.infer<typeof GitLink>;

/** What one sync pass did (`POST /projects/:id/git/sync`, task VM-21). */
export const GitSyncReport = named(
  'GitSyncReport',
  z.object({
    pull_requests: z.int(),
    issues: z.int(),
    comments: z.int(),
    merged: z.int(),
    closed: z.int(),
    tasks_created: z.int(),
    tasks_done: z.int(),
    tasks_reopened: z.int(),
    tasks_cancelled: z.int(),
    issues_closed: z.int(),
    /** New issues the intake rules left out (no rule, `ignore`, over the daily limit; task VM-1227). */
    issues_ignored: z.int(),
    /** New issues waiting for the owner on an inbox card (intake `confirm`). */
    issues_pending: z.int(),
    /** Statuses synced between tasks and their tracker issues, either way (task VM-846; trackers only). */
    statuses_synced: z.int().optional(),
    /** Failed CI checks on merge branches that filed a task or a note on it (task VM-1356, polling). */
    ci_failed: z.int().optional(),
    /** CI tasks closed because their check passes again (task VM-1356). */
    ci_fixed: z.int().optional(),
    errors: z.array(z.string()),
  }),
);
export type GitSyncReport = z.infer<typeof GitSyncReport>;

/** `POST /projects/:id/git/webhooks` (tasks VM-14, VM-781): install the project's webhooks (Gitea, GitHub, GitLab). */
export const GitWebhookInstall = named(
  'GitWebhookInstall',
  z.object({
    /**
     * Base URL the git server reaches the master at (default: the master's git base URL, `VIBEM_GIT_BASE_URL`); the
     * hook URL is `<base>/api/v1/webhooks/<gitea|github|gitlab>/<project slug>`.
     */
    base_url: z
      .string()
      .max(500)
      .regex(/^https?:\/\/[^\s/@]+(?:\/[^\s@]*)?$/, 'expected an http(s) URL without credentials')
      .optional(),
    /**
     * Seconds to wait for the provider's test delivery after installing (VM-2195; default 0: the ping is sent, not
     * waited for). The answer's `ping` says whether it arrived.
     */
    wait_s: z.int().min(0).max(60).optional(),
  }),
);
export type GitWebhookInstall = z.infer<typeof GitWebhookInstall>;

export const GitWebhookInstallResult = named(
  'GitWebhookInstallResult',
  z.object({
    url: z.string(),
    repos: z.array(
      z.object({
        repo: z.string(),
        status: z.enum(['created', 'updated', 'failed', 'skipped']),
        events: z.array(z.string()),
        message: z.string().nullable(),
      }),
    ),
    /**
     * The provider's test delivery (VM-2195): `received` within `wait_s`, `not_received` (the git server did not reach
     * the master, or its signature was refused), `sent` (not waited for), `not_sent` (no hook installed, or a
     * provider without a harmless test event: GitLab, Bitbucket).
     */
    ping: z.enum(['received', 'not_received', 'sent', 'not_sent']).optional(),
  }),
);
export type GitWebhookInstallResult = z.infer<typeof GitWebhookInstallResult>;

/** A project's SSH deploy key (SPEC §17.33, task 323): add `public_key` on the remote; the private key stays in the vault. */
export const DeployKey = named(
  'DeployKey',
  z.object({
    project_id: Ulid,
    /** OpenSSH public key line (`ssh-ed25519 AAAA… vibemachine-<slug>`). */
    public_key: z.string(),
    /** `SHA256:…` as `ssh-keygen -l` shows it. */
    fingerprint: z.string(),
    created_at: z.string(),
  }),
);
export type DeployKey = z.infer<typeof DeployKey>;

/**
 * A project's git account on its provider (task VM-795): the machine account whose per-run scoped tokens runs get
 * (`machine`: Gitea admin mode, the built-in server), none in `regular` mode (the node uses the provider's own token,
 * VM-64/VM-178) or without a provider (`none`).
 */
export const GitAccount = named(
  'GitAccount',
  z.object({
    project_id: Ulid,
    mode: z.enum(['machine', 'regular', 'none']),
    /** Configured provider name (`Project.git_provider`, else the default provider's). */
    provider: z.string().nullable(),
    /** Provider kind (`gitea`, `builtin`, `github`, …). */
    kind: z.string(),
    /** Machine account login (`vibem-<slug>`); null outside `machine` mode. */
    user: z.string().nullable(),
    /** The machine account exists on the server (it is created by the first run); null when unknown. */
    exists: z.boolean().nullable(),
    created_at: z.string().nullable(),
    /** Tokens the account holds now, when the provider can tell without side effects (the built-in server); else null. */
    tokens: z.number().int().nonnegative().nullable(),
    /** Live runs of the project: each holds scoped tokens until it ends. Re-issuing is refused while any is live. */
    live_runs: z.number().int().nonnegative(),
    /** The provider could not be asked (unreachable, bad token); the other fields are then best effort. */
    error: z.string().nullable(),
  }),
);
export type GitAccount = z.infer<typeof GitAccount>;

/** `POST /projects/:id/git-account/reissue` (task VM-795): the machine account and every token it held are gone. */
export const GitAccountReissue = named(
  'GitAccountReissue',
  z.object({
    ok: z.literal(true),
    /** False when there was no account to delete. */
    revoked: z.boolean(),
    account: GitAccount,
  }),
);
export type GitAccountReissue = z.infer<typeof GitAccountReissue>;

/** A pinned SSH host of git remotes (task 323). */
export const KnownHost = named(
  'KnownHost',
  z.object({
    /** known_hosts pattern: `host` or `[host]:port`. */
    host: z.string(),
    /** Pinned `type base64` keys. */
    keys: z.array(z.string()),
    fingerprints: z.array(z.string()),
    /** Keys the server offers now that differ from the pinned ones (blocked until accepted). */
    pending_keys: z.array(z.string()).nullable(),
    pending_fingerprints: z.array(z.string()).nullable(),
    pinned_at: z.string(),
    changed_at: z.string().nullable(),
  }),
);
export type KnownHost = z.infer<typeof KnownHost>;

/** The master's git provider (SPEC §17.33, task 324): what hosts new project repos and which features work. */
export const GitProviderInfo = named(
  'GitProviderInfo',
  z.object({
    /** `builtin`, `gitea`, `none`, or a plugin's name. */
    kind: z.string(),
    ok: z.boolean(),
    url: z.string().nullable(),
    owner: z.string().nullable(),
    version: z.string().nullable(),
    error: z.string().nullable(),
    capabilities: z.object({
      /** Creates the repos of new projects. */
      repos: z.boolean(),
      /** Repo-scoped tokens per run. */
      scoped_tokens: z.boolean(),
      pull_requests: z.boolean(),
      branch_protection: z.boolean(),
      /** Server-side merges of run branches. */
      merge: z.boolean(),
      /** Push events without polling (webhooks / own hooks). */
      push_events: z.boolean(),
    }),
    /**
     * Gitea token mode (task VM-64): `admin` (site admin: machine accounts and per-run tokens) or `regular` (a normal
     * user token: repos, branch protection and merges; no per-run tokens). Absent for other providers.
     */
    mode: z.enum(['admin', 'regular']).optional(),
    /** What does not work in this mode, in plain words. */
    degraded: z.array(z.string()).optional(),
    /** The credential's permissions (VM-1420: a GitHub App's table, a token's scopes in words). */
    ...IntegrationPermissionCheck,
    /** Generic remotes are polled every this many minutes (0 = off). */
    poll_minutes: z.number(),
  }),
);
export type GitProviderInfo = z.infer<typeof GitProviderInfo>;

/**
 * Kinds of git providers (decision 59): the master's own hosting, Gitea, GitHub and GitLab instances (task VM-16),
 * none (generic remotes only), and providers registered by a plugin. Forgejo and Bitbucket are integrations without a
 * provider record (`GitProviderEntry.integration`, VM-3178).
 */
export const GIT_PROVIDER_KINDS = [
  'builtin',
  'gitea',
  'forgejo',
  'github',
  'gitlab',
  'bitbucket',
  'none',
  'plugin',
] as const;

/** Kinds the owner adds at runtime (`POST /git/providers`); `builtin` and `none` always exist. */
export const ADDED_GIT_PROVIDER_KINDS = ['gitea', 'github', 'gitlab'] as const;
export type AddedGitProviderKind = (typeof ADDED_GIT_PROVIDER_KINDS)[number];

/**
 * A configured git provider (decision 59, task 411): several at once, one default for new projects; each project keeps
 * the provider it was created with. `env`: seeded from `VIBEM_GIT_PROVIDER`/`VIBEM_GITEA_*` (changed there, not here).
 */
export const GitProviderEntry = named(
  'GitProviderEntry',
  z.object({
    name: z.string(),
    version: z.int(),
    kind: z.enum(GIT_PROVIDER_KINDS),
    url: z.string().nullable(),
    owner: z.string().nullable(),
    /** Vault secret with the admin token (Gitea). */
    token_secret: z.string().nullable(),
    is_default: z.boolean(),
    env: z.boolean(),
    /**
     * The id of the integration that is this host itself (Forgejo, Bitbucket, VM-3178): it is changed and removed
     * through `/integrations/:ref`. Absent for a provider record.
     */
    integration: z.string().optional(),
    /** Projects hosted with it. */
    projects: z.int().min(0),
    capabilities: GitProviderInfo.shape.capabilities,
    /** Why the provider cannot be used on this master (a stored row it cannot build, task 415); null = fine. */
    error: z.string().nullable(),
    /**
     * The newest reachability check this master ran (Test, the default provider card), kept in memory; null = not
     * checked since the master started (task 461).
     */
    last_check: z
      .object({ ok: z.boolean(), error: z.string().nullable(), version: z.string().nullable(), at: z.string() })
      .nullable(),
    created_at: z.string(),
    updated_at: z.string(),
  }),
);
export type GitProviderEntry = z.infer<typeof GitProviderEntry>;

const ProviderName = z
  .string()
  .regex(/^[a-z][a-z0-9-]{0,39}$/, 'expected a provider name such as gitea-home (a-z, 0-9, -)');

/** A provider's base URL (task 415): http(s) only, no user/password in it (the admin token lives in the vault). */
const ProviderUrl = z
  .url()
  .max(500)
  .refine((u) => /^https?:\/\//i.test(u), { message: 'expected an http(s) URL' })
  .refine(
    (u) => {
      try {
        const parsed = new URL(u);
        return !parsed.username && !parsed.password;
      } catch {
        return false;
      }
    },
    { message: 'put credentials in the vault (token_secret), not in the URL' },
  );

/**
 * The git provider chosen in the first-run setup wizard (task VM-44): the built-in server, a Gitea instance whose admin
 * token is pasted (stored in the vault as `GITEA_TOKEN_<host>`, never echoed) or a generic remote host (`none`: every
 * project brings its own remote URL with a credential or deploy key). The choice becomes the default for new projects.
 */
export const SetupGitChoice = named(
  'SetupGitChoice',
  z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('builtin') }),
    z.strictObject({ kind: z.literal('none') }),
    z.strictObject({
      kind: z.literal('gitea'),
      /** Provider name (default `gitea-<host>`). */
      name: ProviderName.optional(),
      url: ProviderUrl,
      /** Organisation/user that owns project repos (default: the token's user). */
      owner: z.string().max(100).nullable().optional(),
      /** The admin token itself (write-only). */
      token: z.string().trim().min(1).max(4096),
    }),
  ]),
);
export type SetupGitChoice = z.infer<typeof SetupGitChoice>;

export const GitProviderCreate = named(
  'GitProviderCreate',
  z.object({
    name: ProviderName,
    /**
     * Gitea, GitHub or GitLab instances are added at runtime (task VM-16); `builtin` and `none` always exist. Default
     * `gitea`.
     */
    kind: z.enum(ADDED_GIT_PROVIDER_KINDS).default('gitea'),
    /** Web URL: the Gitea server, `https://github.com` or a GitHub Enterprise Server, `https://gitlab.com` or a GitLab. */
    url: ProviderUrl,
    /** Organisation/user (GitLab: group path) that owns project repos (default: the token's user). */
    owner: z.string().max(100).nullable().optional(),
    /**
     * Token: a vault secret name or `{"value": "…"}` pasted in place (auto-created `GITEA_TOKEN_<host>`,
     * `GITHUB_TOKEN_<host>` or `GITLAB_TOKEN_<host>`). Gitea: an admin token for per-run tokens; GitHub: a personal
     * access token (`repo`, `delete_repo`); GitLab: a token with the `api` scope.
     */
    token_secret: SecretInput,
  }),
);
export type GitProviderCreate = z.infer<typeof GitProviderCreate>;

export const GitProviderPatch = named(
  'GitProviderPatch',
  z.object({
    /** Rename (task VM-46): projects using it follow; the old name still resolves, with a hint. */
    name: ProviderName.optional(),
    url: ProviderUrl.optional(),
    owner: z.string().max(100).nullable().optional(),
    /** A new `{"value"}` rotates the secret created by a pasted value; a name switches to that secret. */
    token_secret: SecretInput.optional(),
  }),
);
export type GitProviderPatch = z.infer<typeof GitProviderPatch>;

/** `POST /git/test`: can the master reach this remote (with this vault credential)? */
export const GitRemoteTest = z.object({
  remote: RepoRemote,
  credential: SecretRef.nullable().optional(),
});
export type GitRemoteTest = z.input<typeof GitRemoteTest>;

export const GitRemoteTestResult = named(
  'GitRemoteTestResult',
  z.object({
    ok: z.boolean(),
    /** Branch names the remote lists (first 50), on success. */
    branches: z.array(z.string()),
    /** Total branch count. */
    heads: z.int().min(0),
    /** git's message when it failed (never contains the credential). */
    error: z.string().nullable(),
  }),
);
export type GitRemoteTestResult = z.infer<typeof GitRemoteTestResult>;

/** `SHA256:<base64>` fingerprint of an SSH key, as `ssh-keygen -l` prints it. */
const SshFingerprint = z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/, 'expected SHA256:<base64> (ssh-keygen -l)');

/** `POST /known-hosts/:host/accept`: the keys to pin, all of `pending_fingerprints`; 409 when others are pending. */
export const KnownHostAccept = named(
  'KnownHostAccept',
  z.object({ fingerprints: z.array(SshFingerprint).min(1).max(20).optional() }),
);
export type KnownHostAccept = z.infer<typeof KnownHostAccept>;

/** `POST /secrets/ssh-key` (VM-2176): a new ed25519 key pair; the private key goes to the vault under `name`. */
export const SshKeyGenerate = named(
  'SshKeyGenerate',
  z.strictObject({
    /** Wanted vault name; a taken name gets `_2`, `_3`, … (the answer says which). */
    name: SecretName,
    /** Comment at the end of the public key (default `vibemachine-<name>`). */
    comment: noControl(100)
      .regex(/^[A-Za-z0-9@._:+-]+$/, 'letters, digits and @._:+- only')
      .optional(),
    /** Project ULIDs or slugs allowed to use it (default none: only the master and nodes read it, like pasted keys). */
    project_ids: z.array(NonEmptyString).optional(),
  }),
);
export type SshKeyGenerate = z.input<typeof SshKeyGenerate>;

export const SshKeyGenerated = named(
  'SshKeyGenerated',
  z.object({
    /** The vault secret holding the private key (OpenSSH-readable PKCS#8 PEM). */
    name: z.string(),
    /** `ssh-ed25519 AAAA… comment`: add it on the remote (as a deploy key with write access for pushes). */
    public_key: z.string(),
    fingerprint: z.string(),
  }),
);
export type SshKeyGenerated = z.infer<typeof SshKeyGenerated>;

/** `POST /projects/:id/repos/:repo/test-access` (VM-2176). */
export const RepoAccessTest = named(
  'RepoAccessTest',
  z.strictObject({
    /**
     * Trust this host key fingerprint of the remote's SSH host first: an unknown host is pinned, a changed one
     * re-pinned — only when the host offers a key with exactly this fingerprint (as the last answer showed it).
     */
    accept_host_key: SshFingerprint.optional(),
  }),
);
export type RepoAccessTest = z.input<typeof RepoAccessTest>;

/**
 * `POST /git/remote-access` (VM-2185): a remote tested before anything is saved (New project › Existing repository,
 * the setup wizard's first project), with the credential the form holds — a vault secret name or a pasted value (an
 * http(s) `user:password` / token, or an ssh private key); never stored. Without a key an ssh remote gets only its
 * host key checked.
 */
export const RemoteAccessTest = named(
  'RemoteAccessTest',
  z.strictObject({
    remote: RepoRemote,
    credential: SecretInput.nullable().optional(),
    /**
     * The provider the new project goes to (default: the default provider): an http(s) remote it hosts, given without
     * a credential, is tested with the provider's credential, as the project's runs will use it.
     */
    git_provider: NonEmptyString.optional(),
    /** As in {@link RepoAccessTest}. */
    accept_host_key: SshFingerprint.optional(),
  }),
);
export type RemoteAccessTest = z.input<typeof RemoteAccessTest>;

export const REPO_ACCESS_ERRORS = [
  'no_remote',
  /** An ssh remote tested without a key (a new project's remote before its deploy key exists, VM-2185). */
  'no_key',
  'auth_failed',
  'host_key_unknown',
  'host_key_changed',
  'not_found',
  'unreachable',
  'failed',
] as const;

export const REPO_ACCESS_WRITE = ['ok', 'refused', 'unknown', 'skipped'] as const;
export const REPO_ACCESS_PROTECTION = ['open', 'protected', 'blocked', 'no_branch', 'unknown'] as const;

export const RepoAccessResult = named(
  'RepoAccessResult',
  z.object({
    ok: z.boolean(),
    remote: z.string(),
    transport: z.enum(['ssh', 'http', 'none']),
    /** The SSH key used: the repo's own secret, or the project deploy key (`secret` null). Null for http(s). */
    key: z
      .object({
        secret: z.string().nullable(),
        /** Its public key and fingerprint; null when the secret is not a key the master can read the public part of. */
        public_key: z.string().nullable(),
        fingerprint: z.string().nullable(),
      })
      .nullable(),
    /** Branches the remote lists (on success). */
    heads: z.int().min(0),
    error: z.object({ code: z.enum(REPO_ACCESS_ERRORS), message: z.string() }).nullable(),
    /**
     * The SSH host's keys when they are not trusted yet (`unknown`: never pinned; `changed`: differ from the pinned
     * ones): send one of `fingerprints` back as `accept_host_key` after checking it with the server's owner.
     */
    host_key: z
      .object({ host: z.string(), state: z.enum(['unknown', 'changed']), fingerprints: z.array(z.string()) })
      .nullable(),
    /**
     * Push rights (VM-2184), checked once the remote could be read: the `git-receive-pack` ref advertisement with the
     * same key or credential (nothing is pushed). `refused`: the remote denies writing (a read-only token or deploy
     * key); `unknown`: the check itself could not tell; `skipped`: a read-only or reference repo. Null when the read
     * failed. A refused push makes `ok` false.
     */
    write: z
      .object({ state: z.enum(REPO_ACCESS_WRITE), message: z.string() })
      .nullable()
      .default(null),
    /**
     * Branch protection of `merge_to` through the linked git integration (VM-2184; repos with provider access only).
     * `open`: not protected; `protected`: protected, the integration's user may push (merges work); `blocked`: it may
     * not (direct merges are refused: `ok` false); `no_branch`: merge_to does not exist yet; `unknown`: the host did not
     * tell. Null without a linked integration that can tell.
     */
    protection: z
      .object({
        provider: z.string(),
        branch: z.string(),
        state: z.enum(REPO_ACCESS_PROTECTION),
        message: z.string(),
      })
      .nullable()
      .default(null),
  }),
);
export type RepoAccessResult = z.infer<typeof RepoAccessResult>;

/**
 * A write token for one repo on the project's git provider, for the owner's own push (folder import, task 330).
 * Use it as HTTP basic auth (`username:token`) for `remote`; revoke it with `DELETE …/push-token` when done.
 */
export const RepoPushToken = named(
  'RepoPushToken',
  z.object({
    /** The repo's remote URL (no credentials in it). */
    remote: z.string(),
    /** Machine account of the project on the provider. */
    username: z.string(),
    /** Token secret: never log or store it. */
    token: z.string(),
    /** The repo's `merge_to` (protected): push to `push_branch`; `DELETE …/push-token?merge=<push_branch>` merges it. */
    branch: z.string(),
    /** A fresh branch for this push (`vibem/import-<time>`). */
    push_branch: z.string(),
    /**
     * Author and committer for the pushed commit (task VM-1337: the project's `git.identity`); older masters send
     * none (the CLI then uses the default).
     */
    identity: z.object({ name: z.string(), email: z.string() }).optional(),
  }),
);
export type RepoPushToken = z.infer<typeof RepoPushToken>;

export const RepoPushTokenDelete = named(
  'RepoPushTokenDelete',
  z.object({
    revoked: z.boolean(),
    /** With `?merge=`: the merge of that branch into `merge_to` (status fast_forward|merged|up_to_date|conflict|missing). */
    merge: z
      .object({
        status: z.string(),
        sha: z.string().nullable().optional(),
        files: z.array(z.string()).optional(),
        /** Why the merged branch could not be deleted (the merge itself is done). */
        cleanup: z.string().optional(),
      })
      .nullable(),
  }),
);
export type RepoPushTokenDelete = z.infer<typeof RepoPushTokenDelete>;
