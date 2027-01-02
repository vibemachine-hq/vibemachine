/**
 * Repo form model (task 339): form state from a repo, and the create body / the patch of changed fields. Empty
 * optional fields of a new repo are left out so the master applies its defaults (path, branches, provider-hosted
 * remote); in an edit an emptied field stores the default its placeholder names, and an emptied remote is refused
 * (VM-2555).
 */
import type { GitWebhookInstallResult, Integration, Repo, RepoMirror, RepoRole, SecretInput } from '@vibem/shared';
import {
  agentBranchPatternProblem,
  genericRemoteInfo,
  isRunBranch,
  isSshRemoteUrl,
  runBranchName,
} from '@vibem/shared/light';

export interface RepoForm {
  name: string;
  role: RepoRole;
  remote: string;
  /** A new repo's git integration (VM-3117); '' = the project's git provider. */
  host: string;
  /** Its name there when it is created; '' = the default, `<project>-<repo>`. */
  remote_name: string;
  visibility: 'private' | 'public';
  path: string;
  default_branch: string;
  merge_to: string;
  /** The secret the repo references now ('' = none, or taken off in the dialog). */
  credential: string;
  /**
   * The new credential, null while the stored one stays (VM-2563): a secret picked in the vault, or a value pasted in
   * place (stored by the master as `REPO_<PROJECT>_<REPO>`, task VM-68). Wins over `credential`.
   */
  credentialInput: SecretInput | null;
  readonly: boolean;
  /** What runs may push (VM-2831): remote names, separated by commas or spaces. */
  push_allow: string;
  push_deny: string;
  agent_branch_pattern: string;
}

/** What the branch name pattern is when nobody set one (`DEFAULT_AGENT_BRANCH_PATTERN` of the schemas). */
export const DEFAULT_RUN_BRANCH = 'vibem/run-{run}';

export const REPO_ROLE_HINT: Record<RepoRole, string> = {
  workspace: 'The project root: tasks, docs and code live here (one per project).',
  code: 'Another repository the agents change and merge.',
  reference: 'Read-only material the agents read, never push.',
};

export function repoForm(r: Repo | null): RepoForm {
  return {
    name: r?.name ?? '',
    role: r?.role ?? 'code',
    remote: r?.remote ?? '',
    host: r?.host ?? '',
    remote_name: '',
    visibility: 'private',
    path: r?.path ?? '',
    default_branch: r?.default_branch ?? '',
    merge_to: r?.merge_to ?? '',
    credential: r?.credential ?? '',
    credentialInput: null,
    readonly: r?.readonly ?? false,
    push_allow: r?.push_allow.join(', ') ?? '',
    push_deny: r?.push_deny.join(', ') ?? '',
    agent_branch_pattern: r?.agent_branch_pattern ?? DEFAULT_RUN_BRANCH,
  };
}

/** What an empty path or branch field stands for: the master's defaults for a new repo, stored by an edit (VM-2555). */
export function repoDefaults(f: RepoForm): Pick<RepoForm, 'path' | 'default_branch' | 'merge_to'> {
  return {
    path: f.role === 'workspace' ? '.' : f.name.trim(),
    default_branch: 'main',
    merge_to: f.default_branch.trim() || 'main',
  };
}

const REMOTE_FORMS = 'http(s) or ssh URL, or gitea:owner/repo.';

/** Name, visibility and host are asked for a new repo the agents change (VM-3117). */
export const choosesHost = (f: Pick<RepoForm, 'role'>, r: Repo | null): boolean => !r && f.role !== 'reference';

/** A git integration a repo can be hosted with; `host` is what `Repo.host` calls it. */
export interface GitHost {
  host: string;
  integration: Pick<Integration, 'name' | 'provider' | 'url'>;
}

/** The enabled git integrations the project may use, besides its own provider `own` (VM-3117); the server decides. */
export function gitHosts(
  integrations: readonly Integration[] | undefined,
  projectId: string,
  own: string | null | undefined,
): GitHost[] {
  return (integrations ?? []).flatMap((i) => {
    const from = i.migrated_from;
    if (!i.enabled || !i.kinds.includes('git')) return [];
    if (i.allowed_projects.length && !i.allowed_projects.includes(projectId)) return [];
    if (from && from.table !== 'builtin') return [];
    const host = from ? from.key : i.name; // the built-in server is `builtin` whatever its row is called
    return host === own ? [] : [{ host, integration: i }];
  });
}

