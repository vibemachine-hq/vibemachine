/**
 * `vibem repo clone` / `vibem repo fetch` (task VM-804): git reads through the master's read proxy from inside a run,
 * without hand-built URLs or credentials. The proxy URL is `$VIBEM_GIT_PROXY_URL` (the node sets it in the session,
 * reachable from the container, with the master's CA in the session git config) or, from an older node,
 * `$VIBEM_API` + `/git-proxy` with `$VIBEM_CA_FILE`. The token is the run's proxy read token `$VIBEM_GIT_READ_TOKEN`
 * (an older master: `$VIBEM_GIT_TOKEN`); it is read from the env by an inline credential helper at every fetch, so it is
 * never written into the clone, its config or the command line. Pushes from such a clone go to a dead URL: runs never
 * push, their node does (the run branch of the session repos only).
 */
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { printGitCredential } from '@vibem/shared/light';

/** The user name the proxy expects (any is accepted; the token decides). */
const PROXY_USER = 'vibem-run';
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

export interface ProxyAccess {
  /** `https://master:3200/git-proxy` (no trailing slash). */
  base: string;
  /** `$VIBEM_CA_FILE` for the fallback URL (the session git config already trusts the node's proxy URL). */
  caFile?: string;
}

/** Where this session reaches the read proxy, or an error message saying why it cannot. */
export function proxyAccess(env: Readonly<Record<string, string | undefined>>): ProxyAccess | string {
  if (!env.VIBEM_GIT_READ_TOKEN && !(env.VIBEM_GIT_PROXY && env.VIBEM_GIT_TOKEN)) {
    return 'this session has no git read token (VIBEM_GIT_READ_TOKEN): vibem repo clone/fetch work inside runs, chats and controllers started by a master with the read proxy (VM-804)';
  }
  const own = env.VIBEM_GIT_PROXY_URL?.trim();
  if (own && /^https?:\/\//.test(own)) return { base: own.replace(/\/+$/, '') };
  const api = env.VIBEM_API?.trim();
  if (!api) return 'no VIBEM_GIT_PROXY_URL or VIBEM_API in this session: cannot find the git read proxy';
  let url: URL;
  try {
    url = new URL(api);
  } catch {
    return `VIBEM_API is not a URL: ${api}`;
  }
  const path = env.VIBEM_GIT_READ_PROXY ?? env.VIBEM_GIT_PROXY;
  const base = `${url.origin}${path && /^\/[A-Za-z0-9/_-]*$/.test(path) ? path.replace(/\/+$/, '') : '/git-proxy'}`;
  return { base, ...(url.protocol === 'https:' && env.VIBEM_CA_FILE ? { caFile: env.VIBEM_CA_FILE } : {}) };
}

/** The proxy URL of a project's repo: `<base>/<slug>/<repo>.git`. */
export function proxyRepoUrl(access: ProxyAccess, project: string, repo: string): string {
  if (!NAME.test(project)) throw new Error(`invalid project slug: ${project}`);
  const name = repo.replace(/\.git$/, '');
  if (!NAME.test(name)) throw new Error(`invalid repo name: ${repo}`);
  return `${access.base}/${project}/${name}.git`;
}

/** The inline helper: answers `get` with the token from the env at call time (nothing on disk or argv). */
export const ENV_CREDENTIAL_HELPER =
  '!f() { test "$1" = get || exit 0; t="${VIBEM_GIT_READ_TOKEN:-$VIBEM_GIT_TOKEN}"; test -n "$t" || exit 0; ' +
  `${printGitCredential(PROXY_USER, '$t')}; }; f`;

/**
 * git config for the proxy URL: the env credential helper (only for URLs under the proxy) and, for the fallback URL,
 * the master's CA. Key → value pairs, given as `-c` to a clone and stored in its local config afterwards.
 */
export function proxyConfig(access: ProxyAccess): [string, string][] {
  const prefix = `${access.base}/`;
  return [
    [`credential.${prefix}.helper`, ''],
    [`credential.${prefix}.helper`, ENV_CREDENTIAL_HELPER],
    ['credential.useHttpPath', 'true'],
    ...(access.caFile ? ([[`http.${prefix}.sslCAInfo`, access.caFile]] as [string, string][]) : []),
  ];
}

/** Dead push URL of a read-only clone (the run image's `git-remote-vibem-push-denied` explains it). */
export function deadPushUrl(repo: string): string {
  return `vibem-push-denied://${repo.replace(/[^A-Za-z0-9._-]/g, '_')}/read-only-clone`;
}

export interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}
export type GitRunner = (args: readonly string[], cwd?: string) => Promise<GitResult>;

/**
 * Real git with prompts off (a missing credential fails instead of waiting for a terminal), with the CLI's env: the
 * credential helper reads the read token from it.
 */
