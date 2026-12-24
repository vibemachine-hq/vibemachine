import { chmod, lstat, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * `rm -rf` that also removes read-only folders (VM-2456): in a folder without the owner's write bit nothing can be
 * deleted, not even by its owner, unless that is root. Go writes its module cache that way (`dr-xr-xr-x`). Then the
 * folders below `path` get the owner's bits and the removal runs again.
 */
export async function removeTree(path: string, opts: { maxRetries?: number } = {}): Promise<void> {
  const remove = () => rm(path, { recursive: true, force: true, ...opts });
  try {
    await remove();
  } catch (err) {
    const { code } = err as NodeJS.ErrnoException;
    if (code !== 'EACCES' && code !== 'EPERM') throw err;
    await unlockFolders(path);
    await remove();
  }
}

/** Gives the owner rwx on every folder of the tree; links are not followed, and what fails is left to the removal. */
async function unlockFolders(root: string): Promise<void> {
  const st = await lstat(root).catch(() => null);
  if (!st?.isDirectory()) return;
  const open = [root];
  for (let dir = open.pop(); dir !== undefined; dir = open.pop()) {
    const mode = (await lstat(dir).catch(() => null))?.mode;
    if (mode === undefined) continue;
    if ((mode & 0o700) !== 0o700) await chmod(dir, (mode & 0o777) | 0o700).catch(() => undefined);
    for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      if (e.isDirectory()) open.push(join(dir, e.name));
    }
  }
}