/** The hint of the Remote field: what an empty one means here (VM-2555). `hosts`: the git provider creates repos. */
export function remoteHint(f: RepoForm, r: Repo | null, hosts: boolean): string {
  if (f.role === 'reference') return `Required for a reference repo. ${REMOTE_FORMS}`;
  if (r?.remote) return REMOTE_FORMS;
  return r || !hosts
    ? `Empty = no remote: runs cannot start until it has one. ${REMOTE_FORMS}`
    : `Empty = a new repo is created on ${choosesHost(f, r) && f.host ? f.host : 'the git provider'}. ${REMOTE_FORMS}`;
}

/** Why the remote cannot be saved empty, or null (VM-2555): only a new repo gets one from the git provider. */
export function remoteProblem(f: RepoForm, r: Repo | null): string | null {
  if (f.remote.trim() || !(r?.remote || f.role === 'reference')) return null;
  return r?.remote ? `A remote is required. It was ${r.remote}` : 'A reference repo needs a remote.';
}

/** The credential a form sends: a pasted `{value}`, the picked secret's name, else the stored one; null = none. */
export function credentialOf(
  f: Pick<RepoForm | MirrorForm, 'credential' | 'credentialInput'>,
): string | { value: string } | null {
  const v = f.credentialInput;
  if (v === null) return f.credential || null;
  return typeof v === 'object' && 'secret' in v ? v.secret : v;
}

/**
 * The form with another remote. From http(s) to ssh or back the new credential goes with its field (VM-2624): a token is
 * no SSH key, and the other field would not show it. The stored one stays; the field names it.
 */
export function withRemote(f: RepoForm, remote: string): RepoForm {
  const switched = isSshRemoteUrl(remote) !== isSshRemoteUrl(f.remote);
  return { ...f, remote, ...(switched ? { credentialInput: null } : {}) };
}

/** The form references a vault secret, stored or picked now: "Remove" is offered. */
export function hasCredential(f: Pick<RepoForm | MirrorForm, 'credential' | 'credentialInput'>): boolean {
  return f.credential !== '' || typeof credentialOf(f) === 'string';
}

/** Create body (new repo) or the changed fields (edit; a cleared credential is `null`). */
export function repoBody(f: RepoForm, r: Repo | null): Record<string, unknown> {
  const credential = credentialOf(f);
  if (!r) {
    const out: Record<string, unknown> = { name: f.name.trim(), role: f.role };
    for (const k of ['remote', 'path', 'default_branch', 'merge_to'] as const) {
      if (f[k].trim()) out[k] = f[k].trim();
    }
    if (choosesHost(f, r)) {
      if (f.host) out['host'] = f.host;
      // Only for a repo created there: with a remote the master refuses them.
      if (!f.remote.trim()) {
        if (f.remote_name.trim()) out['remote_name'] = f.remote_name.trim();
        if (f.visibility === 'public') out['visibility'] = 'public';
      }
    }
    if (credential) out['credential'] = credential;
    if (f.readonly) out['readonly'] = true;
    return out;
  }
  const out: Record<string, unknown> = {};
  if (f.remote.trim() && f.remote.trim() !== r.remote) out['remote'] = f.remote.trim();
  const defaults = repoDefaults(f);
  for (const k of ['path', 'default_branch', 'merge_to'] as const) {
    const value = f[k].trim() || defaults[k];
    if (value !== r[k]) out[k] = value;
  }
  if (credential !== r.credential) out['credential'] = credential;
  if (f.readonly !== r.readonly) out['readonly'] = f.readonly;
  for (const k of ['push_allow', 'push_deny'] as const) {
    if (remoteNames(f[k]).join() !== r[k].join()) out[k] = remoteNames(f[k]);
  }
  const pattern = f.agent_branch_pattern.trim() || DEFAULT_RUN_BRANCH;
  if (pattern !== r.agent_branch_pattern) out['agent_branch_pattern'] = pattern;
  return out;
}

