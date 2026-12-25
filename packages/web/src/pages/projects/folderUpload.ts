/**
 * The upload side of Projects › New › Import a folder (VM-2834; API: VM-2833, SPEC §17.34). The master takes one
 * archive, so a folder picked or dropped in the browser is packed into a `.tar.gz` here first. `.git` is never packed:
 * the folder's own is dropped, a nested one becomes an empty marker, so the master still sees (and leaves out) the
 * nested repository. The master makes every other decision; nothing is filtered here.
 */
import type { FolderImportResult } from '@vibem/shared';
import { IMPORT_ARCHIVE_MAX_BYTES, IMPORT_MAX_ENTRIES, IMPORT_UNPACKED_MAX_BYTES } from '@vibem/shared/light';
import { formatSize } from '../../ui/attachmentsModel.js';
import { capitalFirst } from '../../lib/capitalFirst.js';

/** A file of a folder, its path starting with the folder's name. */
export interface FolderFile {
  path: string;
  file: Blob;
}

export const isArchive = (name: string) => /\.(?:zip|tgz|tar\.gz)$/i.test(name);
/** `TV Tweaks.tar.gz` → `TV Tweaks`: the name offered when the archive holds no single folder. */
export const archiveTitle = (name: string) => name.replace(/\.(?:zip|tgz|tar\.gz)$/i, '');

/** Why this archive cannot be uploaded, before sending it. */
export function archiveProblem(file: { name: string; size: number }): string | null {
  if (!isArchive(file.name)) return `${file.name} is not a .zip or .tar.gz file.`;
  if (file.size === 0) return `${file.name} is empty.`;
  if (file.size > IMPORT_ARCHIVE_MAX_BYTES) {
    return `${file.name} is ${formatSize(file.size)}, over the ${formatSize(IMPORT_ARCHIVE_MAX_BYTES)} limit. Leave out build output and dependencies.`;
  }
  return null;
}

/** The files to pack: without the content of any `.git`. */
export function withoutGit(files: readonly FolderFile[]): FolderFile[] {
  const out: FolderFile[] = [];
  const nested = new Set<string>();
  for (const f of files) {
    const parts = f.path.split('/');
    const git = parts.indexOf('.git');
    if (git === -1) out.push(f);
    else if (git > 1) nested.add(parts.slice(0, git + 1).join('/'));
  }
  for (const path of nested) out.push({ path, file: new Blob([]) });
  return out;
}

const BLOCK = 512;
const utf8 = new TextEncoder();

function header(name: Uint8Array, type: '0' | 'x', size: number, mode: number): Uint8Array {
  const h = new Uint8Array(BLOCK);
  const put = (text: string, at: number) => h.set(utf8.encode(text), at);
  h.set(name.subarray(0, 100), 0);
  put(`${mode.toString(8).padStart(7, '0')}\0`, 100);
  put(`${size.toString(8).padStart(11, '0')}\0`, 124);
  put('        ', 148);
  put(type, 156);
  put('ustar\x0000', 257);
  put(
    `${h
      .reduce((n, b) => n + b, 0)
      .toString(8)
      .padStart(6, '0')}\0 `,
    148,
  );
  return h;
}

const padding = (size: number) => new Uint8Array((BLOCK - (size % BLOCK)) % BLOCK);

/** A pax record with the full path (`<length> path=<path>\n`), for names over the 100 bytes of a tar header. */
function paxPath(path: string): Uint8Array {
  const rest = utf8.encode(` path=${path}\n`).length;
  let length = rest;
  while (String(length).length + rest !== length) length = String(length).length + rest;
  return utf8.encode(`${length} path=${path}\n`);
}

async function* tar(files: readonly FolderFile[], signal?: AbortSignal): AsyncGenerator<Uint8Array> {
  for (const { path, file } of files) {
    signal?.throwIfAborted();
    const name = utf8.encode(path);
    if (name.length > 100) {
      const pax = paxPath(path);
      yield header(utf8.encode('pax'), 'x', pax.length, 0o644);
      yield pax;
      yield padding(pax.length);
    }
    // Browsers tell nothing about the executable flag: a file that starts with `#!` gets it.
    const start = new Uint8Array(await file.slice(0, 2).arrayBuffer());
    yield header(name, '0', file.size, start[0] === 0x23 && start[1] === 0x21 ? 0o755 : 0o644);
    const reader = file.stream().getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      signal?.throwIfAborted();
      yield value;
    }
    yield padding(file.size);
  }
  yield new Uint8Array(2 * BLOCK);
}

