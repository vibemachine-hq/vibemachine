/**
 * The stored remotes of a git integration's repos when the address in its clone URLs changes (VM-3182): the owner
 * switches {@link CLONE_FROM_URL} on or off, or the integration's URL changes while it is on. Every comparison with
 * the provider's clone URL (who hosts a remote and gets the credential, VM-1364) needs the new one, so the moves are
 * worked out first and stored together with the change.
 */
import type { Repo } from '@vibem/shared';
import { cloneBase, cloneUrlAt } from './clone-host.js';
import { providerRepoName } from './protect.js';
import type { GitProvider } from './provider.js';

/** Where the clone URLs of an integration come from: `own` = below `url`, else what the server gives. */
export interface CloneSource {
  own: boolean;
  url: string;
}

export interface RemoteMove {
  id: string;
  from: string;
  to: string;
}

/** Whether a change from `from` to `to` gives the repos other clone URLs. */
export const cloneSourceChanged = (from: CloneSource, to: CloneSource): boolean =>
  from.own !== to.own || (to.own && cloneBase(from.url) !== cloneBase(to.url));

/** `remote` below the address `to` instead of `from`; null when it is not below `from`. */
function rebase(remote: string, from: string, to: string): string | null {
  let url: URL;
  try {
    url = new URL(remote);
  } catch {
    return null;
  }
  const old = new URL(cloneBase(from));
  const prefix = old.pathname.replace(/\/+$/, '');
  if (url.origin !== old.origin || !url.pathname.startsWith(`${prefix}/`)) return null;
  return `${cloneBase(to)}${url.pathname.slice(prefix.length)}`;
}

/**
 * The moves for `repos`, those the integration hosts for their projects. `git` is its provider before the change: it
 * says which remotes are its own and what the server gives for them, and throws when it does not answer. Left alone:
 * SSH remotes and repos the provider does not have.
 */
export async function remoteMoves(
  repos: readonly Pick<Repo, 'id' | 'remote'>[],
  git: Pick<GitProvider, 'getRepo'>,
  from: CloneSource,
  to: CloneSource,
): Promise<RemoteMove[]> {
  const moves: RemoteMove[] = [];
  for (const { id, remote } of repos) {
    let next: string | null | undefined;
    if (from.own && to.own) {
      // The old address may be gone already: nobody is asked.
      next = rebase(remote, from.url, to.url);
    } else {
      const name = await providerRepoName(git, remote);
      const found = name ? await git.getRepo(name) : null;
      if (found) next = to.own ? cloneUrlAt(to.url, found.fullName) : found.advertisedCloneUrl;
    }
    if (next && next !== remote) moves.push({ id, from: remote, to: next });
  }
  return moves;
}