/** The remote names of a push rule field, each once. */
export const remoteNames = (text: string): string[] => [...new Set(text.split(/[\s,]+/).filter(Boolean))];

export type PushRuleField = 'push_allow' | 'push_deny' | 'agent_branch_pattern';

/**
 * Why the push rules cannot be saved, by field (VM-2831). Only changed fields: what is stored never blocks another edit.
 * The rules name git remotes; a branch typed there would protect nothing, so what cannot be a remote's name is refused.
 */
export function pushRuleProblems(f: RepoForm, r: Repo): Partial<Record<PushRuleField, string>> {
  const out: Partial<Record<PushRuleField, string>> = {};
  const changed = repoBody(f, r);
  for (const k of ['push_allow', 'push_deny'] as const) {
    if (!(k in changed)) continue;
    const names = remoteNames(f[k]);
    const bad = names.find((n) => !/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(n));
    if (bad) out[k] = `${bad} is not a remote name. This field takes git remotes such as origin, not branches.`;
    else if (names.length > 20) out[k] = 'At most 20 remotes.';
  }
  if ('agent_branch_pattern' in changed) {
    const pattern = f.agent_branch_pattern.trim() || DEFAULT_RUN_BRANCH;
    const problem = agentBranchPatternProblem(pattern);
    // Git keeps branches as paths: with a branch `main` there can be no `main/…`.
    const under = [r.merge_to, r.default_branch].find((b) => pattern.startsWith(`${b}/`));
    if (problem) out.agent_branch_pattern = `The branch name ${problem}.`;
    else if (under) out.agent_branch_pattern = `Git allows no branch under ${under}/ while the branch ${under} exists.`;
  }
  return out;
}

export interface PushPreview {
  verdict: 'yes' | 'no' | 'server';
  text: string;
}

/**
 * Whether a run may push `branch` (VM-2831), as the node and the master's git proxy enforce it (SPEC §4.2): never to a
 * read-only repo; with `origin` allowed and not denied straight to the remote, whose server decides; else only its own
 * branch, through VibeMachine. `pattern` is the workspace repo's: it names the branch in every repo of the project.
 */
export function pushPreview(
  r: Pick<Repo, 'role'>,
  f: Pick<RepoForm, 'readonly' | 'push_allow' | 'push_deny' | 'merge_to'>,
  pattern: string,
  branch: string,
): PushPreview {
  if (r.role === 'reference' || f.readonly) return { verdict: 'no', text: 'No. This repo is read-only for runs.' };
  if (remoteNames(f.push_allow).includes('origin') && !remoteNames(f.push_deny).includes('origin'))
    return {
      verdict: 'server',
      text: 'The git server decides. With origin allowed, runs push straight to it and VibeMachine does not check the branch.',
    };
  if (isRunBranch(pattern, branch) || isRunBranch('vibem/chat-{run}', branch))
    return { verdict: 'yes', text: 'Yes, but only the run or chat it belongs to, and never with force.' };
  const own = runBranchName(pattern, '<run id>');
  return {
    verdict: 'no',
    text:
      branch === f.merge_to
        ? `No. Runs push only their own branch (${own}); ${branch} changes only when VibeMachine merges.`
        : `No. Runs push only their own branch (${own}).`,
  };
}

/** Where a repo lives and what that means (task 324): hosted by the master's provider, or a generic remote. */
export interface RepoHosting {
  label: string;
  /** Features the repo gets, for the card's tooltip. */
  features: string;
  generic: boolean;
}

