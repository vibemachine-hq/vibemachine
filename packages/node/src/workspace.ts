/**
 * Workspace manager (SPEC §6.1 step 2, §17 item 6; tasks 35, 154, 206, VM-952, VM-955).
 *
 * Every session (run, chat, takeover, workspace terminal, script) gets repositories of its own, cloned fresh from the
 * remotes; nodes keep no shared repo cache, no alternates and mount nothing but the session's own directories
 * (VM-805/VM-955):
 *
 *   <root>/<slug>/sessions/<id>/ws/           workspace repo on the session branch ("." in the run)
 *   <root>/<slug>/sessions/<id>/ws/<path>/    code repos on the session branch; reference repos detached
 *   <root>/<slug>/sessions/<id>/meta/         session git config + credential helper (+ clone plan; mounted read-only)
 *   <root>/<slug>/sessions/<id>/push/<r>.git  staging repo of post-run git (VM-953; never mounted)
 *   <root>/<slug>/sessions/<id>/state.json    node bookkeeping (never mounted)
 *   <root>/<slug>/browse/<repo>.git           the file browser's copy (§14.1), refreshed after pushes; never mounted
 *   <root>/<slug>/merges/<id>.git             throwaway repo of a node-side merge (task 333)
 *   <root>/<slug>/tracked-heads.json          tracked heads at the last session start (VM-772; commit ids only)
 *
 * Runs that clone their repos themselves (task VM-952, `PrepareInput.clone`): {@link WorkspaceManager.prepare} writes
 * the session git config and a clone plan into the meta dir and leaves `ws` empty; the run's clone step clones from
 * the remotes, then {@link WorkspaceManager.afterClone} finishes the session (rule files, fetch report, state).
 * Otherwise (a master without the git proxy, a run image without the clone step, an SSH remote the proxy does not
 * serve) the node clones each repo into the session itself, with its credentials on the command line only, before
 * the run starts. A kept session keeps its clone. Old shared mirrors (`<slug>/mirrors/`, before VM-955) are removed
 * once no session borrows from them ({@link WorkspaceManager.removeLegacyMirrors}).
 *
 * After the run (any session kind) the node imports the session branch from the (untrusted) session repo into the
 * session's staging repo with hooks and fsmonitor disabled, after checking the repo layout, and pushes it to the URL
 * from the master record — never to a URL a run could have written.
 *
 * Inside the container git uses `GIT_CONFIG_GLOBAL=<meta>/gitconfig`, whose credential helper answers only for the
 * URLs of this session's repos (any role, so fetch/pull/ls-remote work — task 300) with the
 * token from `$VIBEM_GIT_TOKEN` (never written to disk; since task 238 a **read-only** token — the push token stays
 * on the node, so pushes from the run are refused by the provider whatever the agent does). Repos the run may not
 * push to (`origin` not in `push_allow`, in `push_deny`, read-only/reference) get a dead `pushurl` plus a
 * `pushInsteadOf` rewrite in the read-only session config, so a push from the run fails with a clear error even if
 * the agent edits its repo config — and gets no credentials even if it bypasses both. The runtime mounts
 * {@link PreparedWorkspace.mounts} at the same paths (task 42).
 */
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  chmod,
  copyFile,
  lchown,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import type { GitIdentity, MergeBranchResult, RepoFetch, RuntimeMount } from '@vibem/shared';
import {
  ATTACHMENTS_DIR,
  DEFAULT_GIT_IDENTITY,
  GENERATED_RULES_FILES,
  gitIdentityEnv,
  mergeHead,
  generatedRules,
  isCoreDumpPath,
  isGeneratedRules,
  PUSH_FILE_LIMIT_BYTES,
  PUSH_REFUSED,
  RULES_MAX_BYTES,
  RULES_SOURCE,
  strayBranch,
  envCredentialHelper,
  printGitCredential,
} from '@vibem/shared/node';
import { gitEnv } from './git-env.js';
import {
  hasLfsObject,
  importLfsObjects,
  LFS_POINTER_MAX_BYTES,
  parseCatFileBatch,
  parseLfsPointer,
  uploadLfsObjects,
  type LfsPointer,
  type LfsProxy,
} from './lfs.js';
import { CLONE_PLAN_FILE, writeClonePlan, type ClonedRepo, type ClonePlan, type ClonePlanRepo } from './clone-plan.js';
import { removeTree } from './remove-tree.js';

/** Runs git; rejects with stderr on a non-zero exit. */
export interface GitRunner {
  run(
    args: readonly string[],
    /** `timeoutMs`: a shorter limit than the runner's default (push on demand, task VM-154). */
    opts?: {
      cwd?: string;
      env?: Readonly<Record<string, string>>;
      timeoutMs?: number;
      /** Written to git's stdin. */
      input?: string;
      /** How stdout is read (default utf8; latin1 = one character per byte). */
      encoding?: 'utf8' | 'latin1';
    },
  ): Promise<string>;
}

/** The git subcommand of an argument list (`-c k=v` and other leading options skipped). */
function subcommand(args: readonly string[]): string {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '-c' || a === '-C' || a === '--git-dir' || a === '--work-tree') i++;
    else if (!a.startsWith('-')) return a;
  }
  return '';
}

/**
 * Error message of a failed git call (task 327): the subcommand, then stderr without ssh's `@@@` banner lines; a
 * changed or unknown host key becomes one line `Host key verification failed for <host>`.
 */
export function gitFailure(args: readonly string[], stderr: string): string {
  const head = `git ${subcommand(args)} failed`;
  if (/Host key verification failed/i.test(stderr)) {
    const host =
      /Host key for (\S+) has changed/i.exec(stderr)?.[1] ?? /host key is known for (\S+)/i.exec(stderr)?.[1];
    return `${head}: Host key verification failed${host ? ` for ${host}` : ''}`;
  }
  const lines = stderr
    .split('\n')
    .map((l) => l.trimEnd())
    .filter((l) => l.trim() && !/^@+/.test(l.trim()));
  return `${head}: ${lines.join('\n').trim()}`;
}

export const hostGit = (timeoutMs = 10 * 60_000): GitRunner => ({
  run: (args, opts = {}) =>
    new Promise((resolve, reject) => {
      const child = execFile(
        'git',
        [...args],
        {
          cwd: opts.cwd,
          encoding: opts.encoding ?? 'utf8',
          // Never an inherited GIT_DIR/GIT_WORK_TREE: git works on the repo in `cwd` (VM-1103).
          env: gitEnv({ GIT_TERMINAL_PROMPT: '0', ...opts.env }),
          timeout: opts.timeoutMs ?? timeoutMs,
          maxBuffer: 16 * 1024 * 1024,
        },
        (err, stdout, stderr) => {
          if (err) reject(new GitError(gitFailure(args, String(stderr || err.message))));
          else resolve(stdout);
        },
      );
      if (opts.input !== undefined) {
        // git may exit before it has read everything; its exit code tells.
        child.stdin?.on('error', () => undefined);
        child.stdin?.end(opts.input);
      }
    }),
});

export class GitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GitError';
  }
}

export interface WorkspaceRepo {
  name: string;
  role: 'workspace' | 'code' | 'reference';
  /** Clone URL (resolved by the master from the provider ref). */
  remote: string;
  /** Path in the session workspace; the workspace repo is ".". */
  path: string;
  default_branch: string;
  merge_to: string;
  readonly: boolean;
  push_allow: readonly string[];
  push_deny: readonly string[];
}

/** HTTP credentials for fetching/pushing (repo-scoped machine account); passed per call, never stored. */
export interface GitCredentials {
  username: string;
  token: string;
  /**
   * Origin of the git provider the credentials belong to (`https://gitea.example:3000`). Git only hands them to URLs
   * of this origin, so a repo whose remote points elsewhere never receives them (task 235).
   */
  origin: string;
}

/**
 * How the node reaches this session's SSH repos (task VM-963): through the master's git proxy (`url` = its base as the
 * node reaches it, `…/git-proxy`) with the node's own proxy token; `ca` = the master's CA (PEM) for https, `resolve` =
 * git's `http.curloptResolve` entry for the certificate's host name. The deploy key never leaves the master.
 */
export interface SshCredentials {
  url: string;
  token: string;
  ca?: string;
  resolve?: string;
  /**
   * http(s) repos (by name) that go through the proxy too (VM-1355): the provider's credential expires within a
   * session (a GitHub App), so the node pushes them through the master, which reads it per request.
   */
  repos?: readonly string[];
}

/** Env marker of {@link Workspace.sshEnv}: the proxy base SSH remotes are rewritten to. */
const SSH_PROXY_ENV = 'VIBEM_NODE_SSH_PROXY';
/** Env marker of {@link Workspace.sshEnv}: the http(s) repos (comma-separated names) rewritten to the proxy too. */
const PROXY_REPOS_ENV = 'VIBEM_NODE_PROXY_REPOS';

/** Remote transports the node may use (git `protocol.<name>.allow`); `file` only for tests. */
export type GitProtocol = 'http' | 'https' | 'ssh' | 'file';

export interface WorkspaceOptions {
  /** Transports allowed for remotes (default http, https). Local paths and `file://` count as `file`. */
  protocols?: readonly GitProtocol[];
  /**
   * `uid:gid` that gets the session directory when the node itself runs as root, so `run_as: user` runs are never
   * root (task 139; default `1000:1000`, the run image's user).
   */
  sessionOwner?: string;
  /** The node process uid (tests; default `process.getuid()`). */
  processUid?: number;
  /** Largest file a pushed run commit may add (task VM-675; tests; default {@link PUSH_FILE_LIMIT_BYTES}). */
  pushFileLimitBytes?: number;
  /** Recursive chown (tests; default walks the tree with `lchown`). */
  chown?: (path: string, uid: number, gid: number) => Promise<void>;
}

export interface PrepareInput {
  projectSlug: string;
  /** Session id (run/chat/takeover ULID); names the session directory. */
  sessionId: string;
  /** Branch of the session, e.g. `vibem/run-<id>`. */
  branch: string;
  repos: readonly WorkspaceRepo[];
  credentials?: GitCredentials;
  /**
   * Credentials of generic remotes per repo name (task 332): used instead of `credentials` for the node's own fetches
   * of that repo (scoped to its remote's origin); never handed to the run.
   */
  remoteCredentials?: Readonly<Record<string, GitCredentials>>;
  /** Deploy key + pinned host keys for SSH remotes (task 323); without them SSH remotes are refused. */
  ssh?: SshCredentials;
  /** The run's container runs as root (config `run_as: root`, task 139): the session stays node-owned. */
  asRoot?: boolean;
  /**
   * Author and committer of the session's commits (task VM-1337: the project's `git.identity`), the `[user]` of the
   * session git config; default {@link NODE_DEFAULT_GIT_IDENTITY}.
   */
  identity?: GitIdentity;
  /**
   * Start the session repos elsewhere than the merge branch heads (a deployment's source, VM-255): a branch or tag
   * (repos that have it; the others start at their merge branch with a warning; none has it → GitError) or commits
   * per repo name (each must exist: fetched by id once if the clone lacks it, else GitError). Fresh sessions only.
   */
  start?: SessionStart;
  /**
   * Git provider origin the run's own credentials (`VIBEM_GIT_TOKEN` in its env) are valid for; defaults to
   * `credentials.origin`. The session credential helper answers only for allowed remotes of this origin.
   */
  gitOrigin?: string;
  /**
   * The master's read-only git proxy (`<master>/git-proxy`, task VM-237) for repos with node-only provider credentials
   * (`remoteCredentials`, Gitea regular mode): inside the run those repos fetch through it
   * (`url.<proxy>/<name>.git.insteadOf`), and the session credential helper answers for the proxy URLs with the run's
   * proxy read token (`VIBEM_GIT_TOKEN`) instead of the provider's.
   */
  readProxy?: string;
  /**
   * The master's internal CA inside the run when {@link readProxy} is https (task VM-580): git trusts it for the proxy
   * URL only (`http.<proxy>/.sslCAInfo`).
   */
  readProxyCaFile?: string;
  /**
   * Host-runtime runs (task VM-660): `vibem-master:<port>:<ip>` for `http.<proxy>/.curloptResolve`, so git reaches
   * the TLS read proxy under the certificate's name without an `/etc/hosts` entry.
   */
  readProxyResolve?: string;
  /**
   * The run may push its session branch through {@link readProxy} (task VM-806, the master checks every push): the
   * session repos it may change (not reference, not read-only) get `<proxy>/<repo name>.git` as their push URL instead
   * of the dead one. Repos in `push_allow` keep pushing to their remote.
   */
  pushProxy?: boolean;
  /**
   * The run clones its repos itself (task VM-952, VM-805): a fresh session gets a clone plan
   * ({@link PreparedWorkspace.clone}) instead of session repos the node clones. The caller runs the clone step in the
   * run's container, then {@link WorkspaceManager.afterClone}.
   * Ignored while any repo has an SSH remote the proxy does not serve ({@link readProxySsh}; then the node clones) or the
   * project has no repos. A kept session keeps the way it was prepared.
   */
  clone?: boolean;
  /**
   * The master's proxy serves SSH remotes too (task VM-960, `VIBEM_GIT_READ_PROXY_SSH`): SSH repos are rewritten to it
   * like provider repos, in every spelling of the remote ({@link sshRemoteSpellings}), and clone in the run (VM-961).
   * The deploy key stays on the node for its own git (post-run push, merges) and never reaches the run.
   */
  readProxySsh?: boolean;
}

/** Where session repos start instead of their merge branch heads (VM-255). */
export type SessionStart = { branch: string } | { tag: string } | { commits: Readonly<Record<string, string>> };

const START_REF = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,254}$/;
const START_SHA = /^[0-9a-f]{7,64}$/;

export interface PreparedRepo {
  name: string;
  role: WorkspaceRepo['role'];
  /** Absolute worktree path on the node. */
  dir: string;
  /** Session branch (null for reference repos: detached). */
  branch: string | null;
  /**
   * Commit the session started from; `''` = an unborn branch (the remote has no `merge_to` yet, task VM-69: the
   * agent's first commit becomes the root commit and the merge creates the branch).
   */
  base: string;
  readonly: boolean;
  /** A reference repo whose branch does not exist on the remote: its directory stays empty (task VM-69). */
  missing?: boolean;
  /** Pushes from inside the run are allowed for this repo. */
  pushAllowed: boolean;
}

