/**
 * Built-in git hosting (SPEC §17.33, task 322): the `builtin` git provider keeps bare repos on the master
 * (`<data>/git/repos/<name>.git`) and serves them over smart HTTP at `/git/<name>.git` (see `git/http.ts`). It is the
 * default provider when no other one is configured, so a fresh install needs no git server at all.
 *
 * - Repo names are the provider names the master already uses (`<slug>-<repo>`); clone URLs are absolute,
 *   `<base>/git/<name>.git` with `base` = `VIBEM_GIT_BASE_URL` | `VIBEM_RUN_MASTER_URL` | `http://127.0.0.1:<port>`.
 * - Scoped tokens (runs: a read token for the container, a push token for the node) live in `<data>/git/tokens.json`
 *   as SHA-256 hashes with their principal, scope and repo grants; owner API tokens reach every repo.
 * - Branch protection: protected branches are listed in the repo's config (`vibem.protected`); a `pre-receive` hook
 *   the master writes refuses updates of them unless the push is the master's own (`VIBEM_GIT_ADMIN=1`, set by the HTTP
 *   handler for owner tokens) — run tokens can never move `main`/`merge_to`, deletions and force pushes included.
 * - Seeding/commits and merges run directly in the bare repo (temporary index, `merge-tree`), as the master.
 * - Pushes over HTTP (VM-1128): a `post-receive` hook appends the ref updates to the file the HTTP handler names
 *   (`VIBEM_PUSH_LOG`); the handler publishes `repo.pushed`/`repo.tagged` from it after the push. The master's own
 *   commits and merges in the bare repo run no hooks.
 */
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile, chmod } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  DEFAULT_GIT_IDENTITY,
  GitProviderError,
  gitIdentityEnv,
  type BranchChecks,
  type CommitFilesInput,
  type CreateTagInput,
  type CreateTagResult,
  type GitIdentity,
  type CommitFilesResult,
  type CreateRepoInput,
  type DeleteMergedBranchInput,
  type DeleteMergedBranchResult,
  type GitProvider,
  type GitProviderStatus,
  type MachineAccount,
  type MergeBranchInput,
  type MergeBranchResult,
  type ProtectBranchesInput,
  type ReadFileInput,
  type RepoFile,
  type RemoteRepo,
  type RepoAccess,
  type ScopedToken,
  type ScopedTokenInput,
  type SeedInput,
} from '@vibem/shared';
import { notOnHead } from './provider-http.js';

/** Owner shown for built-in repos. */
export const BUILTIN_OWNER = 'vibemachine';
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,254}$/;

/** The pre-receive hook of every built-in repo (protected branches, see the module comment). */
export const PRE_RECEIVE_HOOK = `#!/bin/sh
# VibeMachine: protected branches accept updates only from the master (generated; do not edit).
[ "$VIBEM_GIT_ADMIN" = 1 ] && exit 0
protected=$(git config --get-all vibem.protected 2>/dev/null)
status=0
while read -r old new ref; do
  for b in $protected; do
    if [ "$ref" = "refs/heads/$b" ]; then
      echo "VibeMachine: $b is protected; runs push their own branch and VibeMachine merges it" >&2
      status=1
    fi
  done
done
exit $status
`;

/** The post-receive hook of every built-in repo: hands the ref updates of an HTTP push to the master. */
export const POST_RECEIVE_HOOK = `#!/bin/sh
# VibeMachine: records the ref updates of a push for the master (generated; do not edit).
[ -n "$VIBEM_PUSH_LOG" ] || exit 0
cat >> "$VIBEM_PUSH_LOG"
exit 0
`;

/** Writes the repo's hooks (protected branches, push events). */
async function installHooks(dir: string): Promise<void> {
  for (const [name, body] of [
    ['pre-receive', PRE_RECEIVE_HOOK],
    ['post-receive', POST_RECEIVE_HOOK],
  ] as const) {
    await writeFile(join(dir, 'hooks', name), body);
    await chmod(join(dir, 'hooks', name), 0o755);
  }
}

interface TokenRecord {
  principal: string;
  name: string;
  hash: string;
  scope: RepoAccess;
  repos: Record<string, RepoAccess>;
  /** The master's own credential (every repo, protected branches included). */
  admin?: boolean;
  created_at: string;
}

/** Principal of the master's own token (mirror pushes fetch with it). */
const MASTER_PRINCIPAL = '_master';