/** Packs a folder's files into a `.tar.gz`. */
export async function packFolder(picked: readonly FolderFile[], signal?: AbortSignal): Promise<Blob> {
  const files = withoutGit(picked);
  if (files.length === 0) throw new Error('The folder has no files.');
  const size = files.reduce((n, f) => n + f.file.size, 0);
  if (size > IMPORT_UNPACKED_MAX_BYTES || files.length > IMPORT_MAX_ENTRIES) {
    throw new Error(
      `The folder has ${files.length} files (${formatSize(size)}), over the limit of ${IMPORT_MAX_ENTRIES} files or ` +
        `${formatSize(IMPORT_UNPACKED_MAX_BYTES)}. Leave out build output and dependencies.`,
    );
  }
  const chunks = tar(files, signal);
  const stream = new ReadableStream<BufferSource>({
    async pull(controller) {
      const next = await chunks.next();
      if (next.done) controller.close();
      else controller.enqueue(next.value as BufferSource);
    },
  });
  const packed = await new Response(stream.pipeThrough(new CompressionStream('gzip'))).blob();
  signal?.throwIfAborted();
  if (packed.size > IMPORT_ARCHIVE_MAX_BYTES) {
    throw new Error(
      `The packed folder is ${formatSize(packed.size)}, over the ${formatSize(IMPORT_ARCHIVE_MAX_BYTES)} limit. Leave out build output and dependencies.`,
    );
  }
  return packed;
}

/** The files of `<input webkitdirectory>`. */
export const pickedFolder = (files: Iterable<File>): FolderFile[] =>
  [...files].map((file) => ({ path: file.webkitRelativePath || file.name, file }));

async function walk(entry: FileSystemEntry, path: string, out: FolderFile[]): Promise<void> {
  if (entry.isFile) {
    const file = await new Promise<File>((resolve, reject) => (entry as FileSystemFileEntry).file(resolve, reject));
    out.push({ path, file });
    return;
  }
  if (entry.name === '.git') {
    out.push({ path, file: new Blob([]) });
    return;
  }
  const reader = (entry as FileSystemDirectoryEntry).createReader();
  for (;;) {
    // A reader hands out at most 100 entries per call.
    const batch = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject));
    if (batch.length === 0) return;
    for (const e of batch) await walk(e, `${path}/${e.name}`, out);
  }
}

/** What was dropped: one archive file or one folder. Call it inside the drop event (the browser clears the data). */
export function dropped(
  data: Pick<DataTransfer, 'items' | 'files'>,
): { file: File } | { name: string; files: () => Promise<FolderFile[]> } | { problem: string } {
  const entries = [...data.items].map((i) => i.webkitGetAsEntry?.()).filter((e): e is FileSystemEntry => !!e);
  if (Math.max(entries.length, data.files.length) > 1) return { problem: 'Drop one archive or one folder.' };
  const entry = entries[0];
  if (entry?.isDirectory) {
    return {
      name: entry.name,
      files: async () => {
        const out: FolderFile[] = [];
        await walk(entry, entry.name, out);
        return out;
      },
    };
  }
  const file = data.files[0];
  return file ? { file } : { problem: 'Drop a .zip or .tar.gz file, or a folder.' };
}

export interface FolderImportRequest {
  name?: string;
  max_file_mb?: number;
  dry_run?: boolean;
}

/** `POST /projects/import-folder` with XMLHttpRequest (fetch has no upload progress); `signal` cancels the upload. */
export function sendFolder(
  archive: Blob,
  request: FolderImportRequest,
  opts: { onProgress: (fraction: number) => void; signal: AbortSignal },
): Promise<FolderImportResult> {
  return new Promise((resolve, reject) => {
    if (opts.signal.aborted) return reject(opts.signal.reason as Error);
    const query = new URLSearchParams(Object.entries(request).map(([k, v]) => [k, String(v)]));
    const xhr = new XMLHttpRequest();
    const abort = () => xhr.abort();
    opts.signal.addEventListener('abort', abort);
    xhr.open('POST', `/api/v1/projects/import-folder?${query.toString()}`);
    xhr.withCredentials = true;
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable && e.total > 0) opts.onProgress(e.loaded / e.total);
    };
    xhr.upload.onload = () => opts.onProgress(1);
    xhr.onloadend = () => opts.signal.removeEventListener('abort', abort);
    xhr.onload = () => {
      let body: (FolderImportResult & { error?: { message?: string } }) | null;
      try {
        body = JSON.parse(xhr.responseText) as FolderImportResult;
      } catch {
        body = null;
      }
      if (xhr.status >= 200 && xhr.status < 300 && body) resolve(body);
      else reject(new Error(refusal(xhr.status, body?.error?.message)));
    };
    xhr.onerror = () => reject(new Error('The upload failed: the connection to the master was lost.'));
    xhr.onabort = () => reject(new DOMException('cancelled', 'AbortError'));
    xhr.send(archive);
  });
}

/** The master's words as a sentence, or what the status means. */
export function refusal(status: number, message?: string): string {
  if (!message) return `The import failed (HTTP ${status}).`;
  return `${capitalFirst(message).replace(/\.$/, '')}.`;
}