export interface PreparedWorkspace {
  sessionId: string;
  /** Workspace root (the run's working directory). */
  dir: string;
  /** Session git config + credential helper (mount read-only). */
  metaDir: string;
  /** What the runtime mounts, each at its own path: the session repos (rw) and meta (read-only). */
  mounts: RuntimeMount[];
  /**
   * `uid:gid` to run the container as: the owner of the session directory (the node user), so the run can write its
   * repos (task 207). The run image's entrypoint gives an unknown uid a passwd entry and a writable HOME. `0:0` for
   * `asRoot`; a root node hands the session to {@link WorkspaceOptions.sessionOwner} instead of running it as root.
   */
  user: string;
  repos: PreparedRepo[];
  /** Env for git inside the run (plus `VIBEM_GIT_USER`/`VIBEM_GIT_TOKEN` from the master). */
  env: Record<string, string>;
  /** What the session lacks but runs without (an empty remote, a missing reference branch; task VM-69). */
  warnings?: string[];
  /** What fetching the non-workspace repos brought (task VM-772); absent without such repos. */
  fetched?: RepoFetch[];
  /**
   * A fresh session whose repos the run clones itself (task VM-952): the plan the clone step reads
   * (`VIBEM_CLONE_PLAN` = `path`). Until {@link WorkspaceManager.afterClone} the repos' `base` is unknown and the
   * session is not kept (no state file).
   */
  clone?: { path: string; plan: ClonePlan };
}

/** Node bookkeeping of a prepared session (outside the mounts, so a run cannot change it). */
interface SessionState {
  branch: string;
  /** `path`: the repo's folder below `ws` (`.` = the workspace repo); absent in sessions prepared before VM-2474. */
  repos: { name: string; base: string; path?: string; missing?: boolean }[];
  /** The run cloned the repos itself (VM-952): nothing is fetched for the session on resume. */
  cloned?: boolean;
}

/** A repo of the project while its session is prepared. */
interface SessionRepo extends PreparedRepo {
  /** The kept session does not have it: it came to the project after the session's first start (VM-2474). */
  absent?: boolean;
}

/** Commits a run made outside its run branch (VM-2422). */
export interface StrayCommits {
  /** Where they were: `branch feature/x` or `a detached HEAD`. */
  from: string;
  /** The branch of the staging repo that holds them, to push under the same name. */
  branch: string;
  /** Newest first. */
  commits: { sha: string; message: string }[];
}

/** What the run's clone step reported (task VM-952). */
export interface CloneResult {
  repos: readonly ClonedRepo[];
  warnings: readonly string[];
}

export const DEAD_PUSH_URL_PREFIX = 'vibem-push-denied://';

/** Branch names the node merges (task 333): git-safe, no option-like or path-escaping names. */
const SAFE_BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,254}$/;
export type { GitIdentity };

/** The node's commit identity without the project's `git.identity` (an older master; VM-1337). */
export const NODE_DEFAULT_GIT_IDENTITY: Readonly<GitIdentity> = DEFAULT_GIT_IDENTITY;

const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * Options for every git call of the node: repo-controlled hooks and fsmonitor never run on the host (task 206).
 * Command-line config wins over every config file, including ones a run might have written.
 */
const HARDENED = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false'] as const;

export class WorkspaceManager {
  private readonly protocols: readonly GitProtocol[];
  private readonly opts: WorkspaceOptions;
  /**
   * Tail of the queue of git operations per node-owned repo (task 477): a session's staging repo (push on demand vs
   * post-run git) and a project's file browser copy (pushes of parallel sessions); concurrent fetches and ref updates
   * in one repo fail ("already exists", "cannot lock ref").
   */
  private readonly locks = new Map<string, Promise<void>>();

  constructor(
    private readonly root: string,
    private readonly git: GitRunner = hostGit(),
    opts: WorkspaceOptions = {},
  ) {
    this.protocols = opts.protocols ?? ['http', 'https'];
    this.opts = opts;
  }

  /** The container user of a session (task 139): see {@link PreparedWorkspace.user}. */
  private async sessionUser(ws: string, asRoot: boolean): Promise<string> {
    if (asRoot) return '0:0';
    const uid = this.opts.processUid ?? process.getuid?.() ?? -1;
    if (uid !== 0) return ownerOf(ws);
    const owner = this.opts.sessionOwner ?? '1000:1000';
    const m = /^(\d+):(\d+)$/.exec(owner);
    if (!m || m[1] === '0') throw new GitError(`session owner ${owner} must be a non-root uid:gid`);
    await (this.opts.chown ?? chownTree)(ws, Number(m[1]), Number(m[2]));
    return owner;
  }

  /**
   * Config for git calls that talk to a repo's remote: only the allowed transports (never `ext::`/`fd::` helpers or
   * local paths in production), checked before git runs and enforced by git itself.
   */
  private remoteArgs(repo: WorkspaceRepo, env: Readonly<Record<string, string>> = {}): string[] {
    if (!repo.remote.trim()) throw new GitError(`${repo.name}: the repo has no remote (no git provider configured)`);
    const protocol = remoteProtocol(repo.remote);
    // SSH remotes only through the master's git proxy with the node's token (VM-963): the deploy key stays on the
    // master, ssh is never allowed here (an unrewritten spelling fails instead of using the node user's own keys).
    const proxy = env[SSH_PROXY_ENV];
    // http(s) repos of a provider whose credential expires (VM-1355): the record URL rewritten to the proxy.
    if (
      proxy &&
      (protocol === 'http' || protocol === 'https') &&
      (env[PROXY_REPOS_ENV] ?? '').split(',').includes(repo.name) &&
      /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(repo.name) &&
      !/[\s\0]/.test(repo.remote)
    ) {
      const transports = (['http', 'https', 'file'] as const).filter((p) => p !== 'file' || this.protocols.includes(p));
      return [
        '-c',
        'protocol.allow=never',
        ...transports.flatMap((p) => ['-c', `protocol.${p}.allow=always`]),
        '-c',
        `url.${proxy}/${repo.name}.git.insteadOf=${repo.remote.trim()}`,
      ];
    }
    if (protocol === 'ssh' && proxy) {
      const viaProxy = sshRemoteSpellings(repo.remote);
      if (!viaProxy) throw new GitError(`${repo.name}: this SSH remote cannot go through the master's git proxy`);
      const transports = (['http', 'https', 'file'] as const).filter((p) => p !== 'file' || this.protocols.includes(p));
      return [
        '-c',
        'protocol.allow=never',
        ...transports.flatMap((p) => ['-c', `protocol.${p}.allow=always`]),
        ...viaProxy.spellings.flatMap((sp) => ['-c', `url.${proxy}/${viaProxy.name}.git.insteadOf=${sp}`]),
      ];
    }
    const allowed = this.protocols.filter((p) => p !== 'ssh');
    if (!protocol || !(allowed as readonly string[]).includes(protocol)) {
      throw new GitError(
        `${repo.name}: remote transport ${protocol ?? 'helper'} is not allowed on this node` +
          (protocol === 'ssh' ? " (SSH repos go through the master's git proxy: no proxy token for this session)" : ''),
      );
    }
    return ['-c', 'protocol.allow=never', ...allowed.flatMap((p) => ['-c', `protocol.${p}.allow=always`])];
  }

  /**
   * The env that sends this session's SSH repos through the master's git proxy with the node's token (task VM-963):
   * the deploy key never reaches the node. The token, the proxy's CA (`<root>/.ssh/<slug>/<id>/ca.pem`, 0600 in 0700,
   * outside every mount) and git's resolve entry go into git config via `GIT_CONFIG_*` env (never argv), scoped to the
   * proxy URL; {@link remoteArgs} rewrites each SSH remote's spellings to the proxy (`insteadOf`). ssh itself is never
   * allowed on the node.
   */
  private async sshEnv(slug: string, id: string, ssh: SshCredentials | undefined): Promise<Record<string, string>> {
    if (!ssh?.token || !/^https?:\/\/[^\s]+$/.test(ssh.url)) return {};
    const base = ssh.url.replace(/\/+$/, '');
    const config: [string, string][] = [
      [
        `http.${base}/.extraHeader`,
        `Authorization: Basic ${Buffer.from(`vibem-node:${ssh.token}`).toString('base64')}`,
      ],
    ];
    if (ssh.ca) {
      const dir = this.sshDir(slug, id);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await chmod(dir, 0o700);
      const ca = join(dir, 'ca.pem');
      await writeFile(ca, ssh.ca, { mode: 0o600 });
      config.push([`http.${base}/.sslCAInfo`, ca]);
    }
    if (ssh.resolve) config.push([`http.${base}/.curloptResolve`, ssh.resolve]);
    return {
      [SSH_PROXY_ENV]: base,
      ...(ssh.repos?.length ? { [PROXY_REPOS_ENV]: ssh.repos.join(',') } : {}),
      GIT_CONFIG_COUNT: String(config.length),
      ...Object.fromEntries(
        config.flatMap(([k, v], i) => [
          [`GIT_CONFIG_KEY_${i}`, k],
          [`GIT_CONFIG_VALUE_${i}`, v],
        ]),
      ),
    };
  }

  private sshDir(slug: string, id: string): string {
    return join(this.root, '.ssh', slug, id);
  }

  projectDir(slug: string): string {
    return join(this.root, slug);
  }

  /**
   * Removes session directories (`<slug>/sessions/<id>`) whose session is not in `active` — after a node restart no
   * session survives, so a lost run's workspace would otherwise stay forever (task 274). Returns the removed ids; one
   * that cannot be removed goes to `failed` and does not keep the others (VM-2456).
   */
  async reapSessions(
    active: ReadonlySet<string>,
    failed: (id: string, err: Error) => void = () => undefined,
  ): Promise<string[]> {
    const removed: string[] = [];
    const slugs = await readdir(this.root).catch(() => [] as string[]);
    for (const slug of slugs) {
      const dir = join(this.projectDir(slug), 'sessions');
      for (const id of await readdir(dir).catch(() => [] as string[])) {
        if (active.has(id)) continue;
        try {
          await removeTree(join(dir, id));
          removed.push(id);
        } catch (err) {
          failed(id, err as Error);
        }
      }
    }
    return removed;
  }

  /**
   * The file browser's copy of a repo (SPEC §14.1, task 167; VM-955): a bare repo refreshed after each push from this
   * node. Never read, mounted or fetched for a session.
   */
  private browseDir(slug: string, repo: string): string {
    return join(this.projectDir(slug), 'browse', `${repo}.git`);
  }

  /** The shared per-project mirror of nodes before VM-955 (`<slug>/mirrors/<repo>.git`): only removed now. */
  private legacyMirrorDir(slug: string, repo: string): string {
    return join(this.projectDir(slug), 'mirrors', `${repo}.git`);
  }

  /**
   * Removes the old shared mirrors (`<root>/<slug>/mirrors/`, VM-955) of every project — or of `slug` — that no session
   * repo borrows objects from any more (a session prepared before VM-955 has an alternates file in its workspace
   * repo until it is released or dissociated on resume). Returns the removed directories. Node start and every
   * release call it.
   */
  async removeLegacyMirrors(slug?: string): Promise<string[]> {
    const removed: string[] = [];
    const slugs = slug ? [slug] : await readdir(this.root).catch(() => [] as string[]);
    for (const s of slugs) {
      if (!SAFE_NAME.test(s) || s.includes('..')) continue;
      const dir = join(this.projectDir(s), 'mirrors');
      if (!(await isDir(dir))) continue;
      const sessions = join(this.projectDir(s), 'sessions');
      let borrowed = false;
      for (const id of await readdir(sessions).catch(() => [] as string[])) {
        if (await lstat(join(sessions, id, 'ws', '.git', 'objects', 'info', 'alternates')).catch(() => null)) {
          borrowed = true;
          break;
        }
      }
      if (borrowed) continue;
      await rm(dir, { recursive: true, force: true });
      removed.push(dir);
    }
    return removed;
  }

  private sessionDir(slug: string, sessionId: string): string {
    return join(this.projectDir(slug), 'sessions', sessionId);
  }

