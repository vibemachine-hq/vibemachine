/**
 * Files a script gets with `script.run.files` (protocol 52, VM-3142: the input builds of a pipeline step). They lie next
 * to the checkout, never in it, one directory per content: `<dir>/<sha256>/<name>`. The container mounts `dir`
 * read-only at the same path, so what is there was written and checked by the node, and the later steps of a shared
 * workspace use it again.
 *
 * And the file a script leaves for the master with `script.run.collect` (VM-3148): {@link collectScriptFile}.
 */
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath, rename, rm } from 'node:fs/promises';
import { dirname, basename, join, sep } from 'node:path';
import type { RuntimeMount, ScriptFile } from '@vibem/shared';
import { ARTIFACT_MAX_BYTES, attachmentFileName } from '@vibem/shared/node';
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

/** Sends a file to the master (`NodeAgent.masterPost`). */
export type MasterPost = (
  path: string,
  body: AsyncIterable<Uint8Array>,
  opts: { size: number; mime: string; signal?: AbortSignal },
) => Promise<{ status: number; body: string }>;

/**
 * Uploads the one file of the checkout `root` that matches `pattern` as an artifact of script `id`. The script wrote the
 * checkout, so nothing in it is trusted: links are not followed out of it and only a regular file is read. Throws with
 * the reason when no or more than one file matches, it is too large, or the master refuses it.
 */
export async function collectScriptFile(
  root: string,
  pattern: string,
  id: string,
  post: MasterPost | undefined,
  signal: AbortSignal,
): Promise<void> {
  if (!post) throw new Error('this node cannot send files to the master');
  const top = await realpath(root);
  const dir = await realpath(join(top, dirname(pattern))).catch(() => null);
  if (dir === null) throw new Error(`no file matches ${pattern}`);
  if (dir !== top && !dir.startsWith(top + sep)) throw new Error(`${pattern} is outside the checkout`);
  const parts = basename(pattern).split('*');
  const names = (await readdir(dir, { withFileTypes: true }))
    .filter((e) => e.isFile() && matches(e.name, parts))
    .map((e) => e.name)
    .sort();
  const [name] = names;
  if (name === undefined) throw new Error(`no file matches ${pattern}`);
  if (names.length > 1) {
    const some = names.slice(0, 3).join(', ');
    throw new Error(`${names.length} files match ${pattern} (${some}${names.length > 3 ? ', …' : ''}): name one`);
  }
  // The listing said regular file; a link or a pipe put there since is refused here, not followed or waited for.
  const fh = await open(join(dir, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = await fh.stat();
    if (!st.isFile()) throw new Error(`${name} is not a regular file`);
    if (st.size > ARTIFACT_MAX_BYTES) {
      throw new Error(`${name} has ${st.size} bytes, an artifact at most ${ARTIFACT_MAX_BYTES}`);
    }
    const query = new URLSearchParams({ name: attachmentFileName(name), kind: 'build' });
    // Exactly the announced size, also when something still writes to the file.
    const body = st.size
      ? fh.createReadStream({ start: 0, end: st.size - 1, autoClose: false })
      : (async function* (): AsyncGenerator<Uint8Array> {})();
    const res = await post(`/runs/${id}/artifacts?${query.toString()}`, body, {
      size: st.size,
      mime: 'application/octet-stream',
      signal,
    });
    if (res.status !== 201) throw new Error(`the master refused ${name}: ${reason(res)}`);
  } finally {
    await fh.close().catch(() => undefined);
  }
}

/** Whether `name` is the texts of `parts` in order with anything between them (the pattern split at its `*`). */
function matches(name: string, parts: readonly string[]): boolean {
  if (parts.length === 1) return name === parts[0];
  const first = parts[0]!;
  const last = parts.at(-1)!;
  if (name.length < first.length + last.length || !name.startsWith(first) || !name.endsWith(last)) return false;
  const end = name.length - last.length;
  let at = first.length;
  for (const part of parts.slice(1, -1)) {
    const found = name.indexOf(part, at);
    if (found < 0 || found + part.length > end) return false;
    at = found + part.length;
  }
  return true;
}

function reason({ status, body }: { status: number; body: string }): string {
  try {
    const message = (JSON.parse(body) as { error?: { message?: unknown } }).error?.message;
    if (typeof message === 'string') return message;
  } catch {
    // Not the API's own answer (a proxy's page).
  }
  return `HTTP ${status}`;
}
