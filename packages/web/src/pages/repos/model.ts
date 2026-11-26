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
  credential: string;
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
    if (f.credential) out['credential'] = f.credential;
    if (f.readonly) out['readonly'] = true;
    return out;
  }
  const out: Record<string, unknown> = {};
  for (const k of ['remote', 'path', 'default_branch', 'merge_to'] as const) {
    if (f[k].trim() && f[k].trim() !== r[k]) out[k] = f[k].trim();
  }
  if ((f.credential || null) !== r.credential) out['credential'] = f.credential || null;
  if (f.readonly !== r.readonly) out['readonly'] = f.readonly;
  return out;
}
