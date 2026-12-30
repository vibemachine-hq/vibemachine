/**
 * Repo history in project archives (task VM-774, SPEC §17.16): export (`?repos`) fetches the branches and tags of every
 * repo the source's git provider hosts into a throwaway bare repo and packs them as a `git bundle`; import unpacks a
 * bundle and pushes it into the repo provisioned for it, so the history moves without a manual push. Git runs like the
 * mirror push (no host config, no prompts, http(s) remotes only, credentials through the environment).
 */
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import {
  PROJECT_ARCHIVE_HISTORY_MAX_BYTES,
  type GitProvider,
  type ProjectArchiveBundle,
  type Repo,
} from '@vibem/shared';
import { HttpError } from '../errors.js';
import { BuiltinGitProvider } from '../git/builtin.js';
import { LfsStore } from '../git/lfs-store.js';
import { credentialArgs, hostGitExec, type Creds, type GitExec } from '../git/mirrors.js';
import { repoGit, type ProjectGit } from '../git/providers.js';
import { remoteName } from '../git/provider-sync.js';
import { repoCredential } from '../git/remote-creds.js';

const REFSPECS = ['+refs/heads/*:refs/heads/*', '+refs/tags/*:refs/tags/*'];
const PUSH_REFSPECS = ['refs/heads/*:refs/heads/*', 'refs/tags/*:refs/tags/*'];

export interface RepoHistoryOptions {
  gitFor: Pick<ProjectGit, 'forProject' | 'forRepo'>;
  vault?: { reveal(name: string): string };
  exec?: GitExec;
  /** Parent of the throwaway repos (default the OS temp dir). */
  tmpDir?: string;
  /** Cap on the bundles of one archive (default {@link PROJECT_ARCHIVE_HISTORY_MAX_BYTES}). */
  maxBytes?: number;
  /** Whether a remote may be fetched from (default http(s) only; tests allow local paths). */
  allowRemote?: (remote: string) => boolean;
}

/**
 * Whether import provisions a new repo for an archived repo row (no remote given): every non-reference repo without a
 * remote, and those the source's built-in git hosted (task VM-1519; no `sourceKind` = an older archive: any
 * provider). A repo of an external provider (GitHub, Gitea, …) is connected again by its URL instead. Export bundles
 * the history of exactly these (when they have one). An older archive (no `sourceKind`) names only the provider: the
 * built-in git's is `builtin` (task VM-1545: any other name was an external provider, re-connected too).
 */
export function provisionedOnImport(
  row: Record<string, unknown>,
  sourceProvider: string | null,
  sourceKind?: string | null,
): boolean {
  if (row.role === 'reference') return false;
  const remote = typeof row.remote === 'string' ? row.remote : '';
  if (!remote) return true;
  if (row.provider_access !== true || sourceProvider === null || sourceProvider === 'none') return false;
  // A repo on a host of its own (VM-3117); the built-in git is the provider named `builtin`.
  const host = typeof row.host === 'string' && row.host ? row.host : null;
  return (host ?? sourceKind ?? sourceProvider) === BUILTIN_KIND;
}

/** Kind of the master's own git server: the only provider whose repos travel as bundles. */
export const BUILTIN_KIND = 'builtin';

const httpOnly = (remote: string) => /^https?:\/\//i.test(remote);

/** The LFS contents of a repo on the built-in git; undefined on any other provider. */
function lfsStoreOf(git: unknown, remote: string): LfsStore | undefined {
  const name = remoteName({ remote, credential: null });
  return git instanceof BuiltinGitProvider && name && git.hasRepo(name) ? new LfsStore(git.repoDir(name)) : undefined;
}

export class RepoHistory {
  private readonly exec: GitExec;

  constructor(private readonly opts: RepoHistoryOptions) {
    this.exec = opts.exec ?? hostGitExec;
  }

  /**
   * Bundles of the given repos (an empty repo has no bundle). Fails with 413 when they outgrow the cap: the owner then
   * exports without history and pushes it, or imports with `--remote`.
   */
  async bundles(repos: readonly Repo[]): Promise<ProjectArchiveBundle[]> {
    const max = this.opts.maxBytes ?? PROJECT_ARCHIVE_HISTORY_MAX_BYTES;
    const out: ProjectArchiveBundle[] = [];
    let total = 0;
    const count = (bytes: number, repo: Repo) => {
      total += bytes;
      if (total > max) {
        throw new HttpError(
          413,
          'bad_request',
          `the repo history is more than ${Math.round(max / 1024 / 1024)} MB (at ${repo.name}): export without repos and push the history yourself, or import with --remote <repo>=<url>`,
        );
      }
    };
    for (const repo of repos) {
      const bundle = await this.bundle(repo);
      if (!bundle) continue;
      count(bundle.bytes, repo);
      // After the refs: every pointer in the bundle was pushed after its contents (VM-2901).
      const store = lfsStoreOf(repoGit(this.opts.gitFor, repo), repo.remote);
      const stored = (await store?.list()) ?? [];
      for (const o of stored) count(o.size, repo);
      const lfs = [];
      for (const { oid } of stored) lfs.push({ oid, data: (await store!.readAll(oid)).toString('base64') });
      out.push(lfs.length ? { ...bundle, lfs } : bundle);
    }
    return out;
  }

