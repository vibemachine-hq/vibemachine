import { createHash } from 'node:crypto';

/** Gitea limits: repo names ≤ 100 chars of `[A-Za-z0-9_.-]`, user names ≤ 40 chars. */
const REPO_NAME_MAX = 100;
const USERNAME_MAX = 40;
const MACHINE_USER_PREFIX = 'vibem-';

function clean(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9_.-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '');
}

function shortHash(s: string): string {
  return createHash('sha256').update(s).digest('hex').slice(0, 6);
}

/** Cuts `s` to `max` chars, replacing the tail by a hash of the full value so distinct inputs stay distinct. */
function fit(s: string, max: number): string {
  if (s.length <= max) return s;
  return `${s.slice(0, max - 7).replace(/[-.]+$/, '')}-${shortHash(s)}`;
}

/**
 * Remote repo name of a project repo (SPEC §4.2): `<slug>-<repo>` under the provider owner, e.g. `sync-music-code`;
 * the workspace repo named `workspace` becomes `sync-music-workspace`.
 */
export function remoteRepoName(projectSlug: string, repoName: string): string {
  const base = clean(`${projectSlug}-${repoName}`);
  if (!base) throw new Error('empty remote repo name');
  return fit(base, REPO_NAME_MAX);
}

/** Machine account of a principal (project slug): `vibem-<slug>`, at most 40 chars. */
export function machineUsername(principal: string): string {
  const base = clean(principal).replace(/[.]/g, '-');
  if (!base) throw new Error('empty principal');
  return fit(`${MACHINE_USER_PREFIX}${base}`, USERNAME_MAX);
}
