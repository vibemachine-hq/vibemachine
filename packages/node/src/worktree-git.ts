/**
 * Read-only git on a session worktree (VM-2255). The session's `.git` belongs to the run (SPEC §17 item 6), so the
 * node's reads of its worktree use a git dir of the node's own: a private temporary directory with a config the node
 * wrote, copies of the session's HEAD, index and excludes, and the session's refs and objects by path. No setting of
 * the session's config reaches git except the few plain values in {@link KEPT}. The node's own user and system git
 * config are left out too. Lazy fetches and every transport are off.
 */
import { constants } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, readdir, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const INDEX_MAX = 512 * 1024 * 1024;
const PACKED_REFS_MAX = 64 * 1024 * 1024;
const SMALL_MAX = 1024 * 1024;

/** Settings that say how the worktree's files map to blobs: taken over when the value is one of these words. */
const KEPT = new Set(['filemode', 'ignorecase', 'precomposeunicode', 'symlinks', 'autocrlf', 'eol']);
const KEPT_VALUE = /^(true|false|input|lf|crlf|native)$/;

export class WorktreeGitError extends Error {}

/** A regular file's bytes and mtime, never through a symlink; null when missing, of another kind or over `max`. */
export async function readPlainFile(path: string, max: number): Promise<{ bytes: Buffer; mtimeMs: number } | null> {
  // O_NONBLOCK: opening a FIFO must not wait for a writer.
  const fh = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => null);
  if (!fh) return null;
  try {
    const st = await fh.stat();
    if (!st.isFile() || st.size > max) return null;
    return { bytes: await fh.readFile(), mtimeMs: st.mtimeMs };
  } finally {
    await fh.close();
  }
}

/** The node's config for the reads: {@link KEPT} `core` values and the object format of the session's config. */
export function plainConfig(sessionConfig: string): string {
  const core = new Map<string, string>();
  let sha256 = false;
  let section = '';
  for (const line of sessionConfig.split('\n')) {
    const head = /^\s*\[\s*([^\]]*?)\s*\]/.exec(line);
    if (head) {
      section = head[1]!.toLowerCase();
      continue;
    }
    const m = /^\s*([A-Za-z][A-Za-z0-9-]*)\s*=\s*"?([A-Za-z0-9]+)"?\s*$/.exec(line);
    if (!m) continue;
    const [key, value] = [m[1]!.toLowerCase(), m[2]!.toLowerCase()];
    if (section === 'core' && KEPT.has(key) && KEPT_VALUE.test(value)) core.set(key, value);
    if (section === 'extensions' && key === 'objectformat') sha256 = value === 'sha256';
  }
  return [
    '[core]',
    `\trepositoryformatversion = ${sha256 ? 1 : 0}`,
    '\tbare = false',
    ...[...core].map(([k, v]) => `\t${k} = ${v}`),
    ...(sha256 ? ['[extensions]', '\tobjectformat = sha256'] : []),
    '',
  ].join('\n');
}

/** Refuses a session git dir that leads elsewhere; alternates only to `legacyObjects` (sessions before VM-955). */
async function checkGitDir(gitDir: string, legacyObjects: string | undefined): Promise<void> {
  const fail = (why: string) => new WorktreeGitError(`the session repo cannot be read: ${why}`);
  for (const p of ['.', 'objects', 'refs']) {
    if (!(await lstat(join(gitDir, p)).catch(() => null))?.isDirectory())
      throw fail(`.git/${p} is not a plain directory`);
  }
  if (await lstat(join(gitDir, 'commondir')).catch(() => null)) throw fail('commondir is set');
  for (const ent of await readdir(join(gitDir, 'objects'), { withFileTypes: true })) {
    if (ent.isSymbolicLink()) throw fail(`.git/objects/${ent.name} is a symlink`);
  }
  const alternates = join(gitDir, 'objects', 'info', 'alternates');
  if (await lstat(alternates).catch(() => null)) {
    const text = (await readPlainFile(alternates, SMALL_MAX))?.bytes.toString('utf8');
    if (text === undefined || text.split('\n').some((l) => l.trim() && l !== legacyObjects))
      throw fail('it borrows objects of another repo');
  }
}

/**
 * Calls `fn` with the git env that reads the worktree `dir` through a git dir of the node's own (removed afterwards).
 * Pass `--ignore-submodules=dirty` to `git status`/`git diff`: git starts itself inside a dirty submodule, with that
 * repo's config.
 */
export async function withWorktreeGit<T>(
  dir: string,
  fn: (env: Record<string, string>) => Promise<T>,
  opts: { legacyObjects?: string } = {},
): Promise<T> {
  const from = join(dir, '.git');
  await checkGitDir(from, opts.legacyObjects);
  const own = await mkdtemp(join(tmpdir(), 'vibem-worktree-git-'));
  try {
    const copy = async (name: string, max: number): Promise<void> => {
      const file = await readPlainFile(join(from, name), max);
      if (!file) return;
      await writeFile(join(own, name), file.bytes);
      // Git compares the index's own mtime with its entries': a newer copy would hide an edit made in the same moment.
      const mtime = Math.floor(file.mtimeMs) / 1000;
      await utimes(join(own, name), mtime, mtime);
    };
    await mkdir(join(own, 'info'));
    const config = await readPlainFile(join(from, 'config'), SMALL_MAX);
    await writeFile(join(own, 'config'), plainConfig(config?.bytes.toString('utf8') ?? ''));
    await copy('HEAD', SMALL_MAX);
    await copy('packed-refs', PACKED_REFS_MAX);
    await copy('shallow', SMALL_MAX);
    await copy('info/exclude', SMALL_MAX);
    await copy('index', INDEX_MAX);
    for (const name of await readdir(from)) if (/^sharedindex\.[0-9a-f]+$/.test(name)) await copy(name, INDEX_MAX);
    // Git only reads ref files and object ids below it.
    await symlink(join(from, 'refs'), join(own, 'refs'));
    return await fn({
      GIT_DIR: own,
      GIT_WORK_TREE: dir,
      GIT_OBJECT_DIRECTORY: join(from, 'objects'),
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_ATTR_NOSYSTEM: '1',
      GIT_OPTIONAL_LOCKS: '0',
      GIT_NO_LAZY_FETCH: '1',
      GIT_ALLOW_PROTOCOL: 'none',
    });
  } finally {
    await rm(own, { recursive: true, force: true });
  }
}
