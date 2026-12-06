/**
 * Repo form model (task 339): form state from a repo, and the create body / the patch of changed fields. Empty
 * optional fields are left out so the master applies its defaults (path, branches, provider-hosted remote).
 */
import type { Repo, RepoRole } from '@vibem/shared';

export interface RepoForm {
  name: string;
  role: RepoRole;
  remote: string;
  path: string;
  default_branch: string;
  merge_to: string;
  /** The referenced secret's name ('' = none). */
  credential: string;
  /** A value pasted in place (stored by the master as `REPO_<PROJECT>_<REPO>`, task VM-68); wins over `credential`. */
  credentialValue: string;
  readonly: boolean;
}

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
    path: r?.path ?? '',
    default_branch: r?.default_branch ?? '',
    merge_to: r?.merge_to ?? '',
    credential: r?.credential ?? '',
    credentialValue: '',
    readonly: r?.readonly ?? false,
  };
}

/** Create body (new repo) or the changed fields (edit; a cleared credential is `null`). */
export function repoBody(f: RepoForm, r: Repo | null): Record<string, unknown> {
  if (!r) {
    const out: Record<string, unknown> = { name: f.name.trim(), role: f.role };
    for (const k of ['remote', 'path', 'default_branch', 'merge_to'] as const) {
      if (f[k].trim()) out[k] = f[k].trim();
    }
    if (f.credentialValue) out['credential'] = { value: f.credentialValue };
    else if (f.credential) out['credential'] = f.credential;
    if (f.readonly) out['readonly'] = true;
    return out;
  }
  const out: Record<string, unknown> = {};
  for (const k of ['remote', 'path', 'default_branch', 'merge_to'] as const) {
    if (f[k].trim() && f[k].trim() !== r[k]) out[k] = f[k].trim();
  }
  if (f.credentialValue) out['credential'] = { value: f.credentialValue };
  else if ((f.credential || null) !== r.credential) out['credential'] = f.credential || null;
  if (f.readonly !== r.readonly) out['readonly'] = f.readonly;
  return out;
}

/** Where a repo lives and what that means (task 324): hosted by the master's provider, or a generic remote. */
export interface RepoHosting {
  label: string;
  /** Features the repo gets, for the card's tooltip. */
  features: string;
  generic: boolean;
}

export function repoHosting(
  r: Pick<Repo, 'remote' | 'credential'>,
  provider: { kind: string; url: string | null; poll_minutes: number } | undefined,
): RepoHosting {
  if (!r.remote)
    return { label: 'local only', features: 'No remote: runs cannot start until it has one.', generic: false };
  const ssh = /^(ssh:\/\/|[\w.-]+@[\w.-]+:)/.test(r.remote);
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
  return {
    label: ssh ? 'generic · ssh' : 'generic',
    features: `Generic remote: ${ssh ? 'deploy key' : r.credential ? `credential ${r.credential}` : 'anonymous'}, ${polled}, merged by the node, no pull requests.`,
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
  r: Pick<Repo, 'remote' | 'credential' | 'role' | 'readonly'>,
  provider:
    { kind: string; url: string | null; poll_minutes: number; capabilities?: { pull_requests: boolean } } | undefined,
): string | null {
  if (r.role === 'reference' || r.readonly) return 'Read-only repos are never merged.';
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
  /** A push job queued or running now. */
  active: boolean;
}

interface MirrorJobLike {
  id: string;
  status: string;
  params: Record<string, unknown>;
  result?: Record<string, unknown> | null;
  ended_at?: string | null;
  created_at: string;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** The mirror's status from its `mirror_push` jobs (newest first, as the jobs list returns them). */
export function mirrorStatus(jobs: readonly MirrorJobLike[], repoId: string, mirror: string): MirrorStatus {
  const out: MirrorStatus = { scan: null, push: null, active: false };
  for (const j of jobs) {
    if (j.params.repo_id !== repoId || j.params.mirror !== mirror) continue;
    if (j.status === 'queued' || j.status === 'running') {
      out.active = true;
      continue;
    }
    const r = (j.result ?? {}) as {
      status?: string;
      sha?: string;
      scan?: { status?: string; commits?: number; gitleaks?: string; findings?: unknown[]; at?: string };
    };
    const at = j.ended_at ?? j.created_at;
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
    if (out.scan && out.push) break;
  }
  return out;
}