  /** Runs `fn` while holding the repo's lock; operations on one repo run one after another, in call order. */
  private async withLock<T>(repoDir: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(repoDir) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((r) => (release = r));
    const tail = prev.then(() => mine);
    this.locks.set(repoDir, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.locks.get(repoDir) === tail) this.locks.delete(repoDir);
    }
  }

  private run(args: readonly string[], opts?: Parameters<GitRunner['run']>[1]): Promise<string> {
    return this.git.run([...HARDENED, ...args], opts);
  }

  /**
   * Clones or fetches every repo, then creates the session's repos. Re-preparing a session reuses it with the repos it has (one added to
   * the project since is named in the warnings, never cloned into it: VM-2474) and creates again
   * what it lacks of the directories it mounts (VM-2220): the meta dir is rewritten on every prepare; without its
   * worktree the session is prepared afresh, with a warning.
   */
  async prepare(input: PrepareInput): Promise<PreparedWorkspace> {
    assertSafeName(input.projectSlug, 'project slug');
    assertSafeName(input.sessionId, 'session id');
    const session = this.sessionDir(input.projectSlug, input.sessionId);
    const statePath = join(session, 'state.json');
    if (!(await readState(statePath)) || (await isDir(join(session, 'ws')))) return this.prepareSession(input);
    await rm(statePath, { force: true });
    const prepared = await this.prepareSession(input);
    const warning = 'session directory incomplete (its worktree was gone); recreated from the remotes';
    return { ...prepared, warnings: [warning, ...(prepared.warnings ?? [])] };
  }

  private async prepareSession(input: PrepareInput): Promise<PreparedWorkspace> {
    // A project without repos (the global controller's internal project on a master whose git provider hosts none,
    // task 428) gets a local scratch workspace: an empty git repo on the session branch, no remote, nothing pushed.
    if (input.repos.length === 0) return this.prepareScratch(input);
    const workspace = input.repos.filter((r) => r.role === 'workspace');
    if (workspace.length !== 1) throw new GitError('a project needs exactly one workspace repo');
    // Workspace first: the other repos live inside its directory.
    const repos = [...workspace, ...input.repos.filter((r) => r.role !== 'workspace')];
    for (const repo of repos) {
      assertSafeName(repo.name, 'repo name');
      if (repo.role !== 'workspace') safeRelPath(repo.path);
    }
    const session = this.sessionDir(input.projectSlug, input.sessionId);
    const ws = join(session, 'ws');
    const metaDir = join(session, 'meta');
    const statePath = join(session, 'state.json');
    // A session is reused only when its preparation finished (state written last); a half-prepared one is redone.
    const state = await readState(statePath);
    // The run clones its repos itself (VM-952); SSH remotes too where the master's proxy serves them (VM-961).
    const inRun = state
      ? state.cloned === true
      : input.clone === true &&
        repos.every((r) => remoteProtocol(r.remote) !== 'ssh' || (input.readProxySsh === true && !!input.readProxy));
    if (inRun) return this.prepareInRun(input, repos, state);
    if (!state) await removeTree(ws);
    await mkdir(metaDir, { recursive: true });
    const ssh = await this.sshEnv(input.projectSlug, input.sessionId, input.ssh);
    const nodeEnv = { ...credentialEnv(input.credentials), ...ssh };
    const prepared: SessionRepo[] = [];
    const warnings: string[] = [];
    const start = input.start;
    if (start && !state) checkStart(start, repos);
    /** Repos that had the start branch/tag (VM-255). */
    const startHits: string[] = [];
    for (const repo of repos) {
      const own = input.remoteCredentials?.[repo.name];
      const env = own ? { ...credentialEnv(own), ...ssh } : nodeEnv;
      // The session repo belongs to the run once it started: the node only trusts its own state file.
      const kept = state ? await keptRepo(ws, state, repo, repos) : undefined;
      const dir = sessionRepoDir(ws, repo, kept);
      const reference = repo.role === 'reference';
      const pushAllowed =
        !reference && !repo.readonly && repo.push_allow.includes('origin') && !repo.push_deny.includes('origin');
      if (state) warnings.push(...keptRepoNotes(repo, kept));
      let base: string | null;
      if (state && !kept) {
        prepared.push(absentRepo(repo, dir));
        continue;
      }
      if (kept) {
        base = kept.missing ? null : kept.base;
        // A session prepared before VM-955 borrows the old shared mirror's objects: it gets its own copy first.
        if (!kept.missing) await this.dissociate(input.projectSlug, repo.name, dir);
      } else {
        await this.cloneSessionRepo(dir, repo, input.branch, pushAllowed, env);
        let at: string | undefined;
        if (start) {
          at = await this.resolveStart(dir, repo, start, env);
          if (at) {
            if (!('commits' in start)) startHits.push(repo.name);
          } else if (!('commits' in start) && repo.role !== 'reference') {
            warnings.push(
              `${repo.name}: no ${'branch' in start ? `branch ${start.branch}` : `tag ${start.tag}`}; it starts at ${repo.merge_to}`,
            );
          }
        }
        base = await this.checkoutSessionRepo(dir, repo, input.branch, at);
      }
      const missing = base === null;
      if (missing) {
        warnings.push(
          `${repo.name}: reference branch ${repo.default_branch} does not exist on the remote; ${repo.path} is empty in this session`,
        );
      } else if (base === '') {
        warnings.push(
          `${repo.name}: the remote has no ${repo.merge_to} branch yet (empty repo); the session starts on a new branch without history and the merge creates ${repo.merge_to}`,
        );
      }
      prepared.push({
        name: repo.name,
        role: repo.role,
        dir,
        branch: reference ? null : input.branch,
        base: base ?? '',
        readonly: reference || repo.readonly,
        pushAllowed,
        ...(missing ? { missing: true } : {}),
      });
    }
    if (start && !('commits' in start) && !state && startHits.length === 0) {
      const what = 'branch' in start ? `branch ${start.branch}` : `tag ${start.tag}`;
      throw new GitError(
        `${what} was not found in any of the project's repos (${repos.map((r) => r.name).join(', ')})`,
      );
    }
    let fetched: RepoFetch[] = [];
    if (!state) {
      // Nested repos must not show up as untracked embedded repos in the workspace repo; generated rule files that
      // the project does not track are never committed (task 45).
      const nested = prepared.filter((r) => r.role !== 'workspace').map((r) => `/${relPath(ws, r.dir)}/`);
      const rules = await this.generateRules(ws);
      await writeFile(
        join(ws, '.git', 'info', 'exclude'),
        `# vibem: nested session repos\n${nested.join('\n')}\n` +
          // Files the owner attached to messages (task 537): committed only if the agent adds them on purpose.
          `# vibem: chat attachments\n/${ATTACHMENTS_DIR}/\n` +
          (rules.length ? `# vibem: rule files generated from ${RULES_SOURCE}\n${rules.join('\n')}\n` : ''),
      );
      fetched = await this.reportTracked(input, prepared, (dir, args) => this.run(['-C', dir, ...args]));
    }

    const env = await this.writeSessionConfig(input, repos, prepared, metaDir, true, warnings);
    if (!state) {
      const next: SessionState = {
        branch: input.branch,
        repos: prepared.map((r) => stateRepo(ws, r)),
      };
      await writeFile(statePath, `${JSON.stringify(next, null, 2)}\n`);
    }
    return {
      sessionId: input.sessionId,
      dir: ws,
      metaDir,
      // The session's own repos and its meta dir; no shared repo of the node (VM-955).
      mounts: [
        { source: ws, target: ws, readonly: false },
        { source: metaDir, target: metaDir, readonly: true },
      ],
      user: await this.sessionUser(ws, input.asRoot === true),
      repos: prepared.filter((r) => !r.absent),
      env,
      warnings,
      ...(fetched.length ? { fetched } : {}),
    };
  }

  /**
   * The session's git config and credential helper in the read-only meta dir (and, with `setPushUrls`, the proxy push
   * URL in each session repo, VM-806: set on every prepare, a resume may move it; a repo left out is named in
   * `warnings`). Returns the session's git env.
   */
  private async writeSessionConfig(
    input: PrepareInput,
    repos: readonly WorkspaceRepo[],
    prepared: readonly PreparedRepo[],
    metaDir: string,
    setPushUrls: boolean,
    warnings: string[],
  ): Promise<Record<string, string>> {
    // Pushes of the session branch through the master's proxy (VM-806); set on every prepare (a resume may move it).
    if (setPushUrls && input.pushProxy && input.readProxy && /^https?:\/\//.test(input.readProxy)) {
      const base = input.readProxy.replace(/\/+$/, '');
      for (const [i, repo] of repos.entries()) {
        const p = prepared[i]!;
        if (p.pushAllowed || p.readonly || p.role === 'reference' || p.missing) continue;
        // The run deleted this repo's folder: git would fail, or find the workspace repo around it (VM-2474).
        if (!(await isGitClone(p.dir))) continue;
        // The repo is the run's: the node writes only its own plain config file, named to git (VM-2853).
        const ws = join(this.sessionDir(input.projectSlug, input.sessionId), 'ws');
        const rel = join(relPath(ws, p.dir), '.git', 'config');
        if ((await readRegularFile(ws, rel, CONFIG_MAX)) === null) {
          warnings.push(
            `${repo.name}: its .git/config is not a plain file; the push URL of this session is not set in it`,
          );
          continue;
        }
        // A git killed while it wrote leaves its lock, and every resume would fail on it (VM-3201).
        const lock = await dropStaleLock(`${join(ws, rel)}.lock`);
        if (lock === 'stuck') {
          warnings.push(
            `${repo.name}: its .git/config.lock is not a plain file; the push URL of this session is not set in it`,
          );
          continue;
        }
        if (lock === 'removed') warnings.push(`${repo.name}: removed a .git/config.lock that a killed git left behind`);
        const config = ['config', '--file', join(ws, rel)];
        await this.run([...config, 'remote.origin.pushurl', `${base}/${repo.name}.git`]);
        await this.run([...config, ...PROXY_PUSH_CONFIG]);
      }
    }
    const allowedRemotes = repos.filter((_, i) => prepared[i]!.pushAllowed).map((r) => r.remote);
    const deniedRemotes = repos
      .filter((_, i) => !prepared[i]!.pushAllowed)
      .map((r) => ({ name: r.name, remote: r.remote }));
    const helper = join(metaDir, 'git-credential-vibem');
    // Repos fetched through the master's read proxy (task VM-237): their remotes are rewritten inside the run.
    const proxied = readProxyRewrites(input.readProxy, repos, input.remoteCredentials, input.readProxySsh === true);
    // Reads (fetch/pull/ls-remote) work for every session repo: the run's token is read-only (task 238), push denial
    // is the dead pushurl + pushInsteadOf below and the provider refusing the token (task 300).
    // The proxy answers for every repo the run's token may read (VM-804: its project's, the global controller's every
    // project's), so the helper answers for any URL under it — `vibem repo clone` uses that.
    const proxyBase = input.readProxy && /^https?:\/\//.test(input.readProxy) ? input.readProxy : undefined;
    await writeFile(
      helper,
      credentialHelperScript(
        repos.filter((r) => !proxied.some((p) => p.remote === r.remote)).map((r) => r.remote),
        input.gitOrigin ?? input.credentials?.origin,
        proxyBase,
      ),
    );
    await chmod(helper, 0o755);
    const gitconfig = join(metaDir, 'gitconfig');
    const proxyCa =
      input.readProxy && input.readProxyCaFile && /^https:/.test(input.readProxy)
        ? {
            url: `${input.readProxy.replace(/\/+$/, '')}/`,
            caFile: input.readProxyCaFile,
            ...(input.readProxyResolve ? { resolve: input.readProxyResolve } : {}),
          }
        : undefined;
    await writeFile(
      gitconfig,
      sessionGitConfig(helper, deniedRemotes, allowedRemotes, proxied, proxyCa, input.identity),
    );
    // Where `vibem repo clone/fetch` reaches the proxy from inside the run (VM-804); the token stays in the env.
    const proxyEnv: Record<string, string> = proxyBase ? { VIBEM_GIT_PROXY_URL: proxyBase.replace(/\/+$/, '') } : {};
    return { GIT_CONFIG_GLOBAL: gitconfig, GIT_TERMINAL_PROMPT: '0', ...proxyEnv };
  }

  /**
   * A session whose repos the run clones itself (task VM-952, VM-805). A fresh one gets an empty workspace directory,
   * the session git config and a clone plan in the meta dir: no mirror is fetched, no alternates file written, no
   * mirror mounted and nothing of another session reused; the run's clone step clones every repo fresh from its remote
   * with the run's own read credentials, then {@link afterClone} finishes the session. A kept session (resume, a later
   * turn) keeps its clone: no plan, nothing fetched.
   */
  private async prepareInRun(
    input: PrepareInput,
    repos: readonly WorkspaceRepo[],
    state: SessionState | null,
  ): Promise<PreparedWorkspace> {
    const session = this.sessionDir(input.projectSlug, input.sessionId);
    const ws = join(session, 'ws');
    const metaDir = join(session, 'meta');
    if (!state) {
      await removeTree(ws);
      await rm(join(metaDir, CLONE_PLAN_FILE), { force: true });
    }
    await mkdir(ws, { recursive: true });
    await mkdir(metaDir, { recursive: true });
    const start = state ? undefined : input.start;
    if (start) checkStart(start, repos);
    const proxyBase =
      input.pushProxy && input.readProxy && /^https?:\/\//.test(input.readProxy)
        ? input.readProxy.replace(/\/+$/, '')
        : undefined;
    const prepared: SessionRepo[] = [];
    const planned: ClonePlanRepo[] = [];
    const warnings: string[] = [];
    for (const repo of repos) {
      const kept = state ? await keptRepo(ws, state, repo, repos) : undefined;
      const dir = sessionRepoDir(ws, repo, kept);
      const reference = repo.role === 'reference';
      const readonly = reference || repo.readonly;
      const pushAllowed =
        !reference && !repo.readonly && repo.push_allow.includes('origin') && !repo.push_deny.includes('origin');
      if (state) warnings.push(...keptRepoNotes(repo, kept));
      if (state && !kept) {
        prepared.push(absentRepo(repo, dir));
        continue;
      }
      if (kept?.missing) {
        warnings.push(
          `${repo.name}: reference branch ${repo.default_branch} does not exist on the remote; ${repo.path} is empty in this session`,
        );
      }
      prepared.push({
        name: repo.name,
        role: repo.role,
        dir,
        branch: reference ? null : input.branch,
        base: kept?.base ?? '',
        readonly,
        pushAllowed,
        ...(kept?.missing ? { missing: true } : {}),
      });
      if (state) continue;
      // Only the node's allowed transports, as for its own fetches (never `ext::`/`fd::` helpers); SSH remotes reach
      // the run only rewritten to the proxy (VM-961).
      if (remoteProtocol(repo.remote) !== 'ssh') this.remoteArgs(repo);
      else if (!sshRemoteSpellings(repo.remote))
        throw new GitError(`${repo.name}: the SSH remote ${repo.remote} cannot be served through the git proxy`);
      const at =
        start && !reference
          ? 'commits' in start
            ? start.commits[repo.name]
              ? { commit: start.commits[repo.name]! }
              : undefined
            : 'branch' in start
              ? { branch: start.branch }
              : { tag: start.tag }
          : undefined;
      planned.push({
        name: repo.name,
        role: repo.role,
        dir,
        ...(repo.role === 'workspace' ? {} : { path: safeRelPath(repo.path) }),
        remote: repo.remote,
        track: reference ? repo.default_branch : repo.merge_to,
        ...(at ? { start: at } : {}),
        // Pushes from the run: the repo's remote (push_allow), the master's proxy (VM-806) or a dead URL.
        ...(pushAllowed
          ? {}
          : { pushurl: proxyBase && !readonly ? `${proxyBase}/${repo.name}.git` : deadPushUrl(repo.name) }),
        // Nested repos must not show up as untracked embedded repos in the workspace repo (rule files are added by
        // afterClone, they need the checkout); files the owner attached to messages are committed only on purpose.
        ...(repo.role === 'workspace'
          ? {
              exclude: [
                '# vibem: nested session repos',
                ...repos.filter((r) => r.role !== 'workspace').map((r) => `/${safeRelPath(r.path)}/`),
                '# vibem: chat attachments',
                `/${ATTACHMENTS_DIR}/`,
              ],
            }
          : {}),
      });
    }
    const env = await this.writeSessionConfig(input, repos, prepared, metaDir, state !== null, warnings);
    const plan: ClonePlan | undefined = state ? undefined : { version: 1, branch: input.branch, repos: planned };
    const path = plan ? await writeClonePlan(metaDir, plan) : undefined;
    return {
      sessionId: input.sessionId,
      dir: ws,
      metaDir,
      // The session's own repos and its meta dir; nothing shared.
      mounts: [
        { source: ws, target: ws, readonly: false },
        { source: metaDir, target: metaDir, readonly: true },
      ],
      user: await this.sessionUser(ws, input.asRoot === true),
      repos: prepared.filter((r) => !r.absent),
      env,
      warnings,
      ...(plan && path ? { clone: { path, plan } } : {}),
    };
  }

  /**
   * Finishes a session after the run's clone step (task VM-952): the start commits and missing reference repos the
   * step reported, its warnings, a start branch/tag that no repo has (GitError, as on the node's path), the rule files
   * generated from `.vibemachine/rules.md` (and excluded when untracked), what the other repos brought since this node
   * last started a session of the project (`fetched`, VM-772) and the state file that makes the session kept. The node
   * only reads the fresh clones (hooks and fsmonitor off), before the agent runs.
   */
  async afterClone(input: PrepareInput, ws: PreparedWorkspace, result: CloneResult): Promise<PreparedWorkspace> {
    assertSafeName(input.projectSlug, 'project slug');
    assertSafeName(input.sessionId, 'session id');
    if (!ws.clone) return ws;
    const byName = new Map(result.repos.map((r) => [r.name, r]));
    const repos = ws.repos.map((r) => {
      const got = byName.get(r.name);
      if (!got) throw new GitError(`${r.name}: the clone step did not report this repo`);
      const { missing: _drop, ...rest } = r;
      return { ...rest, base: got.base ?? '', ...(got.missing ? { missing: true } : {}) };
    });
    const read = (dir: string, args: string[]) => this.run(['-c', `safe.directory=${dir}`, '-C', dir, ...args]);
    const rev = (dir: string, ref: string) =>
      read(dir, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).then(
        (out) => out.trim(),
        () => '',
      );
    const start = input.start;
    if (start && !('commits' in start)) {
      let hit = false;
      for (const r of repos) {
        if (r.role === 'reference' || r.missing) continue;
        const ref = 'branch' in start ? `refs/remotes/origin/${start.branch}` : `refs/tags/${start.tag}`;
        if (await rev(r.dir, ref)) hit = true;
      }
      if (!hit) {
        const what = 'branch' in start ? `branch ${start.branch}` : `tag ${start.tag}`;
        throw new GitError(
          `${what} was not found in any of the project's repos (${repos.map((r) => r.name).join(', ')})`,
        );
      }
    }
    const rules = await this.generateRules(ws.dir, (args) => read(ws.dir, args));
    if (rules.length) {
      const exclude = join(ws.dir, '.git', 'info', 'exclude');
      const current = await readRegularFile(ws.dir, '.git/info/exclude', RULES_MAX_BYTES).then((t) => t ?? '');
      await writeFile(
        exclude,
        `${current}${current && !current.endsWith('\n') ? '\n' : ''}# vibem: rule files generated from ${RULES_SOURCE}\n${rules.join('\n')}\n`,
      );
    }
    const fetched = await this.reportTracked(input, repos, read);
    const next: SessionState = {
      branch: input.branch,
      repos: repos.map((r) => stateRepo(ws.dir, r)),
      cloned: true,
    };
    // A root node hands what it wrote to the session owner, as prepare does (task 139).
    const uid = this.opts.processUid ?? process.getuid?.() ?? -1;
    if (uid === 0 && input.asRoot !== true) {
      const [u, g] = ws.user.split(':').map(Number);
      for (const file of [...GENERATED_RULES_FILES, '.git/info/exclude']) {
        const path = join(ws.dir, file);
        if ((await lstat(path).catch(() => null))?.isFile()) await lchown(path, u!, g!);
      }
    }
    await writeFile(
      join(this.sessionDir(input.projectSlug, input.sessionId), 'state.json'),
      `${JSON.stringify(next, null, 2)}\n`,
    );
    const { clone: _done, ...rest } = ws;
    const warnings = [...(ws.warnings ?? []), ...result.warnings];
    return { ...rest, repos, warnings, ...(fetched.length ? { fetched } : {}) };
  }

  /**
   * What the session's other repos brought (VM-772): their tracked branch in the fresh clone against what this node saw
   * at the project's last session start (`<root>/<slug>/tracked-heads.json`: bookkeeping only, commit ids, no objects
   * are kept between sessions). Updates the file.
   */
  private async reportTracked(
    input: PrepareInput,
    repos: readonly PreparedRepo[],
    read: (dir: string, args: string[]) => Promise<string>,
  ): Promise<RepoFetch[]> {
    const rev = (dir: string, ref: string) =>
      read(dir, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).then(
        (out) => out.trim(),
        () => '',
      );
    const seenPath = join(this.projectDir(input.projectSlug), 'tracked-heads.json');
    const seen = await readFile(seenPath, 'utf8').then(
      (t) => JSON.parse(t) as Record<string, string>,
      () => ({}) as Record<string, string>,
    );
    const fetched: RepoFetch[] = [];
    for (const r of repos) {
      if (r.role === 'workspace') continue;
      const repo = input.repos.find((x) => x.name === r.name);
      if (!repo) continue;
      const tracked = repo.role === 'reference' ? repo.default_branch : repo.merge_to;
      const after = r.missing ? '' : await rev(r.dir, `refs/remotes/origin/${tracked}`);
      const before = seen[repo.name] ?? '';
      let newCommits: number | null = null;
      if (after && before === after) newCommits = 0;
      else if (after && before && (await rev(r.dir, before))) {
        newCommits = await read(r.dir, ['rev-list', '--count', `${before}..${after}`]).then(
          (out) => (Number.isNaN(Number.parseInt(out.trim(), 10)) ? null : Number.parseInt(out.trim(), 10)),
          () => null,
        );
      }
      fetched.push({
        repo: repo.name,
        branch: tracked,
        before: before || null,
        after: after || null,
        new_commits: newCommits,
      });
      if (after) seen[repo.name] = after;
    }
    if (fetched.length) {
      await mkdir(this.projectDir(input.projectSlug), { recursive: true });
      const tmp = `${seenPath}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
      await writeFile(tmp, `${JSON.stringify(seen, null, 2)}\n`);
      await rename(tmp, seenPath);
    }
    return fetched;
  }

  /**
   * The workspace of a project without repos (task 428): `ws` is a fresh local git repo on the session branch with no
   * remote and no commit, so tools that expect a repo work; no repo is reported, hence nothing is committed or pushed
   * after the run. A kept session (resume) reuses it.
   */
  private async prepareScratch(input: PrepareInput): Promise<PreparedWorkspace> {
    const session = this.sessionDir(input.projectSlug, input.sessionId);
    const ws = join(session, 'ws');
    const metaDir = join(session, 'meta');
    const statePath = join(session, 'state.json');
    const state = await readState(statePath);
    if (!state) await removeTree(ws);
    await mkdir(metaDir, { recursive: true });
    if (!state) {
      await mkdir(ws, { recursive: true });
      await this.run(['init', '--quiet', '-b', input.branch, ws]);
    }
    const helper = join(metaDir, 'git-credential-vibem');
    await writeFile(helper, credentialHelperScript([], undefined));
    await chmod(helper, 0o755);
    const gitconfig = join(metaDir, 'gitconfig');
    await writeFile(gitconfig, sessionGitConfig(helper, [], [], [], undefined, input.identity));
    if (!state) {
      const next: SessionState = { branch: input.branch, repos: [] };
      await writeFile(statePath, `${JSON.stringify(next, null, 2)}\n`);
    }
    return {
      sessionId: input.sessionId,
      dir: ws,
      metaDir,
      mounts: [
        { source: ws, target: ws, readonly: false },
        { source: metaDir, target: metaDir, readonly: true },
      ],
      user: await this.sessionUser(ws, input.asRoot === true),
      repos: [],
      env: { GIT_CONFIG_GLOBAL: gitconfig, GIT_TERMINAL_PROMPT: '0' },
    };
  }

  /**
   * Generates `CLAUDE.md` and `AGENTS.md` in a new session's workspace from `.vibemachine/rules.md` (SPEC §6.3, task 45)
   * so Claude Code and Codex read identical rules. A rule file that exists without the generated note is hand-written
   * and kept. Only regular files are read or written (a repo could commit symlinks pointing anywhere on the node).
   * Returns the exclude patterns of generated files the repo does not track.
   */
  private async generateRules(
    ws: string,
    git: (args: string[]) => Promise<string> = (args) => this.run(['-C', ws, ...args]),
  ): Promise<string[]> {
    const rules = await readRegularFile(ws, RULES_SOURCE, RULES_MAX_BYTES);
    if (rules === null) return [];
    const content = generatedRules(rules);
    const tracked = new Set((await git(['ls-files', '--', ...GENERATED_RULES_FILES])).split('\n').filter(Boolean));
    const excluded: string[] = [];
    for (const file of GENERATED_RULES_FILES) {
      const path = join(ws, file);
      const kind = await lstat(path).then(
        (st) => (st.isFile() ? 'file' : 'other'),
        () => 'missing' as const,
      );
      if (kind === 'other') continue;
      const current = kind === 'file' ? await readFile(path, 'utf8') : null;
      if (current !== null && !isGeneratedRules(current)) continue;
      if (current !== content) await writeFile(path, content);
      if (!tracked.has(file)) excluded.push(`/${file}`);
    }
    return excluded;
  }

  /**
   * Clones a repo for a session on the node (task VM-955; node-owned at this point, before the run starts): a fresh
   * repo of its own at `dir` with every remote branch as `origin/*`, fetched from the remote with the node's
   * credentials for this repo (command line and env only, never in the repo's config). No shared mirror, no
   * alternates, nothing of another session. Used when the run cannot clone itself (no git proxy, no clone step).
   */
  private async cloneSessionRepo(
    dir: string,
    repo: WorkspaceRepo,
    branch: string,
    pushAllowed: boolean,
    env: Record<string, string>,
  ): Promise<void> {
    const remote = this.remoteArgs(repo, env);
    await mkdir(dir, { recursive: true });
    await this.run(['init', '--quiet', '-b', repo.role === 'reference' ? 'vibem-detached' : branch, dir]);
    await this.run(['-C', dir, 'remote', 'add', 'origin', repo.remote]);
    if (!pushAllowed) await this.run(['-C', dir, 'config', 'remote.origin.pushurl', deadPushUrl(repo.name)]);
    await this.run(
      [
        ...remote,
        ...(env.VIBEM_GIT_TOKEN && env.VIBEM_GIT_ORIGIN ? credentialArgsFromEnv(env.VIBEM_GIT_ORIGIN) : []),
        '-C',
        dir,
        'fetch',
        '--quiet',
        '--no-tags',
        '--no-write-fetch-head',
        'origin',
        '+refs/heads/*:refs/remotes/origin/*',
      ],
      { env },
    );
  }

  /**
   * Checks out a freshly cloned session repo: the start commit `at`, else the session branch the remote already has
   * (pushed by an earlier session: continued), else the tracked branch. Returns that commit; `''` when the remote
   * lacks the code repo's `merge_to` (an empty remote: the session branch is unborn), null when it lacks a reference
   * repo's branch (the directory stays an empty repo; task VM-69).
   */
  private async checkoutSessionRepo(
    dir: string,
    repo: WorkspaceRepo,
    branch: string,
    at?: string,
  ): Promise<string | null> {
    const reference = repo.role === 'reference';
    const existing = reference || at ? '' : await this.revParse(dir, `refs/remotes/origin/${branch}`);
    const startRef = reference ? `refs/remotes/origin/${repo.default_branch}` : `refs/remotes/origin/${repo.merge_to}`;
    const start = at || existing || (await this.revParse(dir, startRef));
    if (!start && reference) {
      // The directory stays empty (task VM-69), as the run's clone step leaves it.
      await rm(join(dir, '.git'), { recursive: true, force: true });
      return null;
    }
    if (!start) return '';
    if (reference) await this.run(['-C', dir, 'checkout', '--quiet', '--detach', start]);
    else await this.run(['-C', dir, 'reset', '--quiet', '--hard', start]);
    return start;
  }

  /**
   * A session repo prepared before VM-955 borrows the objects of the old shared mirror (`objects/info/alternates`):
   * on its next prepare (a resumed idle session) the node copies the borrowed objects into the repo (`git repack -a
   * -d`) and drops the alternates file, so the session no longer needs the mirror or its mount. The repo is checked
   * like an untrusted one first (the run had it); a root node hands the new packs to the session owner.
   */
  private async dissociate(slug: string, repoName: string, dir: string): Promise<void> {
    const gitDir = join(dir, '.git');
    const alternates = join(gitDir, 'objects', 'info', 'alternates');
    if (!(await lstat(alternates).catch(() => null))) return;
    await assertPlainGitDir(gitDir, join(this.legacyMirrorDir(slug, repoName), 'objects'));
    const owner = await ownerOf(join(gitDir, 'objects'));
    await this.run(['-c', `safe.directory=${dir}`, '-C', dir, 'repack', '-a', '-d', '-q'], {
      env: { GIT_CONFIG_NOSYSTEM: '1', GIT_NO_LAZY_FETCH: '1' },
    });
    await rm(alternates, { force: true });
    const uid = this.opts.processUid ?? process.getuid?.() ?? -1;
    if (uid === 0) {
      const [u, g] = owner.split(':').map(Number);
      await (this.opts.chown ?? chownTree)(join(gitDir, 'objects'), u!, g!);
    }
  }

  /**
   * The commit a repo starts at for a session start (VM-255), or undefined when the repo has no such branch/tag (or
   * is not named in `commits`). Tags are fetched by name (auto-following misses tags off the branches); a commit the
   * fresh session repo lacks is fetched by id once. A named commit that cannot be found is a GitError.
   */
  private async resolveStart(
    dir: string,
    repo: WorkspaceRepo,
    start: SessionStart,
    env: Record<string, string>,
  ): Promise<string | undefined> {
    const fetch = (refspec: string) =>
      this.run(
        [
          ...this.remoteArgs(repo, env),
          ...(env.VIBEM_GIT_TOKEN && env.VIBEM_GIT_ORIGIN ? credentialArgsFromEnv(env.VIBEM_GIT_ORIGIN) : []),
          '-C',
          dir,
          'fetch',
          '--quiet',
          '--no-write-fetch-head',
          'origin',
          refspec,
        ],
        { env },
      ).then(
        () => true,
        () => false,
      );
    if ('branch' in start) return (await this.revParse(dir, `refs/remotes/origin/${start.branch}`)) || undefined;
    if ('tag' in start) {
      await fetch(`+refs/tags/${start.tag}:refs/tags/${start.tag}`);
      return (await this.revParse(dir, `refs/tags/${start.tag}`)) || undefined;
    }
    const sha = start.commits[repo.name];
    if (!sha) return undefined;
    let found = await this.revParse(dir, sha);
    if (!found && /^[0-9a-f]{40,64}$/.test(sha)) {
      // Not on any branch the remote has (e.g. a deleted branch): servers that allow it hand it out by id.
      await fetch(sha);
      found = await this.revParse(dir, sha);
    }
    if (!found) throw new GitError(`${repo.name}: commit ${sha} was not found (fetched ${repo.remote})`);
    return found;
  }

  private async revParse(repoDir: string, ref: string): Promise<string> {
    return this.run(['-C', repoDir, 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).then(
      (s) => s.trim(),
      () => '',
    );
  }

  /**
   * After the run: imports the session branch of a repo from the session repo into the session's staging repo and pushes it to the
   * repo's recorded remote with the node's credentials. The session repo is untrusted (the run could write all of
   * it): its layout is checked first, and git reads it with hooks and fsmonitor disabled. Never forced: a rewritten
   * branch is refused by the remote.
   *
   * `imported` (push on demand, task VM-154): the branch was imported by {@link commits} while the run was frozen, so
   * the push reads only the node-owned staging repo (the live run cannot interfere); `timeoutMs` bounds the push.
   */
  async push(
    slug: string,
    sessionId: string,
    repo: WorkspaceRepo,
    branch: string,
    credentials?: GitCredentials,
    ssh?: SshCredentials,
    opts: { imported?: boolean; timeoutMs?: number; to?: string } = {},
  ): Promise<void> {
    if (repo.role === 'reference') throw new GitError(`${repo.name}: reference repos are not pushed`);
    assertSafeName(slug, 'project slug');
    assertSafeName(sessionId, 'session id');
    const env = { ...credentialEnv(credentials), ...(await this.sshEnv(slug, sessionId, ssh)) };
    const staging = this.stagingDir(slug, sessionId, repo.name);
    await this.withLock(staging, async () => {
      if (!opts.imported) await this.importBranch(slug, sessionId, repo, branch);
      // The remote's branches (the file check compares against them), fetched with the node's credentials from the
      // record URL; mostly known objects already, the import brought the session's history.
      await this.run(
        [
          ...this.remoteArgs(repo, env),
          ...(env.VIBEM_GIT_TOKEN && env.VIBEM_GIT_ORIGIN ? credentialArgsFromEnv(env.VIBEM_GIT_ORIGIN) : []),
          '-C',
          staging,
          'fetch',
          '--quiet',
          '--prune',
          '--no-tags',
          repo.remote,
          '+refs/heads/*:refs/remotes/origin/*',
        ],
        { env },
      );
      await this.checkPushedFiles(staging, repo, branch);
      await this.pushLfsObjects(staging, repo, branch, credentials, env, ssh, opts.timeoutMs);
      await this.run(
        [
          '-C',
          staging,
          ...this.remoteArgs(repo, env),
          ...credentialArgs(credentials),
          'push',
          '--quiet',
          repo.remote,
          `refs/heads/${branch}:refs/heads/${opts.to ?? branch}`,
        ],
        { env, ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}) },
      );
    });
    // The file browser's copy of the repo (SPEC §14.1, task 167; never read or mounted by sessions, VM-955):
    // refreshed after a push. Best effort.
    await this.withLock(this.browseDir(slug, repo.name), () => this.syncBrowseCopy(slug, repo, env)).catch(
      () => undefined,
    );
  }

  /**
   * The last guard before a run branch leaves the node (task VM-675): commits not yet on the remote (not reachable
   * from any `origin` ref of the staging repo) must not add a file over the size limit or a file named like a core dump.
   * Throws a GitError starting with {@link PUSH_REFUSED} that names the commit and the file; nothing is pushed and the
   * branch stays in the staging repo and the session for a fix.
   */
  private async checkPushedFiles(staging: string, repo: WorkspaceRepo, branch: string): Promise<void> {
    const limit = this.opts.pushFileLimitBytes ?? PUSH_FILE_LIMIT_BYTES;
    const range = [`refs/heads/${branch}`, '--not', '--remotes=origin'];
    // Blobs over the limit the new commits bring (`~<oid>` lines of the omitted objects).
    const objects = await this.run([
      '-C',
      staging,
      'rev-list',
      '--objects',
      `--filter=blob:limit=${limit}`,
      '--filter-print-omitted',
      ...range,
    ]);
    const big = new Set(
      objects
        .split('\n')
        .filter((l) => l.startsWith('~'))
        .map((l) => l.slice(1).trim()),
    );
    // Files each new commit adds or changes, with their blob ids.
    const log = await this.run([
      '-C',
      staging,
      'log',
      '-z', // paths as they are: git quotes none
      '-c', // merge commits: the files that differ from every parent
      '--raw',
      '--no-abbrev',
      '--no-renames',
      '--diff-filter=AMT',
      '--format=%x01%H',
      ...range,
    ]);
    const found: string[] = [];
    let commit = '';
    const tokens = log.split('\0');
    for (let i = 0; i < tokens.length; i++) {
      // The first entry of a commit follows a newline.
      const token = tokens[i]!.replace(/^\n/, '');
      if (token.startsWith('\x01')) commit = token.slice(1);
      else if (token.startsWith(':')) {
        // `:<mode> <mode> <blob> <blob> <status>`, for a merge with a mode and a blob per parent: the last is the new
        // one; then the path.
        const blob = token.split(' ').at(-2) ?? '';
        const path = tokens[++i] ?? '';
        const core = isCoreDumpPath(path);
        if (!core && !big.has(blob)) continue;
        const bytes = Number((await this.run(['-C', staging, 'cat-file', '-s', blob]).catch(() => '0')).trim());
        const size = `${(bytes / 1024 / 1024).toFixed(1)} MB`;
        // eslint-disable-next-line no-control-regex
        const shown = /[\u0000-\u001f\u007f-\u009f]/.test(path) ? JSON.stringify(path) : path;
        found.push(`commit ${commit.slice(0, 12)} adds ${shown} (${core ? `core dump name, ${size}` : size})`);
        if (found.length >= 5) break;
      }
    }
    if (found.length === 0) return;
    throw new GitError(
      `${PUSH_REFUSED} ${found.join('; ')} — files over ${Math.round(limit / 1024 / 1024)} MB and core dumps are ` +
        `never pushed. The branch ${branch} of ${repo.name} stays on the node: remove the file from the run's commits ` +
        `(git rm --cached + rewrite them) and push again.`,
    );
  }

  /**
   * Uploads the contents of the files the new commits keep in Git LFS (task VM-2410), before the branch: the commits
   * hold only pointers, and the hook of git-lfs that uploads the rest never runs on the node. Throws a GitError
   * starting with {@link PUSH_REFUSED} when the remote would get a pointer without its contents.
   */
  private async pushLfsObjects(
    staging: string,
    repo: WorkspaceRepo,
    branch: string,
    credentials: GitCredentials | undefined,
    env: Record<string, string>,
    ssh: SshCredentials | undefined,
    timeoutMs?: number,
  ): Promise<void> {
    const pointers = await this.newLfsPointers(staging, branch);
    if (pointers.length === 0) return;
    const missing: typeof pointers = [];
    for (const p of pointers) if (!(await hasLfsObject(staging, p))) missing.push(p);
    const refuse = (files: typeof pointers, why: string) =>
      new GitError(
        `${PUSH_REFUSED} the contents of ${files
          .slice(0, 5)
          .map((p) => p.path)
          .join(', ')}${files.length > 5 ? ` and ${files.length - 5} more` : ''} (Git LFS) are not on the remote: ` +
          `${why}. Without them the branch would hold only pointers. The branch ${branch} of ${repo.name} stays on ` +
          `the node: fix this and push again, or commit the files without Git LFS (git lfs untrack + rewrite the commits).`,
      );
    // A pointer the remote's history already has (a restored file) brings nothing new.
    const unknown = async (list: typeof pointers) => {
      const added: typeof pointers = [];
      for (const p of list) {
        const known = await this.run([
          '-C',
          staging,
          'log',
          '--max-count=1',
          '--format=%H',
          `--find-object=${p.blob}`,
          '--remotes=origin',
        ]);
        if (!known.trim()) added.push(p);
      }
      return added;
    };
    const proxy = lfsProxy(repo, env, ssh);
    const blocked = await this.lfsBlocked(staging, repo, branch, !!proxy);
    if (blocked) {
      const added = await unknown(pointers);
      if (added.length > 0) throw refuse(added, blocked);
      return;
    }
    await this.run(['-C', staging, 'remote', 'set-url', 'origin', repo.remote]);
    try {
      if (proxy) return await uploadLfsObjects(proxy, staging, pointers, missing, timeoutMs);
      await this.run(
        [
          '-C',
          staging,
          ...this.remoteArgs(repo, env),
          ...credentialArgs(credentials),
          // Never the address a commit names (.lfsconfig).
          ...(lfsEndpoint(repo.remote) ? ['-c', `lfs.url=${lfsEndpoint(repo.remote)}`] : []),
          // A file whose contents the session lacks is fine only when the server has them.
          '-c',
          'lfs.allowincompletepush=false',
          'lfs',
          'push',
          'origin',
          `refs/heads/${branch}`,
        ],
        { env, ...(timeoutMs ? { timeoutMs } : {}) },
      );
    } catch (err) {
      const added = await unknown(missing.length > 0 ? missing : pointers);
      if (added.length === 0 && missing.length === pointers.length) return;
      const why = (err as Error).message.replace(/\s+/g, ' ').slice(0, 500);
      throw refuse(added.length > 0 ? added : pointers, `the upload failed (${why})`);
    }
  }

  /** Why the node cannot upload LFS contents for this repo, or undefined. */
  private async lfsBlocked(
    staging: string,
    repo: WorkspaceRepo,
    branch: string,
    proxied: boolean,
  ): Promise<string | undefined> {
    const urls = await this.run([
      '-C',
      staging,
      'config',
      `--blob=refs/heads/${branch}:.lfsconfig`,
      '--get-regexp',
      '^(lfs\\.(push)?url|remote\\..*\\.lfs(push)?url)$',
    ]).catch(() => '');
    const own = lfsEndpoint(repo.remote);
    const plain = (url: string) => url.trim().replace(/\/+$/, '');
    const other = urls
      .split('\n')
      .filter(Boolean)
      .map((l) => plain(l.slice(l.indexOf(' ') + 1)))
      .find((url) => url !== own);
    if (other !== undefined)
      return "the repo's .lfsconfig names another LFS server, and the node uploads only to the repo's own";
    if (proxied) return undefined;
    const installed = await this.run(['lfs', 'version']).then(
      () => true,
      () => false,
    );
    return installed ? undefined : 'git-lfs is not installed on the node';
  }

  /** The Git LFS pointers among the files the commits not yet on the remote bring (one entry per pointer). */
  private async newLfsPointers(
    staging: string,
    branch: string,
  ): Promise<(LfsPointer & { blob: string; path: string })[]> {
    const objects = await this.run([
      '-c',
      'core.quotePath=false',
      '-C',
      staging,
      'rev-list',
      '--objects',
      `--filter=blob:limit=${LFS_POINTER_MAX_BYTES}`,
      `refs/heads/${branch}`,
      '--not',
      '--remotes=origin',
    ]);
    // `<id> <path>`; commits have no path. Trees are dropped below (only blobs are read).
    const paths = new Map<string, string>();
    for (const line of objects.split('\n')) {
      const space = line.indexOf(' ');
      if (space > 0 && line.length > space + 1) paths.set(line.slice(0, space), line.slice(space + 1));
    }
    const found: (LfsPointer & { blob: string; path: string })[] = [];
    const ids = [...paths.keys()];
    for (let i = 0; i < ids.length; i += 5000) {
      const input = `${ids.slice(i, i + 5000).join('\n')}\n`;
      const types = await this.run(['-C', staging, 'cat-file', '--batch-check'], { input });
      const blobs = types
        .split('\n')
        .map((l) => l.split(' '))
        .filter(([, type]) => type === 'blob')
        .map(([id]) => id!);
      if (blobs.length === 0) continue;
      const out = await this.run(['-C', staging, 'cat-file', '--batch'], {
        input: `${blobs.join('\n')}\n`,
        encoding: 'latin1',
      });
      for (const [blob, text] of parseCatFileBatch(out)) {
        const pointer = parseLfsPointer(text);
        if (pointer) found.push({ ...pointer, blob, path: paths.get(blob)! });
      }
    }
    return found;
  }

  /**
   * The session's commits on `branch` since `base` (newest first, at most 500), read from the staging repo after importing
   * the branch the same hardened way as {@link push} (task 269). A branch the run deleted yields no commits.
   */
  async commits(
    slug: string,
    sessionId: string,
    repo: WorkspaceRepo,
    branch: string,
    base: string,
  ): Promise<{ sha: string; message: string }[]> {
    if (repo.role === 'reference') return [];
    let staging: string;
    try {
      staging = await this.withLock(this.stagingDir(slug, sessionId, repo.name), () =>
        this.importBranch(slug, sessionId, repo, branch),
      );
    } catch (err) {
      if (missingRef(err)) return [];
      throw err;
    }
    if (base !== '' && !/^[0-9a-f]{40,64}$/.test(base)) throw new GitError(`invalid base commit ${base.slice(0, 80)}`);
    // An unborn start (`''`, task VM-69): every commit of the branch is the session's.
    const out = await this.run([
      '-C',
      staging,
      'log',
      '--max-count=500',
      '--format=%H%x09%s',
      base ? `${base}..refs/heads/${branch}` : `refs/heads/${branch}`,
    ]);
    return out
      .split('\n')
      .filter(Boolean)
      .map((l) => {
        const tab = l.indexOf('\t');
        return { sha: l.slice(0, tab), message: l.slice(tab + 1) };
      });
  }

  /**
   * Run-end path guard and lane warnings (VM-2002). A successful push already imported the exact branch and
   * fetched the trusted remote's heads. Never take the target ref from the agent's writable clone.
   */
  async changedPaths(
    slug: string,
    sessionId: string,
    repo: WorkspaceRepo,
    branch: string,
    base: string,
    pushed = false,
  ): Promise<string[]> {
    if (repo.role === 'reference') return [];
    if (base !== '' && !/^[0-9a-f]{40,64}$/.test(base)) throw new GitError(`invalid base commit ${base.slice(0, 80)}`);
    assertSafeName(slug, 'project slug');
    assertSafeName(sessionId, 'session id');
    const staging = this.stagingDir(slug, sessionId, repo.name);
    return this.withLock(staging, async () => {
      const head = `refs/heads/${branch}`;
      const target = `refs/remotes/origin/${repo.merge_to}`;
      if (!pushed) await this.importBranch(slug, sessionId, repo, branch);
      let from = base;
      if (base) {
        try {
          // Standalone callers have no push fetch. Missing targets, offline remotes and divergent start refs
          // retain the session diff. Only move forward from the recorded start.
          if (!pushed) {
            await this.run([
              ...this.remoteArgs(repo),
              '-C',
              staging,
              'fetch',
              '--quiet',
              '--no-tags',
              repo.remote,
              `+refs/heads/${repo.merge_to}:${target}`,
            ]);
          }
          const common = (await this.run(['-C', staging, 'merge-base', target, head])).trim();
          if (common !== base) {
            await this.run(['-C', staging, 'merge-base', '--is-ancestor', base, common]);
            from = common;
          }
        } catch {
          // Fall back to the full session diff.
        }
      }
      const out = from
        ? await this.run(['-C', staging, 'diff', '-z', '--name-only', '--no-renames', from, head])
        : await this.run(['-C', staging, 'ls-tree', '-r', '-z', '--name-only', head]);
      return out.split('\0').filter(Boolean).slice(0, 2000);
    });
  }

  /**
   * Imports the session branch from the (untrusted) session repo into the session's node-owned staging repo (task
   * VM-953: `<session>/push/<repo>.git`, never mounted, removed with the session; no shared mirror) and returns it.
   * Callers hold the staging repo's lock.
   */
  private async importBranch(slug: string, sessionId: string, repo: WorkspaceRepo, branch: string): Promise<string> {
    const staging = this.stagingDir(slug, sessionId, repo.name);
    const own = `refs/heads/${branch}`;
    let missing: unknown;
    let gitDir: string;
    try {
      gitDir = await this.fetchSession(slug, sessionId, repo, [`+${own}:${own}`]);
    } catch (err) {
      if (!missingRef(err)) throw err;
      missing = err;
      gitDir = this.sessionGitDir(slug, sessionId, repo);
    }
    // Files in Git LFS: the commits hold only pointers (VM-2410).
    await importLfsObjects(gitDir, staging);
    // Commits that continue the run branch on another one count as the run branch (VM-2422, strayCommits).
    const taken = await this.revParse(staging, `${TAKEN_REFS}/${branch}`);
    if (taken) {
      const tip = missing ? '' : await this.revParse(staging, own);
      if (!tip || (await this.isAncestor(staging, tip, taken))) {
        await this.run(['-C', staging, 'update-ref', own, taken]);
      }
    } else if (missing) throw missing;
    return staging;
  }

  private isAncestor(repoDir: string, ancestor: string, of: string): Promise<boolean> {
    return this.run(['-C', repoDir, 'merge-base', '--is-ancestor', ancestor, of]).then(
      () => true,
      () => false,
    );
  }

  private sessionGitDir(slug: string, sessionId: string, repo: WorkspaceRepo): string {
    const ws = join(this.sessionDir(slug, sessionId), 'ws');
    return join(repo.role === 'workspace' ? ws : join(ws, safeRelPath(repo.path)), '.git');
  }

  /**
   * Finds the commits a run made since `since` (ms) outside its run branch (VM-2422): on the checked-out HEAD (another
   * branch, or none) and on other local branches, as far as neither the run branch nor a branch of the remote has them.
   * When HEAD continues the run branch it becomes the run branch: {@link commits}, {@link push} and
   * {@link changedPaths} take it from then on. Everything else is returned, each on a branch of the staging repo to push
   * with `imported`; commits the run branch has under another id (cherry-picked, rebased) are left out.
   */
  async strayCommits(
    slug: string,
    sessionId: string,
    repo: WorkspaceRepo,
    branch: string,
    base: string,
    since: number,
  ): Promise<StrayCommits[]> {
    if (repo.role === 'reference') return [];
    if (base !== '' && !/^[0-9a-f]{40,64}$/.test(base)) throw new GitError(`invalid base commit ${base.slice(0, 80)}`);
    const staging = this.stagingDir(slug, sessionId, repo.name);
    return this.withLock(staging, async () => {
      await this.importBranch(slug, sessionId, repo, branch).catch((err: unknown) => {
        if (!missingRef(err)) throw err;
      });
      const gitDir = await this.fetchSession(slug, sessionId, repo, [`+refs/heads/*:${SESSION_REFS}/heads/*`]);
      const headTip = await this.fetchSession(slug, sessionId, repo, [`+HEAD:${SESSION_REFS}/head`]).then(
        () => this.revParse(staging, `${SESSION_REFS}/head`),
        (err: unknown) => {
          if (!missingRef(err)) throw err;
          return ''; // a branch without a commit
        },
      );
      const headFile = await readRegularFile(gitDir, 'HEAD', 4096).catch(() => null);
      const headName = /^ref: refs\/heads\/(.+)$/m.exec(headFile ?? '')?.[1] ?? null;
      const others = (
        await this.run([
          '-C',
          staging,
          'for-each-ref',
          '--format=%(objectname) %(refname:lstrip=4)',
          `${SESSION_REFS}/heads/`,
        ])
      )
        .split('\n')
        .filter(Boolean)
        .map((l) => ({ tip: l.slice(0, l.indexOf(' ')), name: l.slice(l.indexOf(' ') + 1) }))
        .filter((b) => b.name !== branch && b.name !== headName);
      const found = [
        ...(headTip && headName !== branch
          ? [{ tip: headTip, from: headName ? `branch ${headName}` : 'a detached HEAD', head: true }]
          : []),
        ...others.map((b) => ({ tip: b.tip, from: `branch ${b.name}`, head: false })),
      ];
      let own = (await this.revParse(staging, `refs/heads/${branch}`)) || base;
      const known = [base].filter(Boolean);
      const log = async (args: readonly string[]) =>
        (
          await this.run([
            '-C',
            staging,
            'log',
            '--max-count=500',
            '--format=%H%x09%ct%x09%s',
            ...args,
            '--not',
            ...known,
            `--glob=${SESSION_REFS}/origin/*`,
            '--remotes=origin',
          ])
        )
          .split('\n')
          .filter(Boolean)
          .map((l) => {
            const [sha = '', at = '', ...subject] = l.split('\t');
            return { sha, message: subject.join('\t'), made: (Number(at) + 1) * 1000 > since };
          });
      const out: StrayCommits[] = [];
      let origin = false;
      for (const f of found) {
        const args = [f.tip, ...(own ? [`^${own}`] : [])];
        if ((await log(args)).length === 0) continue;
        if (!origin) {
          // What the run fetched (the remote's branches): needed only now, most runs have no such commits.
          await this.fetchSession(slug, sessionId, repo, [`+refs/remotes/origin/*:${SESSION_REFS}/origin/*`]);
          origin = true;
        }
        const commits = await log(args);
        // Somebody else's commits it only looked at (a fetched pull request) are not its work.
        if (!commits.some((c) => c.made)) continue;
        if (f.head && commits.every((c) => c.made) && (!own || (await this.isAncestor(staging, own, f.tip)))) {
          await this.run(['-C', staging, 'update-ref', `${TAKEN_REFS}/${branch}`, f.tip]);
          await this.run(['-C', staging, 'update-ref', `refs/heads/${branch}`, f.tip]);
          own = f.tip;
          continue;
        }
        const left = own ? await log(['--cherry-pick', '--right-only', `${own}...${f.tip}`]) : commits;
        if (!left.some((c) => c.made)) continue;
        const to = strayBranch(branch, f.tip);
        await this.run(['-C', staging, 'update-ref', `refs/heads/${to}`, f.tip]);
        known.push(f.tip);
        out.push({ from: f.from, branch: to, commits: left.map(({ sha, message }) => ({ sha, message })) });
      }
      return out;
    });
  }

  /**
   * Fetches refs of the (untrusted) session repo into its staging repo, created when missing; returns the session's
   * checked `.git`. Callers hold the staging repo's lock.
   */
  private async fetchSession(
    slug: string,
    sessionId: string,
    repo: WorkspaceRepo,
    refspecs: readonly string[],
  ): Promise<string> {
    assertSafeName(slug, 'project slug');
    assertSafeName(sessionId, 'session id');
    const staging = this.stagingDir(slug, sessionId, repo.name);
    const gitDir = this.sessionGitDir(slug, sessionId, repo);
    // Sessions prepared before VM-955 borrow the old shared mirror's objects: the only alternate allowed.
    await assertPlainGitDir(gitDir, join(this.legacyMirrorDir(slug, repo.name), 'objects'), IMPORT_PARTS);
    await this.ensureBare(repo, staging);
    const view = await importView(gitDir, join(this.sessionDir(slug, sessionId), 'push'));
    try {
      await this.run(
        [
          '-c',
          `safe.directory=${view}`,
          '-C',
          staging,
          'fetch',
          '--quiet',
          ...(refspecs.some((r) => r.includes('*')) ? ['--prune'] : []),
          '--no-tags',
          '--no-write-fetch-head',
          view,
          ...refspecs,
        ],
        { env: { GIT_CONFIG_NOSYSTEM: '1', GIT_NO_LAZY_FETCH: '1' } },
      );
    } finally {
      await rm(view, { recursive: true, force: true });
    }
    return gitDir;
  }

  /** The session's staging repo for post-run git (task VM-953): inside the session dir, outside every mount. */
  private stagingDir(slug: string, sessionId: string, repo: string): string {
    return join(this.sessionDir(slug, sessionId), 'push', `${repo}.git`);
  }

  /**
   * Removes the session's directory (its repos, staging repos and meta) and its SSH key dir, then the project's old
   * shared mirrors once no session borrows from them (VM-955).
   */
  async release(slug: string, sessionId: string, _repos: readonly WorkspaceRepo[] = []): Promise<void> {
    assertSafeName(slug, 'project slug');
    assertSafeName(sessionId, 'session id');
    await removeTree(this.sessionDir(slug, sessionId));
    await rm(this.sshDir(slug, sessionId), { recursive: true, force: true });
    await this.removeLegacyMirrors(slug).catch(() => undefined);
  }

  /**
   * Node-side merge (task 333) for remotes without a merging provider (generic remotes, SPEC §17.33): fetches the
   * remote into a throwaway bare repo, then merges `head` into `base` like the provider would — up to date, fast-forward, else a merge commit
   * built with `git merge-tree` (no worktree) — and pushes `base` without force (a `base` that moved meanwhile is
   * refused by the remote and reported as an error). A conflict changes nothing; `files` lists what `head` changes.
   * With `deleteHead` the merged branch is deleted on the remote; a failure is the result's `cleanup` warning. A `head` that is gone is `missing`,
   * unless `sha` names a commit `base` contains: `up_to_date`.
   */
  async mergeBranch(
    slug: string,
    repo: WorkspaceRepo,
    input: {
      head: string;
      base: string;
      title: string;
      deleteHead?: boolean;
      sha?: string;
      credentials?: GitCredentials;
      /** Author and committer of a merge commit (VM-1337); default {@link NODE_DEFAULT_GIT_IDENTITY}. */
      identity?: GitIdentity;
    },
  ): Promise<MergeBranchResult> {
    const id = `merge-${process.pid}-${Date.now()}-${randomBytes(3).toString('hex')}`;
    assertSafeName(slug, 'project slug');
    assertSafeName(repo.name, 'repo name');
    // A throwaway bare repo per merge (task VM-953): fresh from the remote with full history (merge-base), no shared
    // repo; removed afterwards.
    const dir = join(this.projectDir(slug), 'merges', `${id}.git`);
    try {
      // SSH remotes merge on the master (VM-963): here they fail in remoteArgs (no ssh, no proxy token).
      return await this.mergeIn(dir, repo, input, {});
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  private async mergeIn(
    dir: string,
    repo: WorkspaceRepo,
    input: {
      head: string;
      base: string;
      title: string;
      deleteHead?: boolean;
      sha?: string;
      credentials?: GitCredentials;
      identity?: GitIdentity;
    },
    ssh: Record<string, string>,
  ): Promise<MergeBranchResult> {
    for (const b of [input.head, input.base]) {
      if (!SAFE_BRANCH.test(b) || b.includes('..')) throw new GitError(`invalid branch name: ${b}`);
    }
    const env = { ...credentialEnv(input.credentials), ...ssh };
    await this.ensureBare(repo, dir);
    await this.run(
      [
        ...this.remoteArgs(repo, env),
        ...(env.VIBEM_GIT_TOKEN && env.VIBEM_GIT_ORIGIN ? credentialArgsFromEnv(env.VIBEM_GIT_ORIGIN) : []),
        '-C',
        dir,
        'fetch',
        '--quiet',
        '--no-tags',
        repo.remote,
        '+refs/heads/*:refs/remotes/origin/*',
      ],
      { env },
    );
    const resolve = (b: string) =>
      this.run(['-C', dir, 'rev-parse', '--verify', '--quiet', `refs/remotes/origin/${b}^{commit}`]).then(
        (out) => out.trim(),
        () => null,
      );
    const tip = await resolve(input.head);
    const base = await resolve(input.base);
    if (!tip) {
      // The branch went with an earlier merge whose answer was lost (VM-2265): its commit is in `base` already.
      if (
        base &&
        input.sha !== undefined &&
        (await mergeHead((args) => this.run(['-C', dir, ...args]), base, input.sha))
      )
        return { status: 'up_to_date' };
      return { status: 'missing', message: `${repo.name}: branch ${input.head} does not exist` };
    }
    const head = await mergeHead((args) => this.run(['-C', dir, ...args]), tip, input.sha);
    if (!head)
      return { status: 'missing', message: `${repo.name}: commit ${input.sha} is not on branch ${input.head}` };
    const remote = [...this.remoteArgs(repo, env), ...credentialArgs(input.credentials)];
    // Git cannot change the remote's default branch: one it refuses to delete is a warning of the merge (VM-3177).
    const deleteHead = async (): Promise<{ cleanup?: string }> => {
      if (!input.deleteHead || head !== tip) return {};
      try {
        await this.run(['-C', dir, ...remote, 'push', '--quiet', repo.remote, `:refs/heads/${input.head}`], { env });
        return {};
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return /remote ref does not exist/i.test(message) ? {} : { cleanup: message };
      }
    };
    if (!base) {
      // The base branch does not exist yet (an empty remote, task VM-69): the merge creates it at `head`.
      await this.run(['-C', dir, ...remote, 'push', '--quiet', repo.remote, `${head}:refs/heads/${input.base}`], {
        env,
      });
      await this.run(['-C', dir, 'update-ref', `refs/remotes/origin/${input.base}`, head]).catch(() => undefined);
      return { status: 'fast_forward', sha: head, ...(await deleteHead()) };
    }
    const isAncestor = (a: string, b: string) =>
      this.run(['-C', dir, 'merge-base', '--is-ancestor', a, b]).then(
        () => true,
        () => false,
      );
    if (await isAncestor(head, base)) {
      return { status: 'up_to_date', ...(await deleteHead()) };
    }
    let sha: string;
    let status: 'fast_forward' | 'merged';
    if (await isAncestor(base, head)) {
      sha = head;
      status = 'fast_forward';
    } else {
      const tree = await this.run(['-C', dir, 'merge-tree', '--write-tree', '--no-messages', base, head]).then(
        (out) => out.split('\n')[0]!.trim(),
        () => null,
      );
      if (!tree || !/^[0-9a-f]{40,64}$/.test(tree)) {
        const mergeBase = (await this.run(['-C', dir, 'merge-base', base, head]).catch(() => '')).trim();
        const files = (
          await this.run(['-C', dir, 'diff', '--name-only', '-z', mergeBase || base, head]).catch(() => '')
        )
          .split('\0')
          .filter(Boolean);
        return { status: 'conflict', files };
      }
      sha = (
        await this.run(['-C', dir, 'commit-tree', tree, '-p', base, '-p', head, '-m', input.title], {
          env: gitIdentityEnv(input.identity),
        })
      ).trim();
      status = 'merged';
    }
    await this.run(['-C', dir, ...remote, 'push', '--quiet', repo.remote, `${sha}:refs/heads/${input.base}`], {
      env,
    });
    await this.run(['-C', dir, 'update-ref', `refs/remotes/origin/${input.base}`, sha]).catch(() => undefined);
    return { status, sha, ...(await deleteHead()) };
  }

  /** An empty bare repo (origin = the record URL) at `dir` unless one is there. Callers hold its lock. */
  private async ensureBare(repo: WorkspaceRepo, dir: string): Promise<void> {
    if (await isDir(dir)) return;
    await mkdir(join(dir, '..'), { recursive: true });
    const tmp = `${dir}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
    try {
      await this.run(['init', '--quiet', '--bare', tmp]);
      await this.run(['-C', tmp, 'remote', 'add', 'origin', repo.remote]);
      await this.run(['-C', tmp, 'config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*']);
      await rename(tmp, dir).catch(async (err: NodeJS.ErrnoException) => {
        if (!(await isDir(dir))) throw err;
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }

  /**
   * Refreshes the file browser's copy of a repo (VM-955; {@link browseDir}): an empty bare repo on first use, then a
   * fetch of every remote branch into `refs/remotes/origin/*` with the node's credentials for the repo (command line
   * and env only). Callers hold its lock. Created in a temporary directory and renamed into place, so a broken first
   * fetch leaves nothing behind.
   */
  private async syncBrowseCopy(slug: string, repo: WorkspaceRepo, env: Record<string, string>): Promise<string> {
    const dir = this.browseDir(slug, repo.name);
    await this.ensureBare(repo, dir);
    await this.run(['-C', dir, 'remote', 'set-url', 'origin', repo.remote]);
    await this.run(
      [
        ...this.remoteArgs(repo, env),
        ...(env.VIBEM_GIT_TOKEN && env.VIBEM_GIT_ORIGIN ? credentialArgsFromEnv(env.VIBEM_GIT_ORIGIN) : []),
        '-C',
        dir,
        'fetch',
        '--quiet',
        '--prune',
        '--no-tags',
        'origin',
      ],
      { env },
    );
    return dir;
  }
}

/** A session start names only safe refs, commit ids and the session's repos (VM-255). */
function checkStart(start: SessionStart, repos: readonly WorkspaceRepo[]): void {
  if ('commits' in start) {
    for (const [name, sha] of Object.entries(start.commits)) {
      if (!repos.some((r) => r.name === name)) throw new GitError(`commit for unknown repo ${name}`);
      if (!START_SHA.test(sha)) throw new GitError(`invalid commit id for ${name}`);
    }
    return;
  }
  const ref = 'branch' in start ? start.branch : start.tag;
  if (!START_REF.test(ref) || ref.includes('..') || ref.endsWith('.lock')) throw new GitError(`invalid ref ${ref}`);
}

export function deadPushUrl(repoName: string): string {
  return `${DEAD_PUSH_URL_PREFIX}${repoName}/not-in-push_allow`;
}

/**
 * A file of a session repo when it and every directory on its path are plain (no symlinks) and it is at most `max`
 * bytes; null otherwise.
 */
async function readRegularFile(root: string, rel: string, max: number): Promise<string | null> {
  let path = root;
  const parts = rel.split('/');
  for (const [i, part] of parts.entries()) {
    path = join(path, part);
    const st = await lstat(path).catch(() => null);
    if (!st) return null;
    const last = i === parts.length - 1;
    if (last ? !st.isFile() || st.size > max : !st.isDirectory()) return null;
  }
  return readFile(path, 'utf8');
}

/** Refs of a staging repo (VM-2422): what the session repo has, and the tip taken as the run branch. */
const SESSION_REFS = 'refs/vibem/session';
const TAKEN_REFS = 'refs/vibem/taken';

/** A fetch of a branch the session repo does not have. */
const missingRef = (err: unknown): boolean =>
  err instanceof GitError && /couldn't find remote ref|invalid refspec|not a valid ref/i.test(err.message);

/** Largest session git config the node accepts (a real one is a few hundred bytes). */
const CONFIG_MAX = 256 * 1024;
/** `[include]` / `[includeIf "…"]` section headers (section names are case-insensitive). */
const INCLUDE_SECTION = /^\s*\[\s*include(?:if)?\b/im;

/** The entries of a session `.git` the import reads; nothing else of it (hooks, logs, sockets, …) is looked at. */
const IMPORT_PARTS = ['HEAD', 'config', 'config.worktree', 'objects', 'packed-refs', 'refs', 'reftable', 'shallow'];

/**
 * A git dir of the node's own with only the {@link IMPORT_PARTS} of a checked session `.git`, to fetch from (VM-2409):
 * its files copied, its directories linked. Whatever else the run has in `.git`, such as a hook linked from the
 * repo, is not there, so it neither blocks the import nor can a ref lead git to it (`ref: hooks/x`). Below `parent`
 * (outside every mount); the caller removes it.
 */
async function importView(gitDir: string, parent: string): Promise<string> {
  await mkdir(parent, { recursive: true });
  const view = await mkdtemp(join(parent, 'import-'));
  try {
    for (const name of IMPORT_PARTS) {
      const from = join(gitDir, name);
      const st = await lstat(from).catch(() => null);
      if (st?.isDirectory()) await symlink(from, join(view, name));
      else if (st) await copyFile(from, join(view, name));
    }
  } catch (err) {
    await rm(view, { recursive: true, force: true });
    throw err;
  }
  return view;
}

/**
 * Checks an untrusted session `.git` before the node reads it: a real directory (not a gitfile or symlink to another
 * repo), no `commondir` redirect, real `objects`/`refs` directories and no alternate but the old shared mirror of
 * sessions prepared before VM-955 — so a run cannot make the node import objects of other repositories on the host.
 * Every entry git gets to read must be a plain directory or regular file: a symlink (loose object dirs,
 * `objects/pack`, `refs/*`, `packed-refs`, `HEAD`, `shallow`, …) would be followed by the host's git and could point
 * into another project's repos (task 220). `parts` = the entries the caller hands to git (default: all of `.git`).
 * Only sound once the run's container has exited or is frozen (nothing can swap entries between this check and the
 * fetch).
 */
async function assertPlainGitDir(
  gitDir: string,
  legacyMirrorObjects: string,
  parts?: readonly string[],
): Promise<void> {
  const fail = (why: string) => new GitError(`session repo ${gitDir} rejected: ${why}`);
  for (const p of [gitDir, join(gitDir, 'objects'), join(gitDir, 'refs')]) {
    const st = await lstat(p).catch(() => null);
    if (!st?.isDirectory()) throw fail(`${p} is not a plain directory`);
  }
  if (await lstat(join(gitDir, 'commondir')).catch(() => null)) throw fail('commondir is set');
  await assertNoLinks(gitDir, fail, parts);
  // Config includes would make host git read node files named by the run (task 338); git has no switch to ignore
  // them for one repo, so a session config with an include section is refused.
  for (const name of ['config', 'config.worktree']) {
    const path = join(gitDir, name);
    if (!(await lstat(path).catch(() => null))) continue;
    const text = await readRegularFile(gitDir, name, CONFIG_MAX);
    if (text === null) throw fail(`${name} is not a regular file of at most ${CONFIG_MAX} bytes`);
    if (INCLUDE_SECTION.test(text)) throw fail(`${name} has an include/includeIf section`);
  }
  const altPath = join(gitDir, 'objects', 'info', 'alternates');
  const alt = await lstat(altPath).catch(() => null);
  if (alt) {
    if (!alt.isFile()) throw fail('alternates is not a regular file');
    const lines = (await readFile(altPath, 'utf8')).split('\n').filter((l) => l.trim());
    if (lines.some((l) => l !== legacyMirrorObjects)) throw fail('alternates point outside the old shared mirror');
  }
}

/** Walks a directory tree (its top-level entries `parts`, default all) with lstat: only plain directories and files. */
async function assertNoLinks(root: string, fail: (why: string) => Error, parts?: readonly string[]): Promise<void> {
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    for (const ent of await readdir(dir, { withFileTypes: true })) {
      if (dir === root && parts && !parts.includes(ent.name)) continue;
      const p = join(dir, ent.name);
      if (ent.isDirectory()) stack.push(p);
      else if (!ent.isFile()) throw fail(`${p.slice(root.length + 1)} is not a regular file or directory`);
    }
  }
}

/** `chown -R` without following symlinks (the session tree is node-created before the run starts). */
async function chownTree(root: string, uid: number, gid: number): Promise<void> {
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    await lchown(dir, uid, gid);
    for (const ent of await readdir(dir, { withFileTypes: true })) {
      const p = join(dir, ent.name);
      if (ent.isDirectory()) stack.push(p);
      else await lchown(p, uid, gid);
    }
  }
}

async function ownerOf(path: string): Promise<string> {
  const st = await stat(path);
  return `${st.uid}:${st.gid}`;
}

/**
 * What a kept session has of `repo`: by its name, else, when the repo was renamed in the project since, the clone in its
 * folder that no repo of the project has the name of any more (its work must still be pushed). Undefined: the session
 * never had it (VM-2474).
 */
async function keptRepo(
  ws: string,
  state: SessionState,
  repo: WorkspaceRepo,
  repos: readonly WorkspaceRepo[],
): Promise<SessionState['repos'][number] | undefined> {
  const named = state.repos.find((r) => r.name === repo.name);
  if (named) return named;
  const orphans = state.repos.filter((r) => !repos.some((x) => x.name === r.name));
  const path = repo.role === 'workspace' ? '.' : safeRelPath(repo.path);
  const renamed = orphans.find((r) => r.path === path);
  if (renamed) return renamed;
  // A session prepared before the folder was recorded: the clone in the repo's folder can only be that one.
  const [only, ...more] = orphans.filter((r) => r.path === undefined);
  if (!only || more.length || !(await isGitClone(path === '.' ? ws : join(ws, path)))) return undefined;
  return only;
}

/** Where a session has a repo: a kept one stays where it was cloned, also after its folder changed in the project. */
function sessionRepoDir(ws: string, repo: WorkspaceRepo, kept: SessionState['repos'][number] | undefined): string {
  const path = kept?.path ?? (repo.role === 'workspace' ? '.' : repo.path);
  return path === '.' ? ws : join(ws, safeRelPath(path));
}

/** A repo the kept session never had: only the session's git config knows it; no git call and no post-run git. */
function absentRepo(repo: WorkspaceRepo, dir: string): SessionRepo {
  return {
    name: repo.name,
    role: repo.role,
    dir,
    branch: null,
    base: '',
    readonly: true,
    pushAllowed: false,
    absent: true,
  };
}

/** What a kept session hears about a repo that changed in the project since its first start (VM-2474). */
function keptRepoNotes(repo: WorkspaceRepo, kept: SessionState['repos'][number] | undefined): string[] {
  if (!kept) {
    return [
      `${repo.name}: added to the project after this session started, so it is not in this workspace; ` +
        `\`vibem repo clone ${repo.name}\` fetches a read-only copy, a new session has it`,
    ];
  }
  const now = repo.role === 'workspace' ? '.' : safeRelPath(repo.path);
  if (kept.path === undefined || kept.path === now) return [];
  return [`${repo.name}: stays in ${kept.path} in this session; the project has it in ${now} now`];
}

/** A prepared repo as `state.json` keeps it. */
function stateRepo(ws: string, r: PreparedRepo): SessionState['repos'][number] {
  return { name: r.name, base: r.base, path: relPath(ws, r.dir) || '.', ...(r.missing ? { missing: true } : {}) };
}

/** A lock on a config file is held for milliseconds; one that stays the same this long belongs to no live git. */
const LOCK_STALE_MS = 1_000;

/**
 * Removes the lock file a killed git left (VM-3201). A lock that goes or changes within {@link LOCK_STALE_MS} is a live
 * git's and stays (`free`: the caller's git takes its turn); `stuck` = it is no plain file. The caller has checked that
 * the folders above it are no links.
 */
async function dropStaleLock(path: string): Promise<'free' | 'removed' | 'stuck'> {
  // The run may have set any time on the file: a future one counts as new.
  const look = () => lstat(path).catch(() => null);
  const first = await look();
  if (!first) return 'free';
  if (!first.isFile()) return 'stuck';
  for (let waited = Math.max(0, Date.now() - first.mtimeMs); waited < LOCK_STALE_MS; waited += 100) {
    await new Promise((r) => setTimeout(r, 100));
    const now = await look();
    if (!now || now.ino !== first.ino || now.mtimeMs !== first.mtimeMs) return 'free';
  }
  await rm(path, { force: true });
  return 'removed';
}

/** Whether `dir` still holds a clone of its own (a real `.git` directory). */
async function isGitClone(dir: string): Promise<boolean> {
  return (await lstat(join(dir, '.git')).catch(() => null))?.isDirectory() ?? false;
}

async function readState(path: string): Promise<SessionState | null> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as SessionState;
  } catch {
    return null;
  }
}