export function repoHosting(
  r: Pick<Repo, 'remote' | 'credential' | 'host'>,
  provider: { kind: string; url: string | null; poll_minutes: number } | null | undefined,
): RepoHosting {
  if (!r.remote)
    return { label: 'local only', features: 'No remote: runs cannot start until it has one.', generic: false };
  // On a git integration of its own (VM-3117): the master checked that it hosts the remote.
  if (r.host) {
    return {
      label: r.host,
      features:
        provider === null
          ? `The git integration ${r.host} is not available: runs and merges cannot reach this repo.`
          : `Hosted with the git integration ${r.host}, not the project's git provider.`,
      generic: false,
    };
  }
  const ssh = isSshRemoteUrl(r.remote);
  const polled = provider && provider.poll_minutes > 0 ? `polled every ${provider.poll_minutes} min` : 'not polled';
  const hosted =
    !ssh &&
    !r.credential &&
    !!provider &&
    provider.kind !== 'none' &&
    (r.remote.startsWith('gitea:') ||
      (provider.url !== null && r.remote.startsWith(provider.url.replace(/\/+$/, ''))) ||
      (provider.kind === 'builtin' && /\/git\/[^/]+\.git$/.test(r.remote)));
  if (hosted && provider) {
    return {
      label: provider.kind,
      features: 'Hosted by the git provider: scoped run tokens, protected branches, merges on the provider.',
      generic: false,
    };
  }
  // What a remote without a provider integration authenticates with and does not get (VM-833).
  const info = genericRemoteInfo({ remote: r.remote, credential: r.credential, provider_access: false })!;
  const polling = !ssh && r.credential ? `, ${polled}` : '';
  return {
    label: ssh ? 'generic · ssh' : 'generic',
    features: `Generic remote: ${info.auth}${polling}, merged by the ${ssh ? 'master' : 'node'}. Missing: ${info.missing.join(', ')}.`,
    generic: true,
  };
}

/**
 * Why a repo cannot use integration `pull_request` or issue sync (SPEC §17.13, VM-775), or null when it can: the
 * project's git provider must open pull requests, and the repo must live on it (not a generic remote with its own
 * credential or an ssh remote — the master refuses those with 400 too). Reference and read-only repos are never
 * merged, so they have no integration at all.
 */
export function integrationBlock(
  r: Pick<Repo, 'remote' | 'credential' | 'role' | 'readonly' | 'host'>,
  provider:
    | { kind: string; url: string | null; poll_minutes: number; capabilities?: { pull_requests: boolean } }
    | null
    | undefined,
): string | null {
  if (r.role === 'reference' || r.readonly) return 'Read-only repos are never merged.';
  if (provider === null) return `The git integration ${r.host} is not available.`;
  if (!provider) return 'Loading the git provider…';
  if (!provider.capabilities?.pull_requests) {
    const kind = provider.kind === 'builtin' ? 'the built-in git server' : provider.kind;
    return `The git provider (${kind}) has no pull requests.`;
  }
  if (repoHosting(r, provider).generic) {
    return 'Only repos on the git provider: this is a generic remote with its own credential or ssh.';
  }
  return null;
}

/**
 * Why issue sync cannot be switched on, or null when it can: with an issue tracker (Jira, Plane) in the project's
 * `issue_sources` role the issues come from there, whatever hosts the repo (VM-2319); else as {@link integrationBlock}.
 */
export function issueSyncBlock(r: Pick<Repo, 'role' | 'readonly'>, block: string | null, tracker: boolean) {
  return tracker && r.role !== 'reference' && !r.readonly ? null : block;
}

/** One `git.comment` event (VM-21) as the review view shows it. */
export interface GitComment {
  id: string;
  ts: string;
  author: string;
  body: string;
  path: string | null;
  review_state: string | null;
}

/**
 * The newest comments on one pull request or issue, newest first: the master publishes a `git.comment` per task the
 * link belongs to, so the copies of one comment (same time, author and body) are folded into one.
 */
