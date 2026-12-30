import { createHash } from 'node:crypto';
import { GitProviderError, type GitProvider, type RemoteRepo } from '@vibem/shared';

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

/**
 * Repo name suffixes Gitea reserves (`*.git`, `*.wiki`, `*.rss`, `*.atom`): a repo named so cannot be created, so the
 * repo-name rule rejects them (task 191).
 */
export const RESERVED_REPO_SUFFIX = /\.(?:git|wiki|rss|atom)$/i;

/**
 * Remote names to try for a project repo, in order (task 191): the readable `<slug>-<repo>` first, then the same
 * with a hash of the (slug, repo) pair — `<slug>-<repo>` is ambiguous (project `a-b` + repo `c` and project `a` +
 * repo `b-c` both give `a-b-c`), the hashed name is not.
 */
export function remoteRepoNameCandidates(projectSlug: string, repoName: string): string[] {
  const base = remoteRepoName(projectSlug, repoName);
  const pair = `${projectSlug}/${repoName.toLowerCase()}`;
  const hashed = clean(`${projectSlug}-${repoName}`);
  return [base, fit(`${hashed.slice(0, REPO_NAME_MAX - 7).replace(/[-.]+$/, '')}-${shortHash(pair)}`, REPO_NAME_MAX)];
}

/**
 * Creates the remote of a project repo: `<slug>-<repo>`, or — when that name is taken in the provider (another
 * project's repo with an ambiguous name, a repo kept after a delete, a repo created by hand) — the hashed variant.
 * Throws the provider error when every candidate is taken.
 */
export async function createProjectRemote(
  git: GitProvider,
  projectSlug: string,
  repoName: string,
  input: { description: string; defaultBranch: string; private?: boolean },
  /** Exactly this name (VM-3117): a taken one is the provider's `exists` error, no other name is tried. */
  exactName?: string,
): Promise<RemoteRepo> {
  const candidates = exactName ? [exactName] : remoteRepoNameCandidates(projectSlug, repoName);
  for (let i = 0; ; i++) {
    try {
      return await git.createRepo({ name: candidates[i]!, ...input });
    } catch (err) {
      if (!(err instanceof GitProviderError) || err.code !== 'exists' || i === candidates.length - 1) throw err;
    }
  }
}

/** Machine account of a principal (project slug): `vibem-<slug>`, at most 40 chars. */
export function machineUsername(principal: string): string {
  const base = clean(principal).replace(/[.]/g, '-');
  if (!base) throw new Error('empty principal');
  return fit(`${MACHINE_USER_PREFIX}${base}`, USERNAME_MAX);
}