export function gitRunner(env: Readonly<Record<string, string | undefined>>): GitRunner {
  const childEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries({ ...process.env, ...env })) if (v !== undefined) childEnv[k] = v;
  childEnv.GIT_TERMINAL_PROMPT = '0';
  return (args, cwd) =>
    new Promise((resolve) => {
      execFile('git', [...args], { cwd, env: childEnv, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
        const code = err
          ? typeof (err as { code?: unknown }).code === 'number'
            ? (err as { code: number }).code
            : 1
          : 0;
        resolve({ code, stdout: String(stdout), stderr: String(stderr) });
      });
    });
}

const cflags = (config: [string, string][]) => config.flatMap(([k, v]) => ['-c', `${k}=${v}`]);

/** Clones a project's repo through the proxy into `dir`; the clone keeps fetching through it. */
export async function cloneRepo(
  git: GitRunner,
  access: ProxyAccess,
  input: { project: string; repo: string; dir: string; branch?: string; depth?: number },
): Promise<{ url: string; dir: string }> {
  const url = proxyRepoUrl(access, input.project, input.repo);
  const config = proxyConfig(access);
  const res = await git([
    ...cflags(config),
    'clone',
    '--quiet',
    ...(input.branch ? ['--branch', input.branch] : []),
    ...(input.depth ? ['--depth', String(input.depth), '--no-single-branch'] : []),
    url,
    input.dir,
  ]);
  if (res.code !== 0) throw new Error(cloneError(res.stderr, input.project, input.repo));
  const set = async (key: string, value: string, add = false) => {
    const r = await git(['-C', input.dir, 'config', ...(add ? ['--add'] : []), key, value]);
    if (r.code !== 0) throw new Error(`git config ${key} failed: ${r.stderr.trim()}`);
  };
  for (const [i, [k, v]] of config.entries()) await set(k, v, i > 0 && config[i - 1]![0] === k);
  await set('remote.origin.pushurl', deadPushUrl(input.repo));
  await set('vibem.project', input.project);
  await set('vibem.repo', input.repo.replace(/\.git$/, ''));
  return { url, dir: input.dir };
}

/** `git fetch --prune <remote>` in `dir` with the proxy credentials (also in a clone made before them). */
export async function fetchRepo(
  git: GitRunner,
  access: ProxyAccess,
  input: { dir: string; remote?: string; refs?: readonly string[] },
): Promise<string> {
  const res = await git([
    '-C',
    input.dir,
    ...cflags(proxyConfig(access)),
    'fetch',
    '--prune',
    input.remote ?? 'origin',
    ...(input.refs ?? []),
  ]);
  if (res.code !== 0) throw new Error(`git fetch failed: ${res.stderr.trim() || `exit ${res.code}`}`);
  return res.stderr.trim();
}

function cloneError(stderr: string, project: string, repo: string, what = 'git clone'): string {
  const text = stderr.trim();
  if (/\b404\b|not found/i.test(text)) {
    return `repo ${repo} of project ${project} not found, or this session may not read it (project runs read only their own project's repos; the run context lists their names)`;
  }
  if (/\b403\b/.test(text)) return `git read refused for this run type (permissions git.clone/git.fetch): ${text}`;
  if (/\b401\b|Authentication failed|could not read Username/i.test(text)) {
    return `the git read token was refused (revoked at run end, or the session started before the master issued one): ${text}`;
  }
  return `${what} failed: ${text || 'no output'}`;
}

/** A branch or tag head as `vibem repo heads` lists it (VM-1769). */
export interface RepoHead {
  /** `develop`, `v0.5.1` (without `refs/heads/` / `refs/tags/`). */
  name: string;
  kind: 'branch' | 'tag';
  sha: string;
}

/** `*` and `?` glob, else a substring; case-sensitive like ref names. */
function nameMatches(pattern: string, name: string): boolean {
  if (!/[*?]/.test(pattern)) return name.includes(pattern);
  const re = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  return new RegExp(`^${re}$`).test(name);
}

/**
 * The branch heads (and with `tags` the tags, annotated ones dereferenced) of a project's repo through the read proxy
 * (VM-1769: `git ls-remote`, nothing cloned), sorted by name; `patterns` keep names that contain one (or match it as a
 * glob with `*`/`?`).
 */
export async function repoHeads(
  git: GitRunner,
  access: ProxyAccess,
  input: { project: string; repo: string; tags?: boolean; patterns?: readonly string[] },
): Promise<RepoHead[]> {
  const url = proxyRepoUrl(access, input.project, input.repo);
  const res = await git([...cflags(proxyConfig(access)), 'ls-remote', url]);
  if (res.code !== 0) throw new Error(cloneError(res.stderr, input.project, input.repo, 'git ls-remote'));
  const heads = new Map<string, RepoHead>();
  for (const row of res.stdout.split('\n')) {
    const [sha, ref] = row.trim().split(/\s+/);
    if (!sha || !ref) continue;
    const branch = ref.startsWith('refs/heads/') ? ref.slice(11) : null;
    const tag = input.tags && ref.startsWith('refs/tags/') ? ref.slice(10) : null;
    if (branch) heads.set(`b:${branch}`, { name: branch, kind: 'branch', sha });
    else if (tag) {
      // `v1^{}` (the commit of an annotated tag) wins over the tag object.
      const peeled = tag.endsWith('^{}');
      const name = peeled ? tag.slice(0, -3) : tag;
      if (peeled || !heads.has(`t:${name}`)) heads.set(`t:${name}`, { name, kind: 'tag', sha });
    }
  }
  const patterns = input.patterns ?? [];
  return [...heads.values()]
    .filter((h) => !patterns.length || patterns.some((p) => nameMatches(p, h.name)))
    .sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === 'branch' ? -1 : 1));
}

