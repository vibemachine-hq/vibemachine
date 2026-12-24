/**
 * Git LFS of mirror pushes (task VM-2967): the commits a mirror gets hold only pointers to files kept in Git LFS, so
 * their contents are copied from the source repo's LFS server to the mirror's before the push. What the source itself
 * lacks (an `.lfsconfig` that names another server, a file that only looks like a pointer) cannot be copied and does
 * not hold the push back: the mirror is then as complete as the source.
 *
 * What will be copied is planned before the pre-push scan, which reads these contents too (VM-2973).
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { lfsPointer, LfsError, type LfsPointer, type LfsUpstream } from './lfs-upstream.js';
import type { GitExec } from './mirrors.js';
import type { ResolvedUpstream } from './read-proxy.js';

/** `blob` = the git object of the pointer. */
export type PointerFile = LfsPointer & { path: string; blob: string };

/** git-lfs never takes a file of this size or more for a pointer. */
const POINTER_LIMIT = 1024;
/** Objects per `git cat-file` (at most this many KiB of blobs in memory). */
const CAT_OBJECTS = 20_000;

/** `git cat-file <mode>` of a local repo for `ids`. */
function catFile(repoDir: string, mode: string, ids: readonly string[], signal: AbortSignal): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['-C', repoDir, 'cat-file', mode], {
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
      stdio: ['pipe', 'pipe', 'ignore'],
      signal,
    });
    const out: Buffer[] = [];
    child.stdout.on('data', (d: Buffer) => out.push(d));
    child.stdin.on('error', () => undefined);
    child.once('error', reject);
    child.once('close', (code) =>
      code === 0 ? resolve(Buffer.concat(out)) : reject(new Error(`git cat-file ended with ${code}`)),
    );
    child.stdin.end(ids.map((id) => `${id}\n`).join(''));
  });
}

/** The LFS pointers the commits of `tip` without those of `exclude` bring, each once, with a path it has there. */
export async function rangePointers(
  exec: GitExec,
  repoDir: string,
  tip: string,
  exclude: readonly string[],
  signal: AbortSignal,
): Promise<PointerFile[]> {
  const listed = await exec([
    '-C',
    repoDir,
    'rev-list',
    '--objects',
    `--filter=blob:limit=${POINTER_LIMIT}`,
    tip,
    ...(exclude.length ? ['--not', ...exclude] : []),
  ]);
  const paths = new Map<string, string>();
  for (const line of listed.split('\n')) {
    // Commits have no path.
    const m = /^([0-9a-f]{40,64}) (.+)$/.exec(line);
    if (m) paths.set(m[1]!, m[2]!);
  }
  const ids = [...paths.keys()];
  const found = new Map<string, PointerFile>();
  for (let i = 0; i < ids.length; i += CAT_OBJECTS) {
    const types = await catFile(repoDir, '--batch-check', ids.slice(i, i + CAT_OBJECTS), signal);
    const blobs = [...types.toString('latin1').matchAll(/^([0-9a-f]+) blob \d+$/gm)].map((m) => m[1]!);
    if (!blobs.length) continue;
    const data = await catFile(repoDir, '--batch', blobs, signal);
    for (let at = 0; at < data.length;) {
      const eol = data.indexOf(10, at);
      if (eol < 0) break;
      const [id = '', , size] = data.toString('latin1', at, eol).split(' ');
      const end = eol + 1 + Number(size);
      const pointer = lfsPointer(data.subarray(eol + 1, end));
      if (pointer && pointer.size > 0 && !found.has(pointer.oid))
        found.set(pointer.oid, { ...pointer, path: paths.get(id) ?? id, blob: id });
      at = end + 1;
    }
  }
  return [...found.values()];
}

/** The files by name, for a message. */
export const fileNames = (files: readonly PointerFile[]) =>
  files
    .slice(0, 10)
    .map((f) => f.path)
    .join(', ') + (files.length > 10 ? ` and ${files.length - 10} more` : '');

/** The mirror's server takes no LFS files, but the source has the contents of these. */
export class MirrorWithoutLfs extends Error {}

