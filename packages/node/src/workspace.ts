/**
 * Workspace manager (SPEC §6.1 step 2, §17 item 6; tasks 35 and 154). Per project the node keeps one bare clone
 * ("mirror") per repo and gives every session (run, chat, takeover) its own directory of git worktrees:
 *
 *   <root>/<slug>/mirrors/<repo>.git          bare clone, fetched before each session, reused across runs
 *   <root>/<slug>/sessions/<id>/ws/           workspace repo worktree on the session branch ("." in the run)
 *   <root>/<slug>/sessions/<id>/ws/<path>/    code repos: worktrees on the session branch; reference repos: detached
 *   <root>/<slug>/sessions/<id>/meta/         session git config + credential helper (mounted read-only)
 *
 * Inside the container git uses `GIT_CONFIG_GLOBAL=<meta>/gitconfig`, whose credential helper answers only for the
 * URLs of repos the run may push to (`origin` in `push_allow`, not in `push_deny`, not read-only/reference) with the
 * token from `$VIBEM_GIT_TOKEN` (never written to disk). The other worktrees get a dead `pushurl` in their
 * per-worktree config, so a push from the run fails with a clear error — and without credentials even if the agent
 * bypasses it. The node itself pushes the run branches after the session with its own credentials ({@link push}).
 * Worktree `.git` files hold absolute paths, so the runtime mounts `<root>/<slug>` at the same path (task 36).
 */
