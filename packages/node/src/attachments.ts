/**
 * Message attachments in the session workspace (task 537): the master hands every attachment of an owner message with
 * its workspace path `attachments/<YYYY-MM-DD>/<name>`; the node saves it there (git-excluded by the workspace's
 * `.git/info/exclude`, so it is committed only when the agent adds it on purpose) and turns the images into the
 * adapter's image input.
 *
 * The workspace belongs to the run: its `attachments` directories may have been replaced by symlinks. Directories are
 * checked with `lstat` and `realpath` to stay inside the workspace, and files are created with `O_EXCL | O_NOFOLLOW`,
 * so an existing file or a symlink in its place is never followed or overwritten.
 *
 * A large file (task VM-2106, protocol 49) comes without `data`: it is streamed from the master (`fetch`) chunk by
 * chunk into the file, never held whole; a broken stream removes the partial file.
 */
import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import type { AgentImage, NodeAttachment } from '@vibem/shared';
import { ATTACHMENT_PATH } from '@vibem/shared/node';

export interface SavedAttachments {
  /** Images for the adapter (absolute paths in the workspace, valid inside the run's runtime too). */
  images: AgentImage[];
  /** Workspace paths that were written. */
  saved: string[];
  /** Attachments that could not be saved (the message tells the agent). */
  failed: { path: string; error: string }[];
}

/** Streams a large attachment's content from the master (`attachment.fetch`). */
export type AttachmentFetch = (artifactId: string) => AsyncIterable<Uint8Array>;

/** Saves `attachments` into the workspace `wsDir`; never throws for a single attachment. */
export async function saveAttachments(
  wsDir: string,
  attachments: readonly NodeAttachment[],
  fetch?: AttachmentFetch,
): Promise<SavedAttachments> {
  const out: SavedAttachments = { images: [], saved: [], failed: [] };
  if (attachments.length === 0) return out;
  const root = await realpath(wsDir);
  for (const a of attachments) {
    try {
      if (!ATTACHMENT_PATH.test(a.path)) throw new Error('not an attachments/<date>/<name> path');
      const [top, date, name] = a.path.split('/') as [string, string, string];
      const dir = await ensureDir(root, [top, date]);
      const file = join(dir, name);
      if (a.data === undefined) {
        if (!a.artifact_id) throw new Error('the attachment has neither content nor a stored file');
        if (!fetch) throw new Error('this node cannot fetch large attachments from the master');
        const artifactId = a.artifact_id;
        await saveStreamed(file, a.size, () => fetch(artifactId));
        out.saved.push(a.path);
        continue;
      }
      const bytes = Buffer.from(a.data, 'base64');
      const fh = await open(
        file,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        0o644,
      ).catch(async (err: NodeJS.ErrnoException) => {
        // The same message again (a resume after a refused live message): the file is already there.
        if (err.code === 'EEXIST' && (await sameContent(file, bytes))) return null;
        throw err;
      });
      if (fh) {
        try {
          await fh.writeFile(bytes);
        } finally {
          await fh.close();
        }
      }
      out.saved.push(a.path);
      if (a.kind === 'image') out.images.push({ mediaType: a.mime, data: a.data, path: join(wsDir, a.path) });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      const error = code === 'EEXIST' ? 'a file of that name already exists' : (err as Error).message;
      out.failed.push({ path: a.path, error });
      // An image that could not be saved still reaches Claude as content; Codex needs the file.
      if (a.kind === 'image' && a.data !== undefined) out.images.push({ mediaType: a.mime, data: a.data, path: '' });
    }
  }
  return out;
}

/**
 * Writes the streamed content into a new `file` (O_EXCL, no symlink). An existing regular file of the expected size is
 * the same message again (a resume); a failed stream removes what it wrote.
 */
async function saveStreamed(
  file: string,
  size: number | undefined,
  data: () => AsyncIterable<Uint8Array>,
): Promise<void> {
  const fh = await open(
    file,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o644,
  ).catch(async (err: NodeJS.ErrnoException) => {
    if (err.code === 'EEXIST' && size !== undefined && (await sameSize(file, size))) return null;
    throw err;
  });
  if (!fh) return;
  let written = 0;
  try {
    for await (const chunk of data()) {
      // Not write(): on a disk running full it may take only a part of the chunk and report no error (VM-2442).
      await fh.appendFile(chunk);
      written += chunk.length;
    }
    if (size !== undefined && written !== size) throw new Error(`got ${written} of ${size} bytes`);
  } catch (err) {
    await fh.close().catch(() => undefined);
    await unlink(file).catch(() => undefined);
    throw err;
  }
  await fh.close();
}

/** A regular file (no symlink) at `file` of `size` bytes. */
async function sameSize(file: string, size: number): Promise<boolean> {
  const st = await lstat(file).catch(() => null);
  return !!st && st.isFile() && st.size === size;
}

/** Creates `root/<parts…>` one level at a time, refusing anything that is not a real directory inside `root`. */
async function ensureDir(root: string, parts: readonly string[]): Promise<string> {
  let dir = root;
  for (const part of parts) {
    dir = join(dir, part);
    const st = await lstat(dir).catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return null;
      throw err;
    });
    if (!st)
      await mkdir(dir, { mode: 0o755 }).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== 'EEXIST') throw err;
      });
    const now = await lstat(dir);
    if (!now.isDirectory() || now.isSymbolicLink()) throw new Error(`${part} in the workspace is not a directory`);
    if ((await realpath(dir)) !== dir) throw new Error(`${part} in the workspace points outside it`);
  }
  return dir;
}

/** A regular file (no symlink) at `file` holding exactly `bytes`. */
async function sameContent(file: string, bytes: Buffer): Promise<boolean> {
  const fh = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => null);
  if (!fh) return false;
  try {
    const st = await fh.stat();
    if (!st.isFile() || st.size !== bytes.length) return false;
    return (await fh.readFile()).equals(bytes);
  } finally {
    await fh.close();
  }
}

/** What the agent reads about a message's attachments that could not be saved. */
export function failedNote(failed: SavedAttachments['failed']): string {
  if (failed.length === 0) return '';
  return `\n\n(Not saved in the workspace: ${failed.map((f) => `${f.path} — ${f.error}`).join('; ')})`;
}