export function linkComments(
  events: readonly { id: string; ts: string; type: string; data: Record<string, unknown> }[],
  linkId: string,
  max = 3,
): GitComment[] {
  const seen = new Set<string>();
  const out: GitComment[] = [];
  for (const e of [...events].sort((a, b) => b.ts.localeCompare(a.ts))) {
    if (e.type !== 'git.comment' || e.data['link_id'] !== linkId) continue;
    const author = typeof e.data['author'] === 'string' ? e.data['author'] : '';
    const body = typeof e.data['body'] === 'string' ? e.data['body'] : '';
    const key = `${e.ts}\n${author}\n${body}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      id: e.id,
      ts: e.ts,
      author,
      body,
      path: typeof e.data['path'] === 'string' ? e.data['path'] : null,
      review_state: typeof e.data['review_state'] === 'string' ? e.data['review_state'] : null,
    });
    if (out.length >= max) break;
  }
  return out;
}

/** What a sync pass did, in one line (`POST /projects/:id/git/sync`). */
export function syncReportText(r: {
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
  issues_ignored?: number;
  issues_pending?: number;
  ci_failed?: number;
  ci_fixed?: number;
}): string {
  const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
  const parts = [
    `checked ${plural(r.pull_requests, 'pull request')} and ${plural(r.issues, 'issue')}`,
    r.comments ? `${plural(r.comments, 'new comment')}` : '',
    r.merged ? `${r.merged} merged` : '',
    r.closed ? `${r.closed} closed` : '',
    r.tasks_created ? `${plural(r.tasks_created, 'task')} created` : '',
    r.tasks_done ? `${plural(r.tasks_done, 'task')} done` : '',
    r.tasks_reopened ? `${plural(r.tasks_reopened, 'task')} back to ready` : '',
    r.tasks_cancelled ? `${plural(r.tasks_cancelled, 'task')} cancelled` : '',
    r.issues_closed ? `${plural(r.issues_closed, 'issue')} closed` : '',
    r.issues_pending ? `${plural(r.issues_pending, 'issue')} waiting for you in the Inbox` : '',
    r.issues_ignored ? `${plural(r.issues_ignored, 'issue')} ignored` : '',
    r.ci_failed ? `${plural(r.ci_failed, 'failed CI check')} filed` : '',
    r.ci_fixed ? `${plural(r.ci_fixed, 'CI task')} closed (green again)` : '',
  ].filter(Boolean);
  return `Synced: ${parts.join(', ')}.`;
}

/** What the Repos page shows per mirror (task VM-869): the last pre-push scan and the last push. */
export interface MirrorStatus {
  scan: {
    status: 'clean' | 'findings';
    /** `clean · 3 commits · gitleaks v8.30.1` / `2 findings · 3 commits`. */
    text: string;
    at: string;
    job_id: string;
  } | null;
  push: { sha: string; at: string } | null;
  /**
   * The newest finished push job (task VM-870): pushed, blocked by the scan, waiting for the `push_public` approval
   * or failed (with the job's error).
   */
  last: { result: MirrorPushResult; at: string; job_id: string; error: string | null } | null;
  /** A push job queued or running now. */
  active: boolean;
  /** Branches somebody pushed to on the mirror, by their newest push that got that far (VM-2831). */
  diverged: MirrorDivergence[];
}

/** A diverged mirror branch as the failed push found it (VM-1561). */
export interface MirrorDivergence {
  branch: string;
  /** The source's commit and the mirror's; a reset names the mirror's, so a newer push to it stops the reset. */
  sha: string;
  mirror_sha: string;
  /** What a reset loses, newest first; the job lists at most 50 of `dropped_count`. */
  dropped: { sha: string; author: string; date: string; subject: string }[];
  dropped_count: number;
  job_id: string;
}

export type MirrorPushResult = 'pushed' | 'blocked' | 'awaiting approval' | 'failed' | 'cancelled';

interface MirrorJobLike {
  id: string;
  status: string;
  error?: string | null;
  params: Record<string, unknown>;
  result?: Record<string, unknown> | null;
  ended_at?: string | null;
  created_at: string;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** Whether a job just queued has not ended; one the list does not have yet counts as waiting (VM-2644). */
export function jobWaits(jobs: readonly Pick<MirrorJobLike, 'id' | 'status'>[], id: string): boolean {
  const job = jobs.find((j) => j.id === id);
  return !job || job.status === 'queued' || job.status === 'running';
}

/** The mirror's status from its `mirror_push` jobs (newest first, as the jobs list returns them). */
export function mirrorStatus(jobs: readonly MirrorJobLike[], repoId: string, mirror: string): MirrorStatus {
  const out: MirrorStatus = { scan: null, push: null, last: null, active: false, diverged: [] };
  // Branches whose state on the mirror a newer push settled, or is settling now.
  const settled = new Set<string>();
  for (const j of jobs) {
    if (j.params.repo_id !== repoId || j.params.mirror !== mirror) continue;
    const branch = String(j.params.branch ?? '');
    if (j.status === 'queued' || j.status === 'running') {
      out.active = true;
      settled.add(branch);
      continue;
    }
    const r = (j.result ?? {}) as {
      status?: string;
      sha?: string;
      scan?: { status?: string; commits?: number; gitleaks?: string; findings?: unknown[]; at?: string };
    };
    const at = j.ended_at ?? j.created_at;
    if (!settled.has(branch)) {
      const d = (j.result ?? {}) as Partial<MirrorDivergence>;
      if (r.status === 'diverged' && r.sha && d.mirror_sha) {
        const dropped = d.dropped ?? [];
        const count = d.dropped_count ?? dropped.length;
        out.diverged.push({
          branch,
          sha: r.sha,
          mirror_sha: d.mirror_sha,
          dropped,
          dropped_count: count,
          job_id: j.id,
        });
        settled.add(branch);
        // A push that failed earlier (network, credential) or a reset the scan blocked says nothing about it.
      } else if (j.status === 'succeeded' || (r.status === 'blocked' && !j.params.reset_from)) settled.add(branch);
    }
    // `up_to_date`: a check that found nothing to push (VM-3017), no push of its own.
    if (!out.last && r.status !== 'up_to_date') {
      const result: MirrorPushResult =
        r.status === 'blocked'
          ? 'blocked'
          : r.status === 'awaiting_approval'
            ? 'awaiting approval'
            : j.status === 'succeeded'
              ? 'pushed'
              : j.status === 'cancelled'
                ? 'cancelled'
                : 'failed';
      out.last = { result, at, job_id: j.id, error: result === 'failed' ? (j.error ?? null) : null };
    }
    if (!out.scan && r.scan && (r.scan.status === 'clean' || r.scan.status === 'findings')) {
      const commits = plural(r.scan.commits ?? 0, 'commit');
      out.scan = {
        status: r.scan.status,
        text:
          r.scan.status === 'clean'
            ? `clean · ${commits}${r.scan.gitleaks ? ` · ${r.scan.gitleaks}` : ''}`
            : `${plural(r.scan.findings?.length ?? 0, 'finding')} · ${commits}`,
        at: r.scan.at ?? at,
        job_id: j.id,
      };
    }
    // Pushes before the scan existed (VM-869) have no status: a succeeded job without one pushed.
    if (!out.push && j.status === 'succeeded' && (r.status === 'pushed' || r.status === undefined) && r.sha) {
      out.push = { sha: r.sha, at };
    }
  }
  return out;
}

/**
 * The mirror's push line (VM-915): the last successful push, else `never pushed` only when no push was tried; after a
 * failed, blocked, cancelled or waiting attempt the "last push: …" line alone says it (null = no line).
 */
export function pushLine(st: Pick<MirrorStatus, 'push' | 'last'>): { sha: string; at: string } | 'never' | null {
  if (st.push) return st.push;
  return st.last ? null : 'never';
}

/** The mirror dialog's state (task VM-870); `credential` is the referenced secret's name ('' = anonymous). */
export interface MirrorForm {
  name: string;
  url: string;
  credential: string;
  /** Picked in the vault, or pasted (stored as `MIRROR_<PROJECT>_<REPO>_<MIRROR>`, VM-68); null keeps `credential`. */
  credentialInput: SecretInput | null;
  auto: boolean;
  /** Public mirror: auto pushes go through the `push_public` gate (VM-1365); off for a private backup. */
  public: boolean;
  /** One-way mirror (VM-1561): a diverged branch is overwritten, the dropped commits logged. */
  force: boolean;
}

export function mirrorForm(m: RepoMirror | null): MirrorForm {
  return {
    name: m?.name ?? '',
    url: m?.url ?? '',
    credential: m?.credential ?? '',
    credentialInput: null,
    auto: !!m?.auto,
    public: m?.public !== false,
    force: m?.force === true,
  };
}

const sameName = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * The repo's whole mirror list for `PATCH …/repos/:repo` with one mirror added (`original` null), changed or removed
 * (`form` null): the others go back as they are, their credentials by vault name, so nothing is retyped.
 */
export function mirrorsBody(
  mirrors: readonly RepoMirror[],
  original: string | null,
  form: MirrorForm | null,
): Record<string, unknown>[] {
  const keep = (m: RepoMirror) => ({
    name: m.name,
    url: m.url,
    credential: m.credential,
    auto: m.auto,
    ...(m.public === false ? { public: false } : {}),
    ...(m.force ? { force: true } : {}),
  });
  const edited = form
    ? {
        name: form.name.trim(),
        url: form.url.trim(),
        credential: credentialOf(form),
        auto: form.auto,
        ...(form.public ? {} : { public: false }),
        ...(form.force ? { force: true } : {}),
      }
    : null;
  if (original === null) return [...mirrors.map(keep), ...(edited ? [edited] : [])];
  return mirrors.flatMap((m) => (sameName(m.name, original) ? (edited ? [edited] : []) : [keep(m)]));
}

/** Why the mirror form cannot be saved yet, or null (the master checks the same, VM-870). */
export function mirrorFormError(
  form: MirrorForm,
  mirrors: readonly RepoMirror[],
  original: string | null,
): string | null {
  const name = form.name.trim();
  if (!name) return 'Give the mirror a name.';
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/.test(name)) return 'Name: letters, digits, ".", "_" or "-".';
  if (mirrors.some((m) => sameName(m.name, name) && (original === null || !sameName(m.name, original)))) {
    return `A mirror named ${name} exists.`;
  }
  const url = form.url.trim();
  if (!url) return 'Give the mirror URL.';
  if (!/^https?:\/\/[^\s@/]+\//i.test(url)) return 'URL: http(s), no password in it (use the credential).';
  if (original === null && mirrors.length >= 10) return 'A repo has at most 10 mirrors.';
  return null;
}

/** Git provider kinds the master installs webhooks on (task VM-14/781; `POST /projects/:id/git/webhooks`). */
export const WEBHOOK_KINDS: ReadonlySet<string> = new Set(['gitea', 'forgejo', 'github', 'gitlab', 'bitbucket']);

/** How long Install webhooks waits for the provider's test delivery (VM-2195). */
export const WEBHOOK_PING_WAIT_S = 20;

/** Provider kinds with a harmless test delivery (`GitProvider.pingWebhook`). */
const PING_KINDS: ReadonlySet<string> = new Set(['gitea', 'forgejo', 'github']);

/**
 * What the install says after its repo lines (VM-2195): the tone of the line and its text. Without an installed hook
 * there is no delivery to talk about (VM-2557). `r.url` is the hook URL the git server was given, `kind` its provider.
 */
export function webhookPingText(
  r: {
    ping?: GitWebhookInstallResult['ping'];
    url: string;
    repos: readonly Pick<GitWebhookInstallResult['repos'][number], 'status'>[];
  },
  kind: string,
): { tone: 'green' | 'red' | 'tx3'; text: string } {
  const { ping, url } = r;
  if (!r.repos.some((x) => x.status === 'created' || x.status === 'updated')) {
    return r.repos.some((x) => x.status === 'failed')
      ? { tone: 'red', text: 'No webhook is installed. Fix the reason above, then install again.' }
      : { tone: 'tx3', text: 'No webhook is installed: this project has no repo on the git provider.' };
  }
  switch (ping) {
    case 'received':
      return { tone: 'green', text: 'Test delivery received: the git server reaches VibeMachine.' };
    case 'not_received':
      return {
        tone: 'red',
        text:
          `No test delivery within ${WEBHOOK_PING_WAIT_S} s. The git server cannot reach ${url}, or it signs with ` +
          'another secret. Give an address it reaches above and install again, or set the integration to Automatic ' +
          'so VibeMachine polls.',
      };
    case 'sent':
      return { tone: 'tx3', text: 'Test delivery sent.' };
    default:
      return {
        tone: 'tx3',
        text: PING_KINDS.has(kind)
          ? 'The test delivery could not be sent: the integration card shows the next real delivery.'
          : 'This git server sends no test delivery: the integration card shows the next real delivery.',
      };
  }
}
