/**
 * Git LFS in post-run git (task VM-2410). A commit holds only a pointer to a file kept in Git LFS; its contents lie in
 * the session's `.git/lfs/objects` and are normally uploaded by the pre-push hook of git-lfs, which the node never runs
 * (hooks of an untrusted repo). So the node links the session's contents into its staging repo when it imports the
 * branch, and before the push uploads them itself, or refuses the push when it cannot.
 */
import { createHash } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { copyFile, link, lstat, mkdir, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';

/** git-lfs never takes a file of this size or more for a pointer. */
export const LFS_POINTER_MAX_BYTES = 1024;

const POINTER =
  /^version https:\/\/(?:git-lfs|hawser)\.github\.com\/spec\/v1\r?\n(?:ext-\d+-[^\n]*\n)*oid sha256:([0-9a-f]{64})\r?\nsize (\d+)\s*$/;

export interface LfsPointer {
  /** SHA-256 of the contents. */
  oid: string;
  size: number;
}

/** The pointer a blob consists of, or null for any other file (also one that merely contains a pointer). */
export function parseLfsPointer(text: string): LfsPointer | null {
  if (text.length >= LFS_POINTER_MAX_BYTES) return null;
  const m = POINTER.exec(text);
  return m ? { oid: m[1]!, size: Number(m[2]) } : null;
}

/** The blobs of `git cat-file --batch` output read as latin1 (one character per byte), by object id. */
export function parseCatFileBatch(out: string): Map<string, string> {
  const blobs = new Map<string, string>();
  let at = 0;
  while (at < out.length) {
    const eol = out.indexOf('\n', at);
    if (eol < 0) break;
    const [id, type, size] = out.slice(at, eol).split(' ');
    at = eol + 1;
    if (!/^\d+$/.test(size ?? '')) continue; // `<id> missing`
    if (type === 'blob') blobs.set(id!, out.slice(at, at + Number(size)));
    at += Number(size) + 1;
  }
  return blobs;
}

export function lfsObjectPath(gitDir: string, oid: string): string {
  return join(gitDir, 'lfs', 'objects', oid.slice(0, 2), oid.slice(2, 4), oid);
}

/**
 * Links the LFS contents of a session's `.git` into the staging repo (copied where the file system cannot link). Only
 * plain files below plain directories: a symlink could lead into another project. Sound only while the run cannot
 * swap entries (its container has exited or is frozen). Free when the session has no LFS contents.
 */
export async function importLfsObjects(gitDir: string, staging: string): Promise<void> {
  const plainDir = async (path: string) => (await lstat(path).catch(() => null))?.isDirectory() ?? false;
  if (!(await plainDir(join(gitDir, 'lfs')))) return;
  const root = join(gitDir, 'lfs', 'objects');
  if (!(await plainDir(root))) return;
  const dirs = async (path: string) =>
    (await readdir(path, { withFileTypes: true })).filter((e) => e.isDirectory() && /^[0-9a-f]{2}$/.test(e.name));
  for (const a of await dirs(root)) {
    for (const b of await dirs(join(root, a.name))) {
      const from = join(root, a.name, b.name);
      const to = join(staging, 'lfs', 'objects', a.name, b.name);
      let made = false;
      for (const file of await readdir(from, { withFileTypes: true })) {
        if (!file.isFile() || !/^[0-9a-f]{64}$/.test(file.name)) continue;
        const target = join(to, file.name);
        if (await lstat(target).catch(() => null)) continue;
        if (!made) await mkdir(to, { recursive: true });
        made = true;
        await link(join(from, file.name), target).catch(() =>
          copyFile(join(from, file.name), target, constants.COPYFILE_FICLONE),
        );
      }
    }
  }
}

/**
 * Whether the staging repo holds the contents of a pointer. The file may still be the run's own (a hard link), so it is
 * checked against its id; one that does not match is dropped, and the next import takes the session's again.
 */
export async function hasLfsObject(staging: string, pointer: LfsPointer): Promise<boolean> {
  const path = lfsObjectPath(staging, pointer.oid);
  const st = await lstat(path).catch(() => null);
  if (!st) return false;
  if (st.isFile() && st.size === pointer.size) {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
    if (hash.digest('hex') === pointer.oid) return true;
  }
  await rm(path, { force: true });
  return false;
}
