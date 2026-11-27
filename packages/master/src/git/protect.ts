/**
 * Branch protection of project repos (task 287, SECURITY.md G5): the default branch and `merge_to` of every repo the
 * git provider hosts for VibeMachine accept pushes only from the provider's own identity (the admin account the master
 * acts as). Run containers already get a read-only token (task 238); this is the second layer for a leaked node push
 * token. Applied when a repo is provisioned or its branches change, and reconciled for every repo on master start.
 */
import type { Repo } from '@vibem/shared';
import type { GitProvider } from './provider.js';

type Git = Pick<GitProvider, 'capabilities' | 'getRepo' | 'protectBranches'>;

/** Loopback names of the master: equivalent spellings of the same host (task 426). */
const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1', '0.0.0.0']);
/** Names a provider repo can have; anything else is not looked up (no provider error for odd paths). */
const REPO_NAME = /^[a-z0-9][a-z0-9._-]{0,99}$/;

export interface NormalizedRemote {
  host: string;
  port: string;
  /** Lower-case path without dot segments, empty segments, percent-encoding, trailing slash and `.git`. */
  path: string;
}

/**
 * Normalises an http(s) remote for comparison (task 426): WHATWG parsing resolves dot segments and drops userinfo,
 * query and fragment are ignored, `//` collapses, percent-encoding is decoded, case is folded, the trailing slash and
 * `.git` go. Null for anything that is not an http(s) URL.
 */
export function normalizeRemote(remote: string): NormalizedRemote | null {
  let u: URL;
  try {
    u = new URL(remote.trim());
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  const segments = u.pathname
    .split('/')
    .filter(Boolean)
    .map((seg) => {
      try {
        return decodeURIComponent(seg);
      } catch {
        return seg;
      }
    });
  const path = segments
    .join('/')
    .toLowerCase()
    .replace(/\.git$/, '');
  return {
    host: u.hostname.toLowerCase().replace(/^\[|\]$/g, ''),
    port: u.port || (u.protocol === 'https:' ? '443' : '80'),
    path,
  };
}

function sameHost(a: NormalizedRemote, b: NormalizedRemote, anyLoopback: boolean): boolean {
  if (a.port !== b.port) return false;
  if (a.host === b.host) return true;
  if (LOOPBACK.has(a.host) && LOOPBACK.has(b.host)) return true;
  // A loopback spelling reaches the master itself, whatever name the provider uses for it.
  return anyLoopback && (LOOPBACK.has(a.host) || LOOPBACK.has(b.host));
}

/**
 * The provider repo name of a row whose remote the provider hosts (`…/<owner>/<name>.git`), else null. Equivalent
 * spellings match (see {@link normalizeRemote}); `anyLoopback` also treats a loopback host as the provider's host
 * (the strict check for controllers, task 426).
 */
export async function providerRepoName(
  git: Pick<GitProvider, 'getRepo'>,
  remote: string,
  opts: { anyLoopback?: boolean } = {},
): Promise<string | null> {
  const want = normalizeRemote(remote);
  if (!want) return null;
  const name = want.path.split('/').at(-1) ?? '';
  if (!REPO_NAME.test(name)) return null;
  const found = await git.getRepo(name);
  const have = found ? normalizeRemote(found.cloneUrl) : null;
  if (!found || !have) return null;
  return have.path === want.path && sameHost(want, have, opts.anyLoopback ?? false) ? found.name : null;
}

/**
 * Normalises an SSH remote (task 455): `ssh://[user@]host[:port]/path` (also `git+ssh://`, `ssh+git://`) and the
 * scp-like `[user@]host:path`. Same folding as {@link normalizeRemote}; the port is kept but SSH matching ignores it.
 * Null for anything else.
 */
export function normalizeSshRemote(remote: string): NormalizedRemote | null {
  const r = remote.trim();
  let host: string;
  let port = '22';
  let rawPath: string;
  if (/^(?:ssh|git\+ssh|ssh\+git):\/\//i.test(r)) {
    let u: URL;
    try {
      u = new URL(r.replace(/^[^:]+:/, 'ssh:'));
    } catch {
      return null;
    }
    host = u.hostname;
    port = u.port || '22';
    rawPath = u.pathname;
  } else {
    // scp-like: no scheme, `host:path` where the host part has no slash (a local path like `./a:b` is not a remote).
    const m = /^(?:[^@/\s]+@)?(\[[^\]]+\]|[^:/\s]+):(?!\/\/)(.*)$/.exec(r);
    if (!m) return null;
    host = m[1]!;
    rawPath = m[2]!;
  }
  const segments = rawPath
    .split('/')
    .filter((seg) => seg && seg !== '.')
    .map((seg) => {
      try {
        return decodeURIComponent(seg);
      } catch {
        return seg;
      }
    })
    .reduce<string[]>((acc, seg) => (seg === '..' ? acc.slice(0, -1) : [...acc, seg]), []);
  const path = segments
    .join('/')
    .toLowerCase()
    .replace(/\.git$/, '');
  if (!path) return null;
  return {
    host: host
      .toLowerCase()
      .replace(/^\[|\]$/g, '')
      .replace(/\.$/, ''),
    port,
    path,
  };
}

/** Is `remote` an SSH remote (URL or scp-like)? */
export function isSshRemote(remote: string): boolean {
  return normalizeSshRemote(remote) !== null;
}

/**
 * The provider repo name an SSH remote points at, else null (task 455). It matches when the host is the provider's
 * SSH host or its HTTP host (any port; `anyLoopback` also takes loopback spellings) and the path ends in the repo's
 * `owner/name` — or is its SSH/HTTP clone path.
 */
export async function providerRepoNameSsh(
  git: Pick<GitProvider, 'getRepo'>,
  remote: string,
  opts: { anyLoopback?: boolean } = {},
): Promise<string | null> {
  const want = normalizeSshRemote(remote);
  if (!want) return null;
  const name = want.path.split('/').at(-1) ?? '';
  if (!REPO_NAME.test(name)) return null;
  const found = await git.getRepo(name);
  if (!found) return null;
  const known = [normalizeRemote(found.cloneUrl), found.sshUrl ? normalizeSshRemote(found.sshUrl) : null].filter(
    (x): x is NormalizedRemote => x !== null,
  );
  const anyLoopback = opts.anyLoopback ?? false;
  const hostMatch = known.some(
    (k) =>
      k.host === want.host ||
      (LOOPBACK.has(k.host) && LOOPBACK.has(want.host)) ||
      (anyLoopback && (LOOPBACK.has(k.host) || LOOPBACK.has(want.host))),
  );
  if (!hostMatch) return null;
  const full = found.fullName.toLowerCase();
  const pathMatch = want.path === full || want.path.endsWith(`/${full}`) || known.some((k) => k.path === want.path);
  return pathMatch ? found.name : null;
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
