// Unpacks a CI artifact (`vibem ci artifact get`, VM-3094). The zip comes from outside, so its directory is checked as a
// whole before the first file is written: a path that leaves the target, a damaged zip or files past the limits refuse
// the artifact; links, devices and anything inside a `.git` are left out. Files are created, never overwritten, and only
// below real folders of the target: a link that lies there already is not followed.
import { lstat, mkdir, mkdtemp, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  globToRegExp,
  isDotGit,
  S_IFMT,
  S_IFREG,
  shownPath,
  zipContent,
  zipDirectory,
  zipEntries,
  ZipError,
  type ZipEntry,
} from '@vibem/shared/archive';

/** Files one call writes at most. */
export const MAX_FILES = 20_000;
/** Entries a zip may list at most. */
const MAX_ENTRIES = 200_000;

/** The artifact cannot be unpacked as asked; nothing of it stays in the target. */
export class ArtifactError extends Error {}

export interface UnpackOptions {
  /** Globs of the wanted files (none: all); one without `/` is a file name in any folder. */
  paths?: readonly string[];
  /** Bytes the wanted files may have together. */
  maxBytes: number;
  maxFiles?: number;
}

export interface Unpacked {
  files: { path: string; size: number }[];
  /** Wanted entries left out: links, devices, `.git`. */
  skipped: { path: string; reason: string }[];
  /** Files in the artifact. */
  total: number;
  /** Some of the files in the artifact, for a pattern that matches none. */
  sample: string[];
}

/** Whether a path matches one of the globs. A pattern no RegExp can hold throws. */
export function matcher(globs: readonly string[]): (path: string) => boolean {
  if (!globs.length) return () => true;
  const tests = globs.map((g) => {
    const glob = g.replace(/^\.?\//, '');
    const re = globToRegExp(glob);
    return (path: string) => re.test(glob.includes('/') ? path : path.slice(path.lastIndexOf('/') + 1));
  });
  return (path) => tests.some((t) => t(path));
}

/** The entry's path below the target; one that leaves it or no file system takes refuses the artifact. */
function placed(raw: string): string {
  const parts = raw.split('/').filter((p) => p !== '' && p !== '.');
  if (raw.startsWith('/') || /^[A-Za-z]:/.test(raw) || parts.includes('..')) {
    throw new ArtifactError(`${shownPath(raw)} is outside the target: the artifact was not unpacked`);
  }
  // eslint-disable-next-line no-control-regex
  const bad = /[\u0000-\u001f\u007f]/.test(raw) || raw.length > 4096 || parts.length > 100;
  if (bad || !parts.length || parts.some((p) => Buffer.byteLength(p) > 255)) {
    throw new ArtifactError(`${shownPath(raw)} is not a usable file name: the artifact was not unpacked`);
  }
  return parts.join('/');
}

const mib = (n: number) => `${Math.floor(n / 1048576)} MB`;

/** What is at `path` itself (a link is a link), or null. */
const at = (path: string) =>
  lstat(path).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return null;
    throw err;
  });

/** Creates the folders of `path` below `dest`, each a real folder; notes the ones it made. */
async function folders(dest: string, path: string, known: Set<string>, made: string[]): Promise<void> {
  const parts = path.split('/').slice(0, -1);
  for (let i = 1; i <= parts.length; i++) {
    const rel = parts.slice(0, i).join('/');
    if (known.has(rel)) continue;
    const dir = join(dest, rel);
    const there = await at(dir);
    if (!there) {
      await mkdir(dir);
      made.push(dir);
    } else if (!there.isDirectory()) {
      throw new ArtifactError(`${dir} is not a folder: give -o a new or empty folder`);
    }
    known.add(rel);
  }
}