export interface LfsCopy {
  lfs: LfsUpstream;
  source: ResolvedUpstream;
  mirror: ResolvedUpstream;
  signal: AbortSignal;
  log: (line: string) => void;
}

/**
 * The files of `pointers` to copy: those the mirror lacks and the source has. Throws {@link MirrorWithoutLfs} when there
 * are some and the mirror takes none.
 */
export async function planLfsCopy(o: LfsCopy, pointers: readonly PointerFile[]): Promise<PointerFile[]> {
  if (!pointers.length) return [];
  const lacking = async (up: ResolvedUpstream, files: readonly PointerFile[], where: string) => {
    try {
      const missing = await o.lfs.missing(up, files);
      return { files: files.filter((f) => missing.has(f.oid)), takesLfs: true };
    } catch (err) {
      if (err instanceof LfsError && err.unsupported) return { files: [...files], takesLfs: false };
      throw new Error(`${where}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
    }
  };
  const wanted = await lacking(o.mirror, pointers, 'asking the mirror for its Git LFS files');
  if (!wanted.files.length) return [];
  o.signal.throwIfAborted();
  const absent = (await lacking(o.source, wanted.files, 'asking the source for its Git LFS files')).files;
  if (absent.length)
    o.log(
      `warning: the source's Git LFS server lacks the contents of ${fileNames(absent)}: ` +
        'the mirror gets only the pointers',
    );
  const gone = new Set(absent.map((f) => f.oid));
  const copy = wanted.files.filter((f) => !gone.has(f.oid));
  if (copy.length && !wanted.takesLfs)
    throw new MirrorWithoutLfs(
      `the mirror takes no Git LFS files, so it would get only pointers to ${fileNames(copy)}. ` +
        'Turn Git LFS on there, or keep these files out of Git LFS',
    );
  return copy;
}

/** Copies the planned files; the error names the one that could not be. */
export async function copyLfsContents(o: LfsCopy, files: readonly PointerFile[]): Promise<void> {
  if (!files.length) return;
  const bytes = files.reduce((n, f) => n + f.size, 0);
  o.log(`copy ${files.length} Git LFS file(s) to the mirror (${(bytes / 1024 / 1024).toFixed(1)} MiB)`);
  for (const file of files) {
    o.signal.throwIfAborted();
    await copyOne(o, file);
  }
}

const copyOne = (o: LfsCopy, file: PointerFile) =>
  withContents(o, file, async (body) => void (await o.lfs.upload(o.mirror, file, body)));

/** Downloads a file's contents from the source to the new file `dest`; refused when they are not what the pointer names. */
export const fetchLfsFile = (o: LfsCopy, file: PointerFile, dest: string) =>
  withContents(o, file, async (body) => {
    const hash = createHash('sha256');
    const check = new Transform({
      transform(chunk: Buffer, _enc, done) {
        hash.update(chunk);
        done(null, chunk);
      },
    });
    await pipeline(body, check, createWriteStream(dest, { mode: 0o600, flags: 'wx' }));
    if (hash.digest('hex') !== file.oid) throw new Error('the source sent other contents than the pointer names');
  });

/** Hands `use` the contents as the source sends them; an error names the file. */
async function withContents(o: LfsCopy, file: PointerFile, use: (body: Readable) => Promise<void>): Promise<void> {
  try {
    await streamContents(o, file, use);
  } catch (err) {
    throw new Error(`${file.path}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
}

async function streamContents(o: LfsCopy, file: PointerFile, use: (body: Readable) => Promise<void>): Promise<void> {
  const body = await o.lfs.download(o.source, file);
  // Ends the upload too, which stops when its body closes.
  const stop = () => body.destroy();
  o.signal.addEventListener('abort', stop, { once: true });
  try {
    const length = body.headers['content-length'];
    if (body.statusCode !== 200) throw new Error(`the source's Git LFS server answered HTTP ${body.statusCode}`);
    if (length !== undefined && Number(length) !== file.size)
      throw new Error(`the source sent ${length} bytes instead of ${file.size}`);
    if (o.signal.aborted) throw new Error('stopped');
    await use(body);
  } finally {
    o.signal.removeEventListener('abort', stop);
    body.destroy();
  }
}