/** Env carrying fetch credentials for the node's own git calls (read by the inline helper, never on disk). */
function credentialEnv(c: GitCredentials | undefined): Record<string, string> {
  return c ? { VIBEM_GIT_USER: c.username, VIBEM_GIT_TOKEN: c.token, VIBEM_GIT_ORIGIN: gitOrigin(c.origin) } : {};
}
/** `scheme://host[:port]` of a URL (git matches `credential.<url>.*` on it). */
function gitOrigin(url: string): string {
  const u = new URL(url);
  if (u.protocol !== 'http:' && u.protocol !== 'https:')
    throw new GitError(`credential origin must be http(s): ${url}`);
  return `${u.protocol}//${u.host}`;
}
/**
 * Resets every configured helper, then adds the inline one scoped to the provider origin: git consults it only for
 * URLs of that origin, so the token never goes to another host (task 235).
 */
function credentialArgsFromEnv(origin: string): string[] {
  return [
    '-c',
    'credential.helper=',
    '-c',
    `credential.${origin}.helper=${envCredentialHelper('VIBEM_GIT_USER', 'VIBEM_GIT_TOKEN')}`,
  ];
}
/** Git args + env that hand `c` to git for URLs of `c.origin` only (exported for tests). */
export function nodeCredentials(c: GitCredentials): { args: string[]; env: Record<string, string> } {
  return { args: credentialArgs(c), env: credentialEnv(c) };
}
/** The LFS address git-lfs derives from an http(s) remote; undefined for others (git-lfs copies local remotes itself). */
function lfsEndpoint(remote: string): string | undefined {
  const protocol = remoteProtocol(remote);
  if (protocol !== 'http' && protocol !== 'https') return undefined;
  const url = remote.trim().replace(/\/+$/, '');
  return `${url.endsWith('.git') ? url : `${url}.git`}/info/lfs`;
}
/** The master's git proxy as the LFS server of a repo the node pushes through it (VM-2888), else undefined. */
function lfsProxy(
  repo: WorkspaceRepo,
  env: Readonly<Record<string, string>>,
  ssh: SshCredentials | undefined,
): LfsProxy | undefined {
  const base = env[SSH_PROXY_ENV];
  if (!base || !ssh) return undefined;
  const name =
    remoteProtocol(repo.remote) === 'ssh'
      ? sshRemoteSpellings(repo.remote)?.name
      : (env[PROXY_REPOS_ENV] ?? '').split(',').find((n) => n === repo.name);
  if (!name) return undefined;
  return {
    endpoint: `${base}/${name}.git/info/lfs`,
    token: ssh.token,
    ...(ssh.ca ? { ca: ssh.ca } : {}),
    ...(ssh.resolve ? { resolve: ssh.resolve } : {}),
  };
}
function credentialArgs(c: GitCredentials | undefined): string[] {
  return c ? credentialArgsFromEnv(gitOrigin(c.origin)) : [];
}

