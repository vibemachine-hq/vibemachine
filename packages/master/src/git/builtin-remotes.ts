/**
 * Built-in repos stored with a loopback clone URL (VM-2906). A native install made before its installer wrote
 * `VIBEM_RUN_MASTER_URL` gave them `http://127.0.0.1:<port>/git/<name>.git`, which no run container and no other node
 * can reach. Once the master has a real base URL, their remotes follow it at start: the comparisons with the provider's
 * clone URL (branch protection, links, memory export) need the same URL too.
 */
import type { Repo } from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import { isLoopbackHost } from '../nodes/bootstrap-url.js';
import type { BuiltinGitProvider } from './builtin.js';
import { remoteName } from './provider-sync.js';
import { builtinRemote } from './ref-events.js';

/**
 * Moves the loopback remotes of repos this master hosts to the provider's clone URL; returns the repos moved. Left
 * alone: other hosts and ports, repos with a credential of their own, names the built-in server does not have. Nothing
 * moves while the master itself only has a loopback base URL.
 */
export function moveLoopbackRemotes(
  repos: Pick<Repositories['repos'], 'listAll' | 'update'>,
  git: Pick<BuiltinGitProvider, 'cloneUrl' | 'hasRepo'>,
  port: number,
): Repo[] {
  const moved: Repo[] = [];
  for (const repo of repos.listAll()) {
    const name = remoteName(repo);
    if (!name || !builtinRemote(repo.remote, name)) continue;
    const url = new URL(repo.remote);
    if (!isLoopbackHost(url.hostname) || Number(url.port || 80) !== port || !git.hasRepo(name)) continue;
    const remote = git.cloneUrl(name);
    if (isLoopbackHost(new URL(remote).hostname)) continue;
    const row = repos.update(repo.id, { remote });
    if (row) moved.push(row);
  }
  return moved;
}