/** Where `vibem repo cat` keeps its bare copies: `$VIBEM_REPO_CACHE`, else `$XDG_CACHE_HOME` or `~/.cache` + `vibem/repos`. */
export function repoCacheDir(env: Readonly<Record<string, string | undefined>>): string {
  if (env.VIBEM_REPO_CACHE?.trim()) return env.VIBEM_REPO_CACHE.trim();
  const base = env.XDG_CACHE_HOME?.trim() || join(env.HOME?.trim() || homedir(), '.cache');
  return join(base, 'vibem', 'repos');
}

/** `vibem repo cat` (VM-1769): a file's content, or a directory's entries (subdirectories end in `/`). */
export interface RepoCatResult {
  /** The commit the ref named. */
  commit: string;
  type: 'blob' | 'tree';
  content?: string;
  entries?: string[];
}

const FULL_SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

/**
 * One file (or directory listing) of a project's repo at a ref, read through the proxy without a working tree
 * (VM-1769): a bare copy per project and repo under `cacheDir` fetches every branch and tag (the first call like a clone,
 * later ones only what is new; skipped for a commit sha it already has, or with `fetch: false`), then git reads
 * `<ref>:<path>`. `ref`: a branch, tag or commit, with `~n`/`^` suffixes; branches are read as the remote has them.
 */
export async function repoCat(
  git: GitRunner,
  access: ProxyAccess,
  input: { project: string; repo: string; ref: string; path: string; cacheDir: string; fetch?: boolean },
): Promise<RepoCatResult> {
  const url = proxyRepoUrl(access, input.project, input.repo);
  const dir = join(input.cacheDir, input.project, `${input.repo.replace(/\.git$/, '')}.git`);
  if (!existsSync(join(dir, 'HEAD'))) {
    mkdirSync(dir, { recursive: true });
    const init = await git(['init', '--bare', '--quiet', dir]);
    if (init.code !== 0) throw new Error(`git init failed in ${dir}: ${init.stderr.trim()}`);
  }
  const commitOf = async (rev: string) => {
    const r = await git(['-C', dir, 'rev-parse', '--verify', '--quiet', `${rev}^{commit}`]);
    return r.code === 0 ? r.stdout.trim() : null;
  };
  const known = FULL_SHA.test(input.ref) ? await commitOf(input.ref) : null;
  if (input.fetch !== false && !known) {
    const res = await git([
      '-C',
      dir,
      ...cflags(proxyConfig(access)),
      'fetch',
      '--quiet',
      '--prune',
      '--no-tags',
      '--force',
      url,
      '+HEAD:refs/remotes/origin/HEAD',
      '+refs/heads/*:refs/remotes/origin/*',
      '+refs/tags/*:refs/tags/*',
    ]);
    if (res.code !== 0) throw new Error(cloneError(res.stderr, input.project, input.repo, 'git fetch'));
  }
  // A branch as the remote has it first (`develop~2` → `origin/develop~2`), then tags and commits.
  const m = /^([^~^]+)(.*)$/.exec(input.ref);
  const candidates = m ? [`refs/remotes/origin/${m[1]}${m[2]}`, input.ref] : [input.ref];
  let commit = known;
  for (const c of candidates) {
    if (commit) break;
    commit = await commitOf(c);
  }
  if (!commit) {
    throw new Error(
      `no branch, tag or commit ${input.ref} in ${input.project}/${input.repo} (vibem repo heads ${input.repo} lists the branches)`,
    );
  }
  const path = input.path.replace(/^(\.\/|\/)+/, '').replace(/\/+$/, '');
  const object = `${commit}:${path === '.' ? '' : path}`;
  const type = (await git(['-C', dir, 'cat-file', '-t', object])).stdout.trim();
  if (type === 'blob') {
    const blob = await git(['-C', dir, 'cat-file', 'blob', object]);
    if (blob.code !== 0) throw new Error(`git cat-file failed: ${blob.stderr.trim()}`);
    return { commit, type: 'blob', content: blob.stdout };
  }
  if (type === 'tree') {
    const tree = await git(['-C', dir, 'ls-tree', object]);
    if (tree.code !== 0) throw new Error(`git ls-tree failed: ${tree.stderr.trim()}`);
    const entries = tree.stdout
      .split('\n')
      .filter(Boolean)
      .map((row) => {
        const [meta, name] = row.split('\t');
        return meta?.split(' ')[1] === 'tree' ? `${name}/` : (name ?? '');
      });
    return { commit, type: 'tree', entries };
  }
  throw new Error(`no ${path || '/'} at ${input.ref} (${commit.slice(0, 12)}) in ${input.project}/${input.repo}`);
}