/**
 * The spellings of an SSH remote that name the same repo (task VM-961), the record one first: `ssh://` with and
 * without the default port and scp-like `user@host:path` (with and without a leading `/`, as hosted forges take both),
 * so a remote URL an agent or tool writes in either form still resolves through the proxy (`insteadOf`). `name` is the
 * repo's name under the proxy (the last path segment without `.git`, as the master resolves it). Undefined for other
 * remotes and paths that could be options.
 */
export function sshRemoteSpellings(remote: string): { name: string; spellings: string[] } | undefined {
  const r = remote.trim();
  if (remoteProtocol(r) !== 'ssh' || /[\s\0]/.test(r)) return undefined;
  let user: string | undefined;
  let host: string;
  let port: string | undefined;
  let path: string;
  const url = /^(?:ssh|git\+ssh|ssh\+git):\/\/(?:([^@/]+)@)?(\[[^\]/]+\]|[^:/@]+)(?::(\d+))?(\/.+)$/i.exec(r);
  const scp = url ? null : /^([^/:@]+)@(\[[^\]/]+\]|[^/:]+):(.+)$/.exec(r);
  if (url)
    [, user, host, port, path] = url as unknown as [string, string | undefined, string, string | undefined, string];
  else if (scp) [, user, host, path] = scp as unknown as [string, string, string, string];
  else return undefined;
  const rel = path.replace(/^\/+/, '');
  if (!rel || rel.startsWith('-')) return undefined;
  const name = rel
    .split('/')
    .filter(Boolean)
    .pop()
    ?.replace(/\.git$/, '');
  if (!name || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(name)) return undefined;
  const u = user ? `${user}@` : '';
  const defaultPort = !port || port === '22';
  const spellings = [
    r,
    `ssh://${u}${host}${defaultPort ? '' : `:${port}`}/${rel}`,
    ...(defaultPort
      ? [`ssh://${u}${host}:22/${rel}`, ...(u ? [`${u}${host}:${rel}`, `${u}${host}:/${rel}`] : [])]
      : []),
  ];
  return { name, spellings: [...new Set(spellings)] };
}