/** Unpacks the wanted files of the zip `file` below `dest`. */
export async function unpackArtifact(file: string, dest: string, opts: UnpackOptions): Promise<Unpacked> {
  const wanted = matcher(opts.paths ?? []);
  const maxFiles = opts.maxFiles ?? MAX_FILES;
  const out: Unpacked = { files: [], skipped: [], total: 0, sample: [] };
  const fh = await open(file, 'r');
  const made: string[] = [];
  const written: string[] = [];
  try {
    const fileSize = (await fh.stat()).size;
    const directory = await zipDirectory(fh, fileSize);
    const plan = new Map<string, ZipEntry>();
    let seen = 0;
    let bytes = 0;
    for (const e of zipEntries(directory.data)) {
      if (++seen > MAX_ENTRIES) throw new ArtifactError(`the artifact has more than ${MAX_ENTRIES} entries`);
      const path = placed(e.name);
      if (e.name.endsWith('/')) continue;
      out.total++;
      if (out.sample.length < 20) out.sample.push(path);
      if (!wanted(path)) continue;
      const type = e.mode & S_IFMT;
      if (type !== 0 && type !== S_IFREG) {
        out.skipped.push({ path, reason: 'not a regular file' });
        continue;
      }
      if (path.split('/').some(isDotGit)) {
        out.skipped.push({ path, reason: 'inside a .git' });
        continue;
      }
      if (e.flags & 1) throw new ArtifactError(`${shownPath(path)} is encrypted`);
      if (e.method !== 0 && e.method !== 8) {
        throw new ArtifactError(`${shownPath(path)} uses a compression vibem cannot read`);
      }
      if (plan.has(path)) throw new ZipError(`${shownPath(path)} is in it twice`);
      plan.set(path, e);
      bytes += e.size;
      if (plan.size > maxFiles) {
        throw new ArtifactError(`more than ${maxFiles} files match: pick fewer with --path <glob>`);
      }
      if (bytes > opts.maxBytes) {
        throw new ArtifactError(
          `the files have more than ${mib(opts.maxBytes)} unpacked: pick fewer with --path <glob> or raise --max-mb`,
        );
      }
    }
    if (seen !== directory.entries) throw new ZipError('its directory is incomplete');
    if (!plan.size) return out;

    const top = await mkdir(dest, { recursive: true });
    if (top) made.push(top);
    for (const path of plan.keys()) {
      if (await at(join(dest, path)).catch(() => null)) {
        throw new ArtifactError(`${join(dest, path)} exists: give -o a new or empty folder`);
      }
    }
    const known = new Set<string>();
    for (const [path, e] of plan) {
      await folders(dest, path, known, made);
      const target = join(dest, path);
      // `wx` neither follows a link nor overwrites.
      const to = await open(target, 'wx', 0o644);
      written.push(target);
      try {
        // Never more than the size the directory names, which the limit above counted.
        for await (const chunk of zipContent(file, fh, fileSize, e)) await to.appendFile(chunk);
      } finally {
        await to.close();
      }
      out.files.push({ path, size: e.size });
    }
    return out;
  } catch (err) {
    for (const f of written) await rm(f, { force: true });
    for (const d of made.reverse()) await rm(d, { recursive: true, force: true });
    const code = (err as { code?: unknown }).code;
    if (err instanceof ZipError || (typeof code === 'string' && /^(?:Z_|ERR_)/.test(code))) {
      throw new ArtifactError(
        `the artifact is no readable zip: ${err instanceof ZipError ? err.message : 'its compressed data is damaged'}`,
      );
    }
    throw err;
  } finally {
    await fh.close();
  }
}

/** Saves `body` in a temporary folder of its own, unpacks it below `dest` and removes the zip again. */
export async function saveArtifact(
  body: ReadableStream<Uint8Array> | null,
  dest: string,
  opts: UnpackOptions,
): Promise<Unpacked> {
  const tmp = await mkdtemp(join(tmpdir(), 'vibem-ci-artifact-'));
  try {
    const file = join(tmp, 'artifact.zip');
    const to = await open(file, 'wx', 0o600);
    try {
      const reader = body?.getReader();
      while (reader) {
        const { done, value } = await reader.read();
        if (done) break;
        await to.appendFile(value);
      }
    } finally {
      await to.close();
    }
    return await unpackArtifact(file, dest, opts);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}