/** What a credential may do on the built-in server (see `access`). */
export interface BuiltinAccess {
  /** Principal of a scoped token, or `owner`. */
  who: string;
  admin: boolean;
  can(repo: string, access: RepoAccess): boolean;
}

export interface BuiltinGitOptions {
  /** `<data>/git`. */
  root: string;
  /** Base URL clone URLs start with (no trailing slash). */
  baseUrl: string;
  now?: () => number;
}

export type GitRun = (
  args: readonly string[],
  opts?: { env?: Record<string, string>; input?: string },
) => Promise<string>;

const hash = (secret: string) => createHash('sha256').update(secret).digest('hex');

export class BuiltinGitProvider implements GitProvider {
  readonly name = 'builtin';
  readonly capabilities = {
    repos: true,
    scopedTokens: true,
    pullRequests: false,
    branchProtection: true,
    merge: true,
    mergeCommit: true,
  };
  private tokensCache: TokenRecord[] | undefined;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly opts: BuiltinGitOptions) {}

  /** Directory of the bare repos (the HTTP handler's `GIT_PROJECT_ROOT`). */
  get reposDir(): string {
    return join(this.opts.root, 'repos');
  }

  repoDir(name: string): string {
    if (!NAME.test(name) || name.includes('..')) throw new GitProviderError('invalid', `invalid repo name ${name}`);
    return join(this.reposDir, `${name}.git`);
  }

  /** `<master>/git/` — what `check()` reports, also for the providers list (task 430). */
  get url(): string {
    return `${this.opts.baseUrl}/git/`;
  }

  cloneUrl(name: string): string {
    return `${this.opts.baseUrl.replace(/\/+$/, '')}/git/${name}.git`;
  }

  /** Whether this server hosts the repo `name`. */
  hasRepo(name: string): boolean {
    return NAME.test(name) && !name.includes('..') && existsSync(this.repoDir(name));
  }

  async check(): Promise<GitProviderStatus> {
    try {
      const version = (await git(['--version'])).trim().replace(/^git version /, '');
      await mkdir(this.reposDir, { recursive: true });
      return { kind: 'builtin', ok: true, url: this.url, owner: BUILTIN_OWNER, version };
    } catch (err) {
      return { kind: 'builtin', ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async createRepo(input: CreateRepoInput): Promise<RemoteRepo> {
    const dir = this.repoDir(input.name);
    if (existsSync(dir)) throw new GitProviderError('exists', `repo ${input.name} already exists`, 409);
    const branch = input.defaultBranch ?? 'main';
    if (!BRANCH.test(branch)) throw new GitProviderError('invalid', `invalid branch ${branch}`);
    await mkdir(this.reposDir, { recursive: true });
    await git(['init', '--quiet', '--bare', '-b', branch, dir]);
    await git(['-C', dir, 'config', 'http.receivepack', 'true']);
    await git(['-C', dir, 'config', 'receive.denyNonFastForwards', 'false']);
    await git(['-C', dir, 'config', 'gc.auto', '0']);
    if (input.description) await writeFile(join(dir, 'description'), `${input.description.slice(0, 500)}\n`);
    await installHooks(dir);
    if (input.autoInit) {
      await this.commitFiles({
        repo: input.name,
        files: [{ path: 'README.md', content: `# ${input.name}\n` }],
        message: 'Initial commit',
        branch,
      });
    }
    return (await this.getRepo(input.name))!;
  }

  async getRepo(name: string): Promise<RemoteRepo | null> {
    const dir = this.repoDir(name);
    if (!existsSync(dir)) return null;
    const head = (await git(['-C', dir, 'symbolic-ref', '--short', 'HEAD']).catch(() => 'main')).trim();
    const empty = (await git(['-C', dir, 'for-each-ref', '--count=1', 'refs/heads/'])).trim() === '';
    return {
      owner: BUILTIN_OWNER,
      name,
      fullName: `${BUILTIN_OWNER}/${name}`,
      cloneUrl: this.cloneUrl(name),
      sshUrl: '',
      htmlUrl: this.cloneUrl(name),
      defaultBranch: head,
      private: true,
      empty,
    };
  }

  async deleteRepo(name: string): Promise<boolean> {
    const dir = this.repoDir(name);
    if (!existsSync(dir)) return false;
    await rm(dir, { recursive: true, force: true });
    return true;
  }

  async seedFiles(input: SeedInput): Promise<void> {
    await this.commitFiles(input);
  }

  /** One commit on `branch` with the files (temporary index; nothing when no file changes). */
  async commitFiles(input: CommitFilesInput): Promise<CommitFilesResult> {
    const dir = this.repoDir(input.repo);
    if (!existsSync(dir)) throw new GitProviderError('not_found', `repo ${input.repo} not found`, 404);
    const branch = input.branch ?? 'main';
    if (!BRANCH.test(branch)) throw new GitProviderError('invalid', `invalid branch ${branch}`);
    return this.serial(async () => {
      const index = join(this.opts.root, `index-${process.pid}-${randomBytes(4).toString('hex')}`);
      const env = {
        GIT_INDEX_FILE: index,
        ...gitIdentityEnv(input.author),
      };
      try {
        const parent = (
          await git(['-C', dir, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]).catch(() => '')
        ).trim();
        if (parent) await git(['-C', dir, 'read-tree', parent], { env });
        else await git(['-C', dir, 'read-tree', '--empty'], { env });
        const changed: string[] = [];
        for (const f of input.files) {
          const path = f.path.replace(/^\/+/, '');
          if (!path || path.split('/').some((p) => p === '..' || p === '.git' || p === '')) {
            throw new GitProviderError('invalid', `invalid path ${f.path}`);
          }
          const blob = (await git(['-C', dir, 'hash-object', '-w', '--stdin'], { input: f.content })).trim();
          const current = parent
            ? (await git(['-C', dir, 'rev-parse', '--verify', '--quiet', `${parent}:${path}`]).catch(() => '')).trim()
            : '';
          if (current === blob) continue;
          await git(['-C', dir, 'update-index', '--add', '--cacheinfo', `100644,${blob},${path}`], { env });
          changed.push(path);
        }
        if (changed.length === 0) return { commit: null, changed };
        const tree = (await git(['-C', dir, 'write-tree'], { env })).trim();
        const commit = (
          await git(['-C', dir, 'commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', input.message], { env })
        ).trim();
        await git(['-C', dir, 'update-ref', `refs/heads/${branch}`, commit, ...(parent ? [parent] : [])]);
        return { commit, changed };
      } finally {
        await rm(index, { force: true });
      }
    });
  }

  /** One file of a branch (task VM-24); null when the repo, branch or file is missing. */
  async readFile(input: ReadFileInput): Promise<RepoFile | null> {
    const dir = this.repoDir(input.repo);
    if (!existsSync(dir)) return null;
    const branch = input.branch ?? 'main';
    if (!BRANCH.test(branch)) throw new GitProviderError('invalid', `invalid branch ${branch}`);
    const path = input.path.replace(/^\/+/, '');
    if (!path || path.split('/').some((p) => p === '..' || p === '.git' || p === '')) {
      throw new GitProviderError('invalid', `invalid path ${input.path}`);
    }
    const sha = (
      await git(['-C', dir, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}:${path}`]).catch(() => '')
    ).trim();
    if (!sha) return null;
    const type = (await git(['-C', dir, 'cat-file', '-t', sha]).catch(() => '')).trim();
    if (type !== 'blob') return null;
    return { content: await git(['-C', dir, 'cat-file', 'blob', sha]), sha };
  }

  async issueScopedToken(input: ScopedTokenInput): Promise<ScopedToken> {
    const scope = input.scope ?? (input.repos.some((r) => r.access === 'write') ? 'write' : 'read');
    const secret = `vbg_${randomBytes(24).toString('base64url')}`;
    await this.updateTokens((list) => [
      ...list.filter((t) => !(t.principal === input.principal && t.name === input.tokenName)),
      {
        principal: input.principal,
        name: input.tokenName,
        hash: hash(secret),
        scope,
        repos: Object.fromEntries(input.repos.map((r) => [r.name, r.access])),
        created_at: new Date((this.opts.now ?? Date.now)()).toISOString(),
      },
    ]);
    return { username: `vibem-${input.principal}`, tokenName: input.tokenName, token: secret };
  }

  async revokeScopedTokens(principal: string, tokenNames: readonly string[]): Promise<void> {
    await this.updateTokens((list) => list.filter((t) => !(t.principal === principal && tokenNames.includes(t.name))));
  }

  async revokePrincipal(principal: string): Promise<boolean> {
    let found = false;
    await this.updateTokens((list) => {
      found = list.some((t) => t.principal === principal);
      return list.filter((t) => t.principal !== principal);
    });
    return found;
  }

  /** The principal's tokens on this server (task VM-795): the account exists while it holds any. */
  async machineAccount(principal: string): Promise<MachineAccount | null> {
    const held = (await this.tokens()).filter((t) => t.principal === principal);
    const first = held.map((t) => t.created_at).sort()[0] ?? null;
    return { username: `vibem-${principal}`, exists: held.length > 0, createdAt: first, tokens: held.length };
  }

  /** The grants of a scoped token secret, or undefined. */
  async tokenAccess(secret: string): Promise<BuiltinAccess | undefined> {
    const h = hash(secret);
    const rec = (await this.tokens()).find((t) => t.hash === h);
    if (!rec) return undefined;
    if (rec.admin) return { who: 'vibemachine', admin: true, can: () => true };
    return {
      who: `vibem-${rec.principal}`,
      admin: false,
      can: (repo, access) => {
        const granted = rec.repos[repo];
        if (!granted) return false;
        if (access === 'read') return true;
        return granted === 'write' && rec.scope === 'write';
      },
    };
  }

  async protectBranches(input: ProtectBranchesInput): Promise<void> {
    const dir = this.repoDir(input.repo);
    if (!existsSync(dir)) throw new GitProviderError('not_found', `repo ${input.repo} not found`, 404);
    await git(['-C', dir, 'config', '--unset-all', 'vibem.protected']).catch(() => '');
    for (const b of [...new Set(input.branches)]) {
      if (BRANCH.test(b)) await git(['-C', dir, 'config', '--add', 'vibem.protected', b]);
    }
    await installHooks(dir);
  }

  async mergeBranch(input: MergeBranchInput): Promise<MergeBranchResult> {
    const dir = this.repoDir(input.repo);
    if (!existsSync(dir)) return { status: 'missing', message: `repo ${input.repo} not found` };
    return this.serial(async () => {
      const resolve = (b: string) =>
        BRANCH.test(b)
          ? git(['-C', dir, 'rev-parse', '--verify', '--quiet', `refs/heads/${b}^{commit}`]).then(
              (o) => o.trim() || null,
              () => null,
            )
          : Promise.resolve(null);
      const tip = await resolve(input.head);
      const base = await resolve(input.base);
      if (!tip) return { status: 'missing', message: `branch ${input.head} does not exist` };
      // VM-1405: a given commit of `head` (what a gate tested) instead of its tip.
      const head = input.sha ? await this.commitOf(dir, input.sha) : tip;
      if (!head) return { status: 'missing', message: `commit ${input.sha} does not exist` };
      // VM-1788: only a commit of `head` (its tip or an ancestor), never one of another branch.
      if (
        head !== tip &&
        !(await git(['-C', dir, 'merge-base', '--is-ancestor', head, tip]).then(
          () => true,
          () => false,
        ))
      )
        return { status: 'missing', message: notOnHead(input.sha!, input.head, input.repo) };
      if (!base) {
        // The base branch does not exist yet (an empty repo, task VM-69): the merge creates it at the head.
        if (!BRANCH.test(input.base)) return { status: 'missing', message: `invalid branch ${input.base}` };
        await git(['-C', dir, 'update-ref', `refs/heads/${input.base}`, head, '']);
        if (input.deleteHead)
          await git(['-C', dir, 'update-ref', '-d', `refs/heads/${input.head}`, tip]).catch(() => '');
        return { status: 'fast_forward', sha: head };
      }
      const isAncestor = (a: string, b: string) =>
        git(['-C', dir, 'merge-base', '--is-ancestor', a, b]).then(
          () => true,
          () => false,
        );
      const dropHead = async () => {
        if (input.deleteHead)
          await git(['-C', dir, 'update-ref', '-d', `refs/heads/${input.head}`, tip]).catch(() => '');
      };
      if (await isAncestor(head, base)) {
        await dropHead();
        return { status: 'up_to_date' };
      }
      let sha = head;
      let status: 'fast_forward' | 'merged' = 'fast_forward';
      if (input.noFastForward && (await isAncestor(base, head))) {
        // A merge commit anyway (VM-1359): the head's tree with both parents.
        sha = (
          await git(['-C', dir, 'commit-tree', `${head}^{tree}`, '-p', base, '-p', head, '-m', input.title], {
            env: gitIdentityEnv(input.identity),
          })
        ).trim();
        status = 'merged';
      } else if (!(await isAncestor(base, head))) {
        const tree = await git(['-C', dir, 'merge-tree', '--write-tree', '--no-messages', base, head]).then(
          (o) => o.split('\n')[0]!.trim(),
          () => null,
        );
        if (!tree) {
          const mb = (await git(['-C', dir, 'merge-base', base, head]).catch(() => '')).trim();
          const files = (await git(['-C', dir, 'diff', '--name-only', '-z', mb || base, head]).catch(() => ''))
            .split('\0')
            .filter(Boolean);
          return { status: 'conflict', files };
        }
        sha = (
          await git(['-C', dir, 'commit-tree', tree, '-p', base, '-p', head, '-m', input.title], {
            env: gitIdentityEnv(input.identity),
          })
        ).trim();
        status = 'merged';
      }
      await git(['-C', dir, 'update-ref', `refs/heads/${input.base}`, sha, base]);
      await dropHead();
      return { status, sha };
    });
  }

  /** The newest first-parent commits of a branch, newest first (VM-1405). */
  async recentCommits(repo: string, ref: string, limit: number): Promise<string[] | null> {
    const dir = this.repoDir(repo);
    if (!existsSync(dir) || !BRANCH.test(ref)) return null;
    const n = String(Math.max(1, Math.min(100, limit)));
    return git(['-C', dir, 'rev-list', '--first-parent', '-n', n, `refs/heads/${ref}`]).then(
      (o) =>
        o
          .split('\n')
          .map((l) => l.trim())
          .filter(Boolean),
      () => null,
    );
  }

  /** The commit a branch, tag or commit names; null when it does not exist (task VM-1359). */
  private async commitOf(dir: string, ref: string): Promise<string | null> {
    if (!/^[A-Za-z0-9._/-]{1,255}$/.test(ref) || ref.startsWith('-') || ref.includes('..')) return null;
    for (const candidate of [`refs/heads/${ref}`, `refs/tags/${ref}`, ref]) {
      const sha = await git(['-C', dir, 'rev-parse', '--verify', '--quiet', `${candidate}^{commit}`]).then(
        (o) => o.trim() || null,
        () => null,
      );
      if (sha) return sha;
    }
    return null;
  }

  /** The built-in host runs no CI: an existing ref has no checks (task VM-1359). */
  async commitChecks(repo: string, ref: string): Promise<BranchChecks | null> {
    const dir = this.repoDir(repo);
    if (!existsSync(dir)) return null;
    const sha = await this.commitOf(dir, ref);
    return sha ? { sha, checks: [] } : null;
  }

  async tagSha(repo: string, name: string): Promise<string | null> {
    const dir = this.repoDir(repo);
    if (!existsSync(dir) || !(await validTag(name))) return null;
    return git(['-C', dir, 'rev-parse', '--verify', '--quiet', `refs/tags/${name}^{commit}`]).then(
      (o) => o.trim() || null,
      () => null,
    );
  }

  async createTag(input: CreateTagInput): Promise<CreateTagResult> {
    const dir = this.repoDir(input.repo);
    if (!existsSync(dir)) return { status: 'missing', message: `repo ${input.repo} not found` };
    if (!(await validTag(input.name))) return { status: 'missing', message: `invalid tag name ${input.name}` };
    return this.serial(async () => {
      const existing = await this.tagSha(input.repo, input.name);
      if (existing) return { status: 'exists', sha: existing };
      const sha = await this.commitOf(dir, input.ref);
      if (!sha) return { status: 'missing', message: `ref ${input.ref} not found in ${input.repo}` };
      let target = sha;
      if (input.message) {
        // An annotated tag object; the ref is created below only when absent (never moved).
        const obj = [
          `object ${sha}`,
          'type commit',
          `tag ${input.name}`,
          `tagger ${taggerLine(input.identity)}`,
          '',
          input.message,
          '',
        ].join('\n');
        target = (await git(['-C', dir, 'hash-object', '-t', 'tag', '-w', '--stdin'], { input: obj })).trim();
      }
      const made = await git(['-C', dir, 'update-ref', `refs/tags/${input.name}`, target, '']).then(
        () => true,
        () => false,
      );
      if (!made) return { status: 'exists', sha: await this.tagSha(input.repo, input.name) };
      return { status: 'created', sha };
    });
  }

  async deleteMergedBranch(input: DeleteMergedBranchInput): Promise<DeleteMergedBranchResult> {
    const dir = this.repoDir(input.repo);
    if (!existsSync(dir) || !BRANCH.test(input.branch) || !BRANCH.test(input.base)) return 'missing';
    const rev = (b: string) =>
      git(['-C', dir, 'rev-parse', '--verify', '--quiet', `refs/heads/${b}`]).then(
        (o) => o.trim() || null,
        () => null,
      );
    const head = await rev(input.branch);
    const base = await rev(input.base);
    if (!head || !base) return 'missing';
    const merged = await git(['-C', dir, 'merge-base', '--is-ancestor', head, base]).then(
      () => true,
      () => false,
    );
    if (!merged) return 'not_merged';
    await git(['-C', dir, 'update-ref', '-d', `refs/heads/${input.branch}`, head]);
    return 'deleted';
  }

  /** The master's own credential for git over http (mirror pushes fetch with it, task 335); minted once per start. */
  async gitCredential(): Promise<{ username: string; password: string } | null> {
    this.masterSecret ??= (async () => {
      const secret = `vbg_${randomBytes(24).toString('base64url')}`;
      await this.updateTokens((list) => [
        ...list.filter((t) => t.principal !== MASTER_PRINCIPAL),
        {
          principal: MASTER_PRINCIPAL,
          name: 'master',
          hash: hash(secret),
          scope: 'write',
          repos: {},
          admin: true,
          created_at: new Date((this.opts.now ?? Date.now)()).toISOString(),
        },
      ]);
      return secret;
    })();
    return { username: 'vibemachine', password: await this.masterSecret };
  }
  private masterSecret: Promise<string> | undefined;

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async tokens(): Promise<TokenRecord[]> {
    if (this.tokensCache) return this.tokensCache;
    try {
      this.tokensCache = JSON.parse(await readFile(join(this.opts.root, 'tokens.json'), 'utf8')) as TokenRecord[];
    } catch {
      this.tokensCache = [];
    }
    return this.tokensCache;
  }

  private updateTokens(fn: (list: TokenRecord[]) => TokenRecord[]): Promise<void> {
    return this.serial(async () => {
      const next = fn(await this.tokens());
      await mkdir(this.opts.root, { recursive: true, mode: 0o700 });
      const file = join(this.opts.root, 'tokens.json');
      const tmp = `${file}.${process.pid}.tmp`;
      await writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
      await rename(tmp, file);
      this.tokensCache = next;
    });
  }
}

/** Whether `name` is a valid tag name (`git check-ref-format`). */
function validTag(name: string): Promise<boolean> {
  if (!name || name.startsWith('-')) return Promise.resolve(false);
  return git(['check-ref-format', `refs/tags/${name}`]).then(
    () => true,
    () => false,
  );
}

/** `Name <email> <epoch> +0000` of an annotated tag's tagger. */
function taggerLine(identity: GitIdentity = DEFAULT_GIT_IDENTITY): string {
  const clean = (v: string) => v.replace(/[<>\n]/g, '');
  return `${clean(identity.name)} <${clean(identity.email)}> ${Math.floor(Date.now() / 1000)} +0000`;
}

/** Git for the master's own repos: no host config, no prompts, hooks of the repo only where git runs them. */
function git(args: readonly string[], opts: { env?: Record<string, string>; input?: string } = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      'git',
      [...args],
      {
        env: {
          PATH: process.env.PATH ?? '/usr/bin:/bin',
          HOME: process.env.HOME ?? '/tmp',
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_TERMINAL_PROMPT: '0',
          ...opts.env,
        },
        maxBuffer: 64 * 1024 * 1024,
        timeout: 5 * 60_000,
      },
      (err, stdout, stderr) => {
        if (err)
          reject(
            new GitProviderError(
              'unavailable',
              `git ${args.find((a) => !a.startsWith('-') && !a.startsWith('/')) ?? ''} failed: ${String(
                stderr || err.message,
              )
                .trim()
                .slice(0, 300)}`,
            ),
          );
        else resolve(stdout);
      },
    );
    // git may exit before it read the input: its exit code reports that (VM-2276).
    child.stdin?.on('error', () => undefined);
    if (opts.input !== undefined) child.stdin?.end(opts.input);
  });
}