  private async bundle(repo: Repo): Promise<ProjectArchiveBundle | null> {
    if (!(this.opts.allowRemote ?? httpOnly)(repo.remote)) {
      throw HttpError.conflict(`repo ${repo.name} has no http(s) remote: its history cannot be exported`);
    }
    const creds: Creds = await repoCredential(repo, {
      reveal: (name) => this.reveal(name),
      provider: () => repoGit(this.opts.gitFor, repo).gitCredential?.(),
    });
    return this.inTemp(async (dir) => {
      const bare = join(dir, 'repo.git');
      await this.exec(['init', '--quiet', '--bare', bare]);
      const c = credentialArgs(creds);
      await this.exec([...c.args, '-C', bare, 'fetch', '--quiet', repo.remote, ...REFSPECS], c.env).catch((err) => {
        throw HttpError.conflict(`fetching repo ${repo.name} for its history failed: ${(err as Error).message}`);
      });
      const refs = (await this.exec(['-C', bare, 'for-each-ref', '--format=%(refname)']))
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);
      if (refs.length === 0) return null;
      const file = join(dir, 'repo.bundle');
      await this.exec(['-C', bare, 'bundle', 'create', '--quiet', file, '--branches', '--tags']);
      const data = await readFile(file);
      return { repo: repo.name, refs, bytes: data.byteLength, data: data.toString('base64') };
    });
  }

  /** Checks a bundle without a repo (`git bundle verify` needs none for a complete history). */
  async verify(bundle: ProjectArchiveBundle): Promise<void> {
    for (const { oid, data } of bundle.lfs ?? []) {
      if (createHash('sha256').update(Buffer.from(data, 'base64')).digest('hex') !== oid)
        throw new HttpError(400, 'validation_failed', `a Git LFS file of repo ${bundle.repo} is damaged: ${oid}`);
    }
    await this.inTemp(async (dir) => {
      const file = await this.write(dir, bundle);
      const bare = join(dir, 'check.git');
      await this.exec(['init', '--quiet', '--bare', bare]);
      await this.exec(['-C', bare, 'bundle', 'verify', '--quiet', file]).catch((err) => {
        throw new HttpError(
          400,
          'validation_failed',
          `the git bundle of repo ${bundle.repo} is damaged: ${(err as Error).message}`,
        );
      });
    });
  }

  /** Pushes a bundle's branches and tags into `remote` (a repo the import just provisioned) as the provider. */
  /**
   * Pushes a bundle's branches and tags into `remote`. `force` (task VM-1542: the internal project's existing workspace
   * on the built-in git, whose template seed the archived history replaces) moves refs that do not fast-forward.
   */
  async push(
    bundle: ProjectArchiveBundle,
    remote: string,
    git: Pick<GitProvider, 'gitCredential'>,
    opts: { force?: boolean } = {},
  ): Promise<void> {
    if (!(this.opts.allowRemote ?? httpOnly)(remote)) throw new Error(`repo ${bundle.repo}: no http(s) remote to push`);
    if (bundle.lfs?.length) {
      const store = lfsStoreOf(git, remote);
      // Pointers without their contents would look like a complete import.
      if (!store)
        throw new Error(`repo ${bundle.repo} has Git LFS files, which only the built-in git takes from an archive`);
      for (const { oid, data } of bundle.lfs) {
        const content = Buffer.from(data, 'base64');
        await store.put({ oid, size: content.length }, Readable.from([content]));
      }
    }
    const creds = (await git.gitCredential?.()) ?? null;
    await this.inTemp(async (dir) => {
      const file = await this.write(dir, bundle);
      const bare = join(dir, 'repo.git');
      await this.exec(['init', '--quiet', '--bare', bare]);
      // The bundle is a local file of ours: the file transport is allowed for this one fetch.
      await this.exec(['-c', 'protocol.file.allow=always', '-C', bare, 'fetch', '--quiet', file, ...REFSPECS]);
      const c = credentialArgs(creds);
      await this.exec(
        [
          ...c.args,
          '-C',
          bare,
          'push',
          '--quiet',
          remote,
          ...(opts.force ? ['+refs/heads/*:refs/heads/*', '+refs/tags/*:refs/tags/*'] : PUSH_REFSPECS),
        ],
        c.env,
      ).catch((err) => {
        throw new Error(`pushing the history of repo ${bundle.repo} failed: ${(err as Error).message}`);
      });
    });
  }

  private reveal(name: string): string {
    if (!this.opts.vault) throw HttpError.conflict('the secrets vault is not available');
    return this.opts.vault.reveal(name);
  }

  private async write(dir: string, bundle: ProjectArchiveBundle): Promise<string> {
    const file = join(dir, 'in.bundle');
    await writeFile(file, Buffer.from(bundle.data, 'base64'));
    if ((await stat(file)).size !== bundle.bytes) {
      throw new HttpError(400, 'validation_failed', `the git bundle of repo ${bundle.repo} is truncated`);
    }
    return file;
  }

  private async inTemp<T>(fn: (dir: string) => Promise<T>): Promise<T> {
    const dir = await mkdtemp(join(this.opts.tmpDir ?? tmpdir(), 'vibem-history-'));
    try {
      return await fn(dir);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
}
