/**
 * Files a script gets with `script.run.files` (protocol 52, VM-3142: the input builds of a pipeline step). They lie next
 * to the checkout, never in it, one directory per content: `<dir>/<sha256>/<name>`. The container mounts `dir`
 * read-only at the same path, so what is there was written and checked by the node, and the later steps of a shared
 * workspace use it again.
 */
import { createHash } from 'node:crypto';
import { lstat, mkdir, open, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { RuntimeMount, ScriptFile } from '@vibem/shared';
import type { AttachmentFetch } from './attachments.js';

/** Fetches what is missing; the env variables with the paths, and the mount. Throws when a file is not as announced. */
export async function fetchScriptFiles(
  dir: string,
  files: readonly ScriptFile[],
  fetch: AttachmentFetch | undefined,
): Promise<{ env: Record<string, string>; mounts: RuntimeMount[] }> {
  if (!fetch) throw new Error('this node cannot fetch files from the master');
  const env: Record<string, string> = {};
  for (const file of files) {
    const path = join(dir, file.sha256, file.name);
    if (!(await lstat(path).catch(() => null))) await download(path, file, fetch);
    env[file.env] = path;
  }
  return { env, mounts: [{ source: dir, target: dir, readonly: true }] };
}

/** Streams to a partial file and renames it once size and sha256 are right: a file at `path` is always whole. */
async function download(path: string, file: ScriptFile, fetch: AttachmentFetch): Promise<void> {
  await mkdir(join(path, '..'), { recursive: true, mode: 0o755 });
  const partial = `${path}.partial`;
  await rm(partial, { force: true });
  const hash = createHash('sha256');
  let size = 0;
  const fh = await open(partial, 'wx', 0o644);
  try {
    try {
      for await (const chunk of fetch(file.artifact_id)) {
        size += chunk.length;
        if (size > file.size) break;
        hash.update(chunk);
        // Not write(): on a disk running full it may take only a part of the chunk and report no error (VM-2442).
        await fh.appendFile(chunk);
      }
    } finally {
      await fh.close();
    }
    if (size !== file.size || hash.digest('hex') !== file.sha256) {
      throw new Error(`${file.name} is not the recorded file (its size or sha256 differs)`);
    }
    await rename(partial, path);
  } catch (err) {
    await rm(partial, { force: true });
    throw err;
  }
}