/**
 * Transport of a git remote: `http`/`https`/`ssh`/`file` (local paths too), or undefined for remote helpers
 * (`ext::…`, `fd::…`) and unknown schemes.
 */
export function remoteProtocol(remote: string): GitProtocol | undefined {
  if (/^[A-Za-z][A-Za-z0-9+.-]*::/.test(remote)) return undefined;
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//.exec(remote)?.[1]?.toLowerCase();
  if (scheme) {
    if (scheme === 'git+ssh' || scheme === 'ssh+git') return 'ssh';
    return (['http', 'https', 'ssh', 'file'] as const).find((p) => p === scheme);
  }
  // scp-like `user@host:path` is ssh; everything else is a local path.
  if (/^[^/:@]+@[^/:]+:/.test(remote)) return 'ssh';
  return 'file';
}

/**
 * POSIX sh credential helper for the run: answers `get` only for this session's repo URLs (protocol, host and path
 * must match; `credential.useHttpPath` is on) with `$VIBEM_GIT_USER`/`$VIBEM_GIT_TOKEN` from the run's env, and for any
 * URL under the master's read proxy (`proxy`, VM-804) with the proxy read token (`$VIBEM_GIT_READ_TOKEN`, from an older
 * master `$VIBEM_GIT_TOKEN`).
 */
