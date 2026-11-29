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
