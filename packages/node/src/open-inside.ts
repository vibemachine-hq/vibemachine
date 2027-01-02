/**
 * One open file of a directory somebody else writes to (VM-2854): where it lies, its size and its bytes are all asked
 * of the same descriptor, so they are about the same file whatever happens to its name meanwhile.
 */
import { constants } from 'node:fs';
import { type FileHandle, open, readlink, realpath, stat } from 'node:fs/promises';
import { join, sep } from 'node:path';

export type OpenRefusal = 'not_found' | 'not_a_file' | 'outside';

export class OpenInsideError extends Error {
  constructor(readonly reason: OpenRefusal) {
    super(reason);
  }
}

export type OpenFile = (path: string, flags: number) => Promise<FileHandle>;

export interface InsideFile {
  size: number;
  /** The first `length` bytes, never more than `size`; fewer when the file was cut meanwhile. */
  read(length?: number): Promise<Buffer>;
}

const within = (path: string, base: string) => path === base || path.startsWith(base + sep);

/** Not followed when the last part became a link; no wait for the other end of a pipe. */
const FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

/** Whether the open file lies in `base`; `name` is the path it was opened by. */
async function liesIn(fh: FileHandle, name: string, base: string): Promise<boolean> {
  // The kernel's own answer. Without it on Linux nothing is known, so nothing is served.
  if (process.platform === 'linux') return within(await readlink(`/proc/self/fd/${fh.fd}`).catch(() => ''), base);
  // Elsewhere Node cannot ask for a descriptor's path: its name must still lead to this very file, in `base`.
  const real = await realpath(name).catch(() => null);
  if (real === null || !within(real, base)) return false;
  const [now, opened] = await Promise.all([stat(real, { bigint: true }).catch(() => null), fh.stat({ bigint: true })]);
  return now !== null && now.dev === opened.dev && now.ino === opened.ino;
}

async function readUpTo(fh: FileHandle, length: number): Promise<Buffer> {
  const buf = Buffer.alloc(length);
  let at = 0;
  while (at < length) {
    const { bytesRead } = await fh.read(buf, at, length - at, at);
    if (bytesRead === 0) break;
    at += bytesRead;
  }
  return buf.subarray(0, at);
}

/** Runs `use` with the regular file `path` of `base`, a directory given by its real path. Links inside it are followed. */
export async function withFileInside<T>(
  base: string,
  path: string,
  use: (file: InsideFile) => Promise<T>,
  openFile: OpenFile = open,
): Promise<T> {
  const real = await realpath(join(base, path)).catch(() => null);
  if (real === null) throw new OpenInsideError('not_found');
  if (!within(real, base)) throw new OpenInsideError('outside');
  const fh = await openFile(real, FLAGS).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') throw new OpenInsideError('not_found');
    if (err.code === 'ELOOP') throw new OpenInsideError('outside');
    if (err.code === 'ENXIO') throw new OpenInsideError('not_a_file'); // a socket
    throw err;
  });
  try {
    if (!(await liesIn(fh, real, base))) throw new OpenInsideError('outside');
    const st = await fh.stat();
    if (!st.isFile()) throw new OpenInsideError('not_a_file');
    return await use({ size: st.size, read: (length = st.size) => readUpTo(fh, Math.min(length, st.size)) });
  } finally {
    await fh.close();
  }
}