export function credentialHelperScript(remotes: readonly string[], origin: string | undefined, proxy?: string): string {
  const allowed = new Set<string>();
  let only: string | undefined;
  try {
    only = origin ? gitOrigin(origin) : undefined;
  } catch {
    only = undefined;
  }
  for (const r of remotes) {
    let u: URL;
    try {
      u = new URL(r);
    } catch {
      continue;
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') continue;
    // Only remotes of the provider the run's token belongs to (task 235); no origin → no credentials at all.
    if (!only || `${u.protocol}//${u.host}` !== only) continue;
    const path = u.pathname.replace(/^\/+/, '').replace(/\.git$/, '');
    allowed.add(`${u.protocol.slice(0, -1)}://${u.host}/${path}`);
  }
  const cases = [...allowed].map((a) => `  ${shq(a)} | ${shq(`${a}.git`)}) ;;`).join('\n');
  let proxyCase = '';
  try {
    const u = proxy ? new URL(proxy) : undefined;
    if (u && (u.protocol === 'http:' || u.protocol === 'https:')) {
      const path = u.pathname.replace(/^\/+/, '').replace(/\/+$/, '');
      const prefix = `${u.protocol.slice(0, -1)}://${u.host}/${path ? `${path}/` : ''}`;
      proxyCase = `case "$protocol://$host/$path" in
  ${shq(prefix)}*)
    t=\${VIBEM_GIT_READ_TOKEN:-$VIBEM_GIT_TOKEN}
    [ -n "$t" ] || exit 0
    ${printGitCredential('vibem-run', '$t')}
    exit 0 ;;
esac
`;
    }
  } catch {
    proxyCase = '';
  }
  return `#!/bin/sh
# VibeMachine session credential helper: credentials only for this session's repos (generated, no secrets inside).
[ "$1" = get ] || exit 0
protocol= host= path=
while IFS= read -r line; do
  [ -z "$line" ] && break
  case "$line" in
    protocol=*) protocol=\${line#protocol=} ;;
    host=*) host=\${line#host=} ;;
    path=*) path=\${line#path=} ;;
  esac
done
${proxyCase}case "$protocol://$host/$path" in
${cases || "  '') ;;"}
  *) exit 0 ;;
esac
[ -n "$VIBEM_GIT_TOKEN" ] || exit 0
${printGitCredential('${VIBEM_GIT_USER:-vibem}', '$VIBEM_GIT_TOKEN')}
`;
}

/**
 * Remote rewrites to the master's read proxy (task VM-237): every http(s) repo with node-only credentials fetches from
 * `<proxy>/<last path segment of its remote>.git` (the name the master granted). With `ssh` (the proxy serves SSH
 * remotes, VM-960/VM-961) every SSH repo too, one rewrite per spelling of its remote. None without a proxy.
 */
export function readProxyRewrites(
  proxy: string | undefined,
  repos: readonly Pick<WorkspaceRepo, 'name' | 'remote'>[],
  remoteCreds: Readonly<Record<string, GitCredentials>> | undefined,
  ssh = false,
): { remote: string; proxy: string }[] {
  if (!proxy || !/^https?:\/\//.test(proxy)) return [];
  const base = proxy.replace(/\/+$/, '');
  const out: { remote: string; proxy: string }[] = [];
  for (const r of repos) {
    const viaSsh = ssh && remoteProtocol(r.remote) === 'ssh' ? sshRemoteSpellings(r.remote) : undefined;
    if (viaSsh) {
      // The record spelling first: the credential helper and the push rules key on it.
      for (const spelling of viaSsh.spellings) out.push({ remote: spelling, proxy: `${base}/${viaSsh.name}.git` });
      continue;
    }
    if (!remoteCreds?.[r.name] || !/^https?:\/\//.test(r.remote)) continue;
    const name = new URL(r.remote).pathname
      .split('/')
      .filter(Boolean)
      .pop()
      ?.replace(/\.git$/, '');
    if (name && /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(name))
      out.push({ remote: r.remote, proxy: `${base}/${name}.git` });
  }
  return out;
}

/**
 * Set in each repo that pushes through the master's proxy: ask the remote what it has before packing (VM-2959). Git
 * otherwise leaves out only what the remote's current refs show, so once `develop` moved past the clone a one-commit
 * push carried the history since the last branch it knew (13.9 MiB instead of 0.4). Not for every push of the run
 * (VM-3080): git before 2.47 prints `fatal: --negotiate-only needs …` on a push that only deletes, although it succeeds.
 * The proxy refuses deletions anyway. `vibem-clone.mjs` sets the same in the repos the run clones itself.
 */
const PROXY_PUSH_CONFIG = ['push.negotiate', 'true'] as const;

export function sessionGitConfig(
  helper: string,
  denied: readonly { name: string; remote: string }[],
  allowed: readonly string[],
  proxied: readonly { remote: string; proxy: string }[] = [],
  proxyCa?: { url: string; caFile: string; resolve?: string },
  identity: GitIdentity = NODE_DEFAULT_GIT_IDENTITY,
): string {
  const q = (v: string) => `"${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  // Pushes to a denied remote are rewritten to the dead URL here, where the run cannot remove the rule (the repo's
  // own dead pushurl is only the first line of defence). Skipped where the prefix would also catch an allowed remote.
  const rewrites = denied
    .filter((d) => d.remote && !allowed.some((a) => a.startsWith(d.remote)))
    .flatMap((d) => [`[url ${q(deadPushUrl(d.name))}]`, `\tpushInsteadOf = ${q(d.remote)}`]);
  return `${[
    '# VibeMachine session git config (generated; mounted read-only into the run).',
    '[credential]',
    '\thelper =',
    `\thelper = ${helper}`,
    '\tuseHttpPath = true',
    '[push]',
    '\tdefault = current',
    // No `negotiate` here: it would apply to every push of the run (VM-3080, see PROXY_PUSH_CONFIG).
    '[user]',
    `\tname = ${q(identity.name)}`,
    `\temail = ${q(identity.email)}`,
    '[safe]',
    '\tdirectory = *',
    ...rewrites,
    // Fetches of provider repos go through the master's read proxy (VM-237); pushes keep the dead push URL above.
    ...proxied.flatMap((p) => [`[url ${q(p.proxy)}]`, `\tinsteadOf = ${q(p.remote)}`]),
    // The read proxy over TLS (VM-580): the master's internal CA, for the proxy URL only; the host name is checked.
    // Host-runtime runs pin the certificate's name to the master's address for the proxy URL only (VM-660).
    ...(proxyCa
      ? [
          `[http ${q(proxyCa.url)}]`,
          `\tsslCAInfo = ${q(proxyCa.caFile)}`,
          ...(proxyCa.resolve ? [`\tcurloptResolve = ${q(proxyCa.resolve)}`] : []),
          // git-lfs looks the CA up by host only, never by a URL with a path (VM-2902).
          `[http ${q(`${new URL(proxyCa.url).origin}/`)}]`,
          `\tsslCAInfo = ${q(proxyCa.caFile)}`,
        ]
      : []),
  ].join('\n')}\n`;
}

function relPath(from: string, to: string): string {
  return to.slice(from.length + 1);
}

const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function assertSafeName(s: string, what: string): void {
  if (!SAFE_NAME.test(s) || s.includes('..')) throw new GitError(`invalid ${what}: ${s}`);
}

/** A repo path inside the workspace: relative, no `..`, not `.`. */
function safeRelPath(p: string): string {
  const parts = p.split('/').filter((x) => x && x !== '.');
  if (parts.length === 0 || parts.some((x) => x === '..')) throw new GitError(`invalid repo path: ${p}`);
  return parts.join('/');
}

async function isDir(p: string): Promise<boolean> {
  try {
    return (await stat(p)).isDirectory();
  } catch {
    return false;
  }
}
