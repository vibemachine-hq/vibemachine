/**
 * Branch protection of project repos (task 287, SECURITY.md G5): the default branch and `merge_to` of every repo the
 * git provider hosts for VibeMachine accept pushes only from the provider's own identity (the admin account the master
 * acts as). Run containers already get a read-only token (task 238); this is the second layer for a leaked node push
 * token. Applied when a repo is provisioned or its branches change, and reconciled for every repo on master start.
 */
import type { Repo } from '@vibem/shared';
import type { GitProvider } from './provider.js';

type Git = Pick<GitProvider, 'capabilities' | 'getRepo' | 'protectBranches'>;

/** The provider repo name of a row whose remote the provider hosts (`…/<owner>/<name>.git`), else null. */
export async function providerRepoName(git: Pick<GitProvider, 'getRepo'>, remote: string): Promise<string | null> {
  const m = /\/([^/]+?)(?:\.git)?\/?$/.exec(remote.trim());
  if (!m) return null;
  const found = await git.getRepo(m[1]!);
  const norm = (u: string) =>
    u
      .replace(/\.git$/, '')
      .replace(/\/$/, '')
      .toLowerCase();
  return found && norm(found.cloneUrl) === norm(remote) ? found.name : null;
}

/** Protects the row's default branch and `merge_to`; false when the provider cannot or does not host the repo. */
export async function protectRepoBranches(
  git: Git,
  repo: Pick<Repo, 'remote' | 'default_branch' | 'merge_to' | 'readonly'> & { credential?: string | null },
  remoteName?: string,
): Promise<boolean> {
  if (!git.capabilities.branchProtection || !git.protectBranches || !repo.remote || repo.credential) return false;
  const name = remoteName ?? (await providerRepoName(git, repo.remote));
  if (!name) return false;
  await git.protectBranches({
    repo: name,
    branches: [...new Set([repo.default_branch, repo.merge_to].filter(Boolean))],
  });
  return true;
}

/** Protects every hosted repo of the projects (master start); failures are logged and do not stop the others. */
export async function reconcileBranchProtection(
  git: Git,
  repos: readonly Pick<Repo, 'name' | 'remote' | 'default_branch' | 'merge_to' | 'readonly'>[],
  log: (msg: string) => void = () => {},
): Promise<{ protected: string[]; failed: string[] }> {
  const out = { protected: [] as string[], failed: [] as string[] };
  if (!git.capabilities.branchProtection) return out;
  for (const repo of repos) {
    try {
      if (await protectRepoBranches(git, repo)) out.protected.push(repo.remote);
    } catch (err) {
      out.failed.push(repo.remote);
      log(`branch protection of ${repo.remote} failed: ${(err as Error).message}`);
    }
  }
  return out;
}
