/**
 * Project files (SPEC §17.46, task VM-3075), the zod-free part shared with the node and the CLI: large files outside
 * git that belong to a project. The master keeps the original; every run of the project sees them read-only at
 * {@link PROJECT_FILES_PATH}, on any node.
 */

/** Where every run sees the project's files (read-only); also in its env as `VIBEM_FILES`. */
export const PROJECT_FILES_PATH = '/vibem/files';
export const PROJECT_FILES_ENV = 'VIBEM_FILES';
/** First node protocol that mounts project files; a run of a project with files is not placed on an older node. */
export const PROJECT_FILES_PROTOCOL = 51;
/** Entries (files, folders, links) one call may announce. */
export const PROJECT_FILES_BATCH = 2000;
/** Entries one project may hold. */
export const PROJECT_FILES_MAX_ENTRIES = 200_000;
/** Raw bytes the web UI sends per request; an interrupted upload loses at most what is in flight. */
export const PROJECT_FILES_CHUNK_BYTES = 8 * 1024 * 1024;
/** An upload nobody continued for this long is dropped. */
export const PROJECT_FILES_UPLOAD_TTL_MS = 7 * 24 * 3600_000;

export type ProjectFileType = 'file' | 'dir' | 'symlink';

/** One entry of a project's files as the node needs it. */
export interface ProjectFileManifestEntry {
  path: string;
  type: ProjectFileType;
  /** Bytes (0 for folders and links). */
  size: number;
  /** Hex sha256 of the content; null for folders and links. */
  sha256: string | null;
  executable: boolean;
  /** Link target of a symlink. */
  target: string | null;
}

/** Why `path` is no path of a project file, or null: relative, `/`-separated, no `.`/`..`, no control characters. */
export function projectFilePathProblem(path: string): string | null {
  if (path === '') return 'the path is empty';
  if (path.length > 1000) return 'the path is longer than 1000 characters';
  if (path.startsWith('/')) return 'the path must be relative';
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f\\]/.test(path)) return 'the path has a control character or a backslash';
  for (const seg of path.split('/')) {
    if (seg === '' || seg === '.' || seg === '..') return 'the path has an empty, "." or ".." part';
    if (new TextEncoder().encode(seg).length > 255) return 'a name in the path is longer than 255 bytes';
  }
  return null;
}

/**
 * Why a symlink at `path` may not point to `target`, or null. Only links that stay inside the project's files survive
 * a move to another machine, so absolute targets and those that climb out are refused.
 */
export function projectLinkProblem(path: string, target: string): string | null {
  // eslint-disable-next-line no-control-regex
  if (target === '' || target.length > 1000 || /[\u0000-\u001f\u007f]/.test(target))
    return 'the link target is invalid';
  if (target.startsWith('/')) return `the link points to ${target}, an absolute path`;
  const at = path.split('/').slice(0, -1);
  for (const seg of target.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg !== '..') at.push(seg);
    else if (at.pop() === undefined) return `the link points to ${target}, outside the project's files`;
  }
  return null;
}

/** The text whose sha256 names a version of a project's files (entries in any order). */
export function projectFilesCanonical(entries: readonly ProjectFileManifestEntry[]): string {
  return entries
    .map((e) => JSON.stringify([e.path, e.type, e.size, e.sha256, e.executable, e.target]))
    .sort()
    .join('\n');
}

/** `3.1 GB`, `12 MB`, `4 KB` (powers of 1024). */
export function projectFilesSize(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(bytes >= 10 * 1024 ** 2 ? 0 : 1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}