import { execFile } from 'node:child_process';
import { chmod, mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/** Runs git; rejects with stderr on a non-zero exit. */
export interface GitRunner {
  run(args: readonly string[], opts?: { cwd?: string; env?: Readonly<Record<string, string>> }): Promise<string>;
}

export const hostGit = (timeoutMs = 10 * 60_000): GitRunner => ({
  run: (args, opts = {}) =>
    new Promise((resolve, reject) => {
      execFile(
        'git',
        [...args],
        {
          cwd: opts.cwd,
          env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...opts.env },
          timeout: timeoutMs,
          maxBuffer: 16 * 1024 * 1024,
        },
        (err, stdout, stderr) => {
          if (err) reject(new GitError(`git ${args[0] ?? ''} failed: ${String(stderr || err.message).trim()}`));
          else resolve(stdout);
        },
      );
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
}

export interface PrepareInput {
  projectSlug: string;
  /** Session id (run/chat/takeover ULID); names the session directory. */
  sessionId: string;
  /** Branch of the session, e.g. `vibem/run-<id>`. */
  branch: string;
  repos: readonly WorkspaceRepo[];
  credentials?: GitCredentials;
}

export interface PreparedRepo {
  name: string;
  role: WorkspaceRepo['role'];
  /** Absolute worktree path on the node. */
  dir: string;
  /** Session branch (null for reference repos: detached). */
  branch: string | null;
  /** Commit the session started from. */
  base: string;
  readonly: boolean;
  /** Pushes from inside the run are allowed for this repo. */
  pushAllowed: boolean;
}

export interface PreparedWorkspace {
  sessionId: string;
  /** Workspace root (the run's working directory). */
  dir: string;
  /** Session git config + credential helper (mount read-only). */
  metaDir: string;
  /** Project directory to mount at the same path (mirrors + sessions). */
  projectDir: string;
  repos: PreparedRepo[];
  /** Env for git inside the run (plus `VIBEM_GIT_USER`/`VIBEM_GIT_TOKEN` from the master). */
  env: Record<string, string>;
}

const DEAD_PUSH_URL = 'vibem-push-denied://not-in-push_allow';

const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

export class WorkspaceManager {
  constructor(
    private readonly root: string,
    private readonly git: GitRunner = hostGit(),
  ) {}

  projectDir(slug: string): string {
    return join(this.root, slug);
  }

  private mirrorDir(slug: string, repo: string): string {
    return join(this.projectDir(slug), 'mirrors', `${repo}.git`);
  }

  private sessionDir(slug: string, sessionId: string): string {
    return join(this.projectDir(slug), 'sessions', sessionId);
  }

  /** Clones or fetches every repo, then creates the session's worktrees. Re-preparing a session reuses it. */
  async prepare(input: PrepareInput): Promise<PreparedWorkspace> {
    assertSafeName(input.projectSlug, 'project slug');
    assertSafeName(input.sessionId, 'session id');
    const workspace = input.repos.filter((r) => r.role === 'workspace');
    if (workspace.length !== 1) throw new GitError('a project needs exactly one workspace repo');
    // Workspace first: the other repos are worktrees inside its worktree.
    const repos = [...workspace, ...input.repos.filter((r) => r.role !== 'workspace')];
    const session = this.sessionDir(input.projectSlug, input.sessionId);
    const ws = join(session, 'ws');
    const metaDir = join(session, 'meta');
    await mkdir(metaDir, { recursive: true });
    const env = credentialEnv(input.credentials);
    const prepared: PreparedRepo[] = [];
    const pushRemotes: string[] = [];
    for (const repo of repos) {
      assertSafeName(repo.name, 'repo name');
      const mirror = await this.syncMirror(input.projectSlug, repo, env);
      const dir = repo.role === 'workspace' ? ws : join(ws, safeRelPath(repo.path));
      const reference = repo.role === 'reference';
      if (!(await pathExists(join(dir, '.git')))) {
        if (reference) {
          const head = `refs/remotes/origin/${repo.default_branch}`;
          await this.git.run(['-C', mirror, 'worktree', 'add', '--detach', dir, head]);
        } else {
          const hasBranch = await this.git
            .run(['-C', mirror, 'rev-parse', '--verify', '--quiet', `refs/heads/${input.branch}`])
            .then(
              () => true,
              () => false,
            );
          await this.git.run(
            hasBranch
              ? ['-C', mirror, 'worktree', 'add', dir, input.branch]
              : ['-C', mirror, 'worktree', 'add', '-b', input.branch, dir, `refs/remotes/origin/${repo.merge_to}`],
          );
        }
      }
      const base = (await this.git.run(['-C', dir, 'rev-parse', 'HEAD'])).trim();
      const pushAllowed =
        !reference && !repo.readonly && repo.push_allow.includes('origin') && !repo.push_deny.includes('origin');
      // Per-worktree config: a dead push URL where the run may not push (shared remote config stays untouched).
      if (pushAllowed) {
        await this.git.run(['-C', dir, 'config', '--worktree', '--unset-all', 'remote.origin.pushurl']).catch(() => '');
      } else {
        await this.git.run(['-C', dir, 'config', '--worktree', 'remote.origin.pushurl', DEAD_PUSH_URL]);
      }
      prepared.push({
        name: repo.name,
        role: repo.role,
        dir,
        branch: reference ? null : input.branch,
        base,
        readonly: reference || repo.readonly,
        pushAllowed,
      });
      if (pushAllowed) pushRemotes.push(repo.remote);
    }
    // Nested worktrees must not show up as untracked embedded repos in the workspace repo.
    const nested = prepared.filter((r) => r.role !== 'workspace').map((r) => `/${relPath(ws, r.dir)}/`);
    const wsMirror = this.mirrorDir(input.projectSlug, workspace[0]!.name);
    await mkdir(join(wsMirror, 'info'), { recursive: true });
    await writeFile(join(wsMirror, 'info', 'exclude'), `# vibem: nested repo worktrees\n${nested.join('\n')}\n`);

    const helper = join(metaDir, 'git-credential-vibem');
    await writeFile(helper, credentialHelperScript(pushRemotes));
    await chmod(helper, 0o755);
    const gitconfig = join(metaDir, 'gitconfig');
    await writeFile(gitconfig, sessionGitConfig(helper));
    return {
      sessionId: input.sessionId,
      dir: ws,
      metaDir,
      projectDir: this.projectDir(input.projectSlug),
      repos: prepared,
      env: { GIT_CONFIG_GLOBAL: gitconfig, GIT_TERMINAL_PROMPT: '0' },
    };
  }

  /** Pushes the session branch of a repo to its origin with the node's credentials (after the run). */
  async push(slug: string, repo: WorkspaceRepo, branch: string, credentials?: GitCredentials): Promise<void> {
    const mirror = this.mirrorDir(slug, repo.name);
    const env = credentialEnv(credentials);
    await this.git.run(
      ['-C', mirror, ...credentialArgs(credentials), 'push', 'origin', `refs/heads/${branch}:refs/heads/${branch}`],
      { env },
    );
  }

  /**
   * Removes the session's worktrees and directory; with `deleteBranches` also the session branch in each mirror
   * (after the merge). Mirrors stay for the next session.
   */
  async release(slug: string, sessionId: string, repos: readonly WorkspaceRepo[], opts: { branch?: string } = {}) {
    const session = this.sessionDir(slug, sessionId);
    const ws = join(session, 'ws');
    // Inner worktrees first, the workspace worktree last.
    const ordered = [...repos.filter((r) => r.role !== 'workspace'), ...repos.filter((r) => r.role === 'workspace')];
    for (const repo of ordered) {
      const mirror = this.mirrorDir(slug, repo.name);
      const dir = repo.role === 'workspace' ? ws : join(ws, safeRelPath(repo.path));
      await this.git.run(['-C', mirror, 'worktree', 'remove', '--force', dir]).catch(() => undefined);
      await this.git.run(['-C', mirror, 'worktree', 'prune']).catch(() => undefined);
      if (opts.branch && repo.role !== 'reference') {
        await this.git.run(['-C', mirror, 'branch', '-D', opts.branch]).catch(() => undefined);
      }
    }
    await rm(session, { recursive: true, force: true });
  }

  /** Clones the repo bare on first use, else fetches; `refs/remotes/origin/*` track the remote branches. */
  private async syncMirror(slug: string, repo: WorkspaceRepo, env: Record<string, string>): Promise<string> {
    const mirror = this.mirrorDir(slug, repo.name);
    const creds = env.VIBEM_GIT_TOKEN ? credentialArgsFromEnv() : [];
    if (!(await isDir(mirror))) {
      await mkdir(join(mirror, '..'), { recursive: true });
      await this.git.run([...creds, 'clone', '--bare', '--quiet', repo.remote, mirror], { env });
      await this.git.run(['-C', mirror, 'config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*']);
      // Per-worktree config (the dead push URLs). With it, a bare repo's `core.bare` must live in the main
      // worktree's config, or every linked worktree would count as bare.
      await this.git.run(['-C', mirror, 'config', 'extensions.worktreeConfig', 'true']);
      await this.git.run(['-C', mirror, 'config', '--unset', 'core.bare']);
      await this.git.run(['-C', mirror, 'config', '--worktree', 'core.bare', 'true']);
      // Branches of the bare clone mirror the remote at clone time; only session branches live in refs/heads.
      const heads = (await this.git.run(['-C', mirror, 'for-each-ref', '--format=%(refname)', 'refs/heads/']))
        .split('\n')
        .filter(Boolean);
      await this.git.run([...creds, '-C', mirror, 'fetch', '--quiet', '--prune', 'origin'], { env });
      for (const ref of heads) await this.git.run(['-C', mirror, 'update-ref', '-d', ref]).catch(() => undefined);
    } else {
      await this.git.run(['-C', mirror, 'remote', 'set-url', 'origin', repo.remote]);
      await this.git.run([...creds, '-C', mirror, 'fetch', '--quiet', '--prune', 'origin'], { env });
    }
    return mirror;
  }
}

/** Env carrying fetch credentials for the node's own git calls (read by the inline helper, never on disk). */
function credentialEnv(c: GitCredentials | undefined): Record<string, string> {
  return c ? { VIBEM_GIT_USER: c.username, VIBEM_GIT_TOKEN: c.token } : {};
}
function credentialArgsFromEnv(): string[] {
  return [
    '-c',
    'credential.helper=',
    '-c',
    'credential.helper=!f() { test "$1" = get || exit 0; echo "username=$VIBEM_GIT_USER"; echo "password=$VIBEM_GIT_TOKEN"; }; f',
  ];
}
function credentialArgs(c: GitCredentials | undefined): string[] {
  return c ? credentialArgsFromEnv() : [];
}

/**
 * POSIX sh credential helper for the run: answers `get` only for this session's repo URLs (protocol, host and path
 * must match; `credential.useHttpPath` is on) with `$VIBEM_GIT_USER`/`$VIBEM_GIT_TOKEN` from the run's env.
 */
export function credentialHelperScript(remotes: readonly string[]): string {
  const allowed = new Set<string>();
  for (const r of remotes) {
    let u: URL;
    try {
      u = new URL(r);
    } catch {
      continue;
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') continue;
    const path = u.pathname.replace(/^\/+/, '').replace(/\.git$/, '');
    allowed.add(`${u.protocol.slice(0, -1)}://${u.host}/${path}`);
  }
  const cases = [...allowed].map((a) => `  ${shq(a)} | ${shq(`${a}.git`)}) ;;`).join('\n');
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
case "$protocol://$host/$path" in
${cases || "  '') ;;"}
  *) exit 0 ;;
esac
[ -n "$VIBEM_GIT_TOKEN" ] || exit 0
echo "username=\${VIBEM_GIT_USER:-vibem}"
echo "password=$VIBEM_GIT_TOKEN"
`;
}

function sessionGitConfig(helper: string): string {
  return `${[
    '# VibeMachine session git config (generated; mounted read-only into the run).',
    '[credential]',
    '\thelper =',
    `\thelper = ${helper}`,
    '\tuseHttpPath = true',
    '[push]',
    '\tdefault = current',
    '[user]',
    '\tname = VibeMachine agent',
    '\temail = agent@vibemachine.invalid',
    '[safe]',
    '\tdirectory = *',
  ].join('\n')}\n`;
}

function relPath(from: string, to: string): string {
  return to.slice(from.length + 1);
}

function assertSafeName(s: string, what: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(s) || s.includes('..')) throw new GitError(`invalid ${what}: ${s}`);
}

/** A repo path inside the workspace: relative, no `..`, not `.`. */
function safeRelPath(p: string): string {
  const parts = p.split('/').filter((x) => x && x !== '.');
  if (parts.length === 0 || parts.some((x) => x === '..')) throw new GitError(`invalid repo path: ${p}`);
  return parts.join('/');
}

async function pathExists(p: string): Promise<boolean> {
  return stat(p).then(
    () => true,
    () => false,
  );
}

async function isDir(p: string): Promise<boolean> {
  try {
    return (await stat(p)).isDirectory();
  } catch {
    return false;
  }
}
