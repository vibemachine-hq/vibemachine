/**
 * The upload side of a project's Settings › Files (VM-3075, SPEC §17.46). A few files go up at once, in pieces of
 * 8 MB; the master keeps what arrived, so a lost connection only pauses the upload and a stopped one goes on when the
 * same files are added again. An upload belongs to the page, not to the section: it goes on while the owner looks at
 * other pages, and leaving or reloading the page asks first.
 */
import type { ProjectFileAdd, ProjectFilesAdded, ProjectFileUploadResult } from '@vibem/shared';
import { ApiError, PROJECT_FILES_CHUNK_BYTES, projectFilePathProblem, projectFilesSize } from '@vibem/shared/light';
import { useSyncExternalStore } from 'react';
import { api, errorMessage } from '../../lib/api.js';

/** A picked or dropped file, or an empty folder (`file` null; only a drop shows those). */
export interface PickedEntry {
  path: string;
  file: File | null;
}

/** Entries announced at once. */
const BATCH = 500;
/** Files sent at the same time: small ones would wait for one answer each. */
const PARALLEL = 3;
const RETRY_MS = [1_000, 2_000, 5_000, 10_000];

export interface UploadState {
  status: 'running' | 'stopped' | 'failed' | 'done';
  files: number;
  filesDone: number;
  bytes: number;
  bytesDone: number;
  /** The file being sent. */
  current: string | null;
  /** The master does not answer; the upload tries again by itself. */
  waiting: boolean;
  error: string | null;
}

export interface UploadIo {
  announce(projectId: string, entries: ProjectFileAdd[]): Promise<ProjectFilesAdded>;
  send(
    projectId: string,
    upload: string,
    offset: number,
    piece: Blob,
    onProgress: (bytes: number) => void,
    signal: AbortSignal,
  ): Promise<ProjectFileUploadResult>;
  wait(ms: number, signal: AbortSignal): Promise<void>;
}

/** `PUT …/uploads/:upload` with XMLHttpRequest (fetch has no upload progress). */
const sendPiece: UploadIo['send'] = (projectId, upload, offset, piece, onProgress, signal) =>
  new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason as Error);
    const xhr = new XMLHttpRequest();
    const abort = () => xhr.abort();
    signal.addEventListener('abort', abort);
    xhr.open(
      'PUT',
      `/api/v1/projects/${encodeURIComponent(projectId)}/project-files/uploads/${upload}?offset=${offset}`,
    );
    xhr.withCredentials = true;
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.upload.onprogress = (e) => onProgress(Math.min(e.loaded, piece.size));
    xhr.onloadend = () => signal.removeEventListener('abort', abort);
    xhr.onload = () => {
      let body: { error?: { code?: string; message?: string; details?: unknown } } | null;
      try {
        body = JSON.parse(xhr.responseText) as typeof body;
      } catch {
        body = null;
      }
      if (xhr.status >= 200 && xhr.status < 300 && body) return resolve(body as unknown as ProjectFileUploadResult);
      const e = body?.error;
      reject(
        new ApiError(xhr.status, (e?.code ?? 'internal') as never, e?.message ?? `HTTP ${xhr.status}`, e?.details),
      );
    };
    xhr.onerror = () => reject(new ApiError(0, 'internal' as never, 'the connection was lost'));
    xhr.onabort = () => reject(new DOMException('stopped', 'AbortError'));
    // An empty file still needs its (empty) piece: that completes it.
    xhr.send(piece);
  });

const io: UploadIo = {
  announce: (id, entries) => api.ops.addProjectFiles({ params: { id }, body: { entries } }),
  send: sendPiece,
  wait: (ms, signal) =>
    new Promise((resolve) => {
      const end = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', end);
        resolve();
      };
      const timer = setTimeout(end, ms);
      signal.addEventListener('abort', end);
    }),
};

/** Why these entries cannot be added, before anything is sent; null = they can. */
export function pickProblem(entries: readonly PickedEntry[], limitBytes: number): string | null {
  if (entries.length === 0) return 'There is nothing to add: the folder is empty.';
  for (const e of entries) {
    const problem = projectFilePathProblem(e.path);
    if (problem) return `${e.path}: ${problem}.`;
  }
  const bytes = entries.reduce((s, e) => s + (e.file?.size ?? 0), 0);
  if (bytes > limitBytes)
    return `${projectFilesSize(bytes)} is more than the ${projectFilesSize(limitBytes)} this project's files may take.`;
  return null;
}

/** Tells the same local file again, so an interrupted upload goes on and a finished one is not sent twice. */
const sourceOf = (f: File) => `${f.size}:${f.lastModified}:${f.name}`.slice(0, 200);

/** The connection or the master is down for now, not a refusal. */
const temporary = (err: unknown) =>
  err instanceof ApiError && (err.status === 0 || err.status === 429 || err.status >= 500);

export class ProjectUpload {
  state: UploadState;
  private readonly abort = new AbortController();
  /** Bytes of finished files, and of those on their way. */
  private finished = 0;
  private readonly partly = new Map<string, number>();

  constructor(
    readonly projectId: string,
    readonly entries: readonly PickedEntry[],
    private readonly changed: () => void,
    private readonly by: UploadIo = io,
  ) {
    this.state = {
      status: 'running',
      files: entries.filter((e) => e.file).length,
      filesDone: 0,
      bytes: entries.reduce((s, e) => s + (e.file?.size ?? 0), 0),
      bytesDone: 0,
      current: null,
      waiting: false,
      error: null,
    };
  }

  stop(): void {
    if (this.state.status !== 'running') return;
    this.abort.abort();
    this.set({ status: 'stopped', waiting: false });
  }

  async run(): Promise<void> {
    try {
      for (let i = 0; i < this.entries.length; i += BATCH) await this.batch(this.entries.slice(i, i + BATCH));
      this.set({ status: 'done', current: null });
    } catch (err) {
      if (this.abort.signal.aborted) return;
      this.set({ status: 'failed', waiting: false, error: errorMessage(err) });
      // The files sent beside the refused one stop too.
      this.abort.abort();
    }
  }

  private set(patch: Partial<UploadState>): void {
    // A piece that still ends after Stop changes nothing.
    if (this.state.status !== 'running') return;
    this.state = { ...this.state, ...patch };
    this.changed();
  }

  private async batch(batch: readonly PickedEntry[]): Promise<void> {
    const { results } = await this.patiently(() => this.announce(batch));
    const queue = batch.flatMap((e, n) => (e.file ? [{ path: e.path, file: e.file, r: results[n]! }] : []));
    const work = async () => {
      for (let next = queue.shift(); next; next = queue.shift()) {
        const { path, file, r } = next;
        if (r.state === 'upload') await this.file(path, file, r.upload_id!, r.offset);
        this.partly.delete(path);
        this.finished += file.size;
        this.set({ filesDone: this.state.filesDone + 1 });
        this.sent();
      }
    };
    await Promise.all(Array.from({ length: PARALLEL }, work));
  }

  private sent(path?: string, bytes = 0): void {
    if (path !== undefined) this.partly.set(path, bytes);
    this.set({ bytesDone: this.finished + [...this.partly.values()].reduce((s, n) => s + n, 0) });
  }

  private announce(batch: readonly PickedEntry[]): Promise<ProjectFilesAdded> {
    return this.by.announce(
      this.projectId,
      batch.map(({ path, file }): ProjectFileAdd =>
        file ? { path, size: file.size, source: sourceOf(file) } : { path, type: 'dir' },
      ),
    );
  }

  private async file(path: string, file: File, upload: string, offset: number): Promise<void> {
    this.set({ current: path });
    this.sent(path, offset);
    let at = offset;
    for (let done = false; !done;) {
      const piece = file.slice(at, at + PROJECT_FILES_CHUNK_BYTES);
      // A file that changed or went since it was picked cannot be read any more: a plain sentence, not a lost connection.
      await piece
        .slice(0, 1)
        .arrayBuffer()
        .catch(() => {
          throw new Error(`${path} changed or was removed on this computer since you picked it; add it again.`);
        });
      const answer = await this.patiently(async () => {
        try {
          return await this.by.send(
            this.projectId,
            upload,
            at,
            piece,
            (sent) => this.sent(path, at + sent),
            this.abort.signal,
          );
        } catch (err) {
          // The master has more or less than we think (an answer that got lost): go on from what it has.
          const known = (err instanceof ApiError ? err.details : null) as { reason?: string; offset?: number } | null;
          if (known?.reason === 'offset_mismatch' && typeof known.offset === 'number')
            return { offset: known.offset, done: false };
          // The piece arrived, only its answer was lost: the file is complete and its upload gone.
          if (err instanceof ApiError && err.status === 404) {
            const again = (await this.announce([{ path, file }])).results[0]!;
            if (again.state === 'done') return { offset: file.size, done: true };
            upload = again.upload_id!;
            return { offset: again.offset, done: false };
          }
          throw err;
        }
      });
      at = answer.offset;
      done = answer.done;
      this.sent(path, at);
    }
  }

  /** Repeats `fn` while the master does not answer, until Stop. */
  private async patiently<T>(fn: () => Promise<T>): Promise<T> {
    for (let tries = 0; ; tries++) {
      this.abort.signal.throwIfAborted();
      try {
        const out = await fn();
        this.set({ waiting: false });
        return out;
      } catch (err) {
        if (!temporary(err)) throw err;
        this.set({ waiting: true });
        await this.by.wait(RETRY_MS[Math.min(tries, RETRY_MS.length - 1)]!, this.abort.signal);
      }
    }
  }
}

// ── The page's uploads, one per project ──

const uploads = new Map<string, ProjectUpload>();
const listeners = new Set<() => void>();
const notify = () => {
  const running = [...uploads.values()].some((u) => u.state.status === 'running');
  if (running) window.addEventListener('beforeunload', askFirst);
  else window.removeEventListener('beforeunload', askFirst);
  for (const l of listeners) l();
};
const askFirst = (e: BeforeUnloadEvent) => e.preventDefault();
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};

export function startUpload(projectId: string, entries: readonly PickedEntry[]): void {
  uploads.get(projectId)?.stop();
  const upload = new ProjectUpload(projectId, entries, notify);
  uploads.set(projectId, upload);
  notify();
  void upload.run();
}
export const stopUpload = (projectId: string): void => uploads.get(projectId)?.stop();
/** Goes on with a stopped or failed upload; what the master has is not sent again. */
export const resumeUpload = (projectId: string): void => {
  const u = uploads.get(projectId);
  if (u) startUpload(projectId, u.entries);
};
export const dismissUpload = (projectId: string): void => {
  uploads.delete(projectId);
  notify();
};
export function useUpload(projectId: string): UploadState | null {
  const get = () => uploads.get(projectId)?.state ?? null;
  return useSyncExternalStore(subscribe, get, get);
}

// ── Picking ──

/** The files of an `<input type="file">`, with or without `webkitdirectory`, below `dir`. */
export const pickedFiles = (files: Iterable<File>, dir: string): PickedEntry[] =>
  [...files].map((file) => ({ path: below(dir, file.webkitRelativePath || file.name), file }));

const below = (dir: string, path: string) => (dir === '' ? path : `${dir}/${path}`);

async function walk(entry: FileSystemEntry, path: string, out: PickedEntry[]): Promise<void> {
  if (entry.isFile) {
    const file = await new Promise<File>((resolve, reject) => (entry as FileSystemFileEntry).file(resolve, reject));
    out.push({ path, file });
    return;
  }
  const reader = (entry as FileSystemDirectoryEntry).createReader();
  for (let found = 0; ;) {
    // A reader hands out at most 100 entries per call.
    const batch = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject));
    if (batch.length === 0) {
      if (found === 0) out.push({ path, file: null });
      return;
    }
    found += batch.length;
    for (const e of batch) await walk(e, `${path}/${e.name}`, out);
  }
}

/** Everything dropped, folders with their content. Call it inside the drop event (the browser clears the data). */
export function droppedEntries(data: Pick<DataTransfer, 'items' | 'files'>, dir: string): Promise<PickedEntry[]> {
  const entries = [...data.items].map((i) => i.webkitGetAsEntry?.()).filter((e): e is FileSystemEntry => !!e);
  if (entries.length === 0) return Promise.resolve(pickedFiles(data.files, dir));
  return (async () => {
    const out: PickedEntry[] = [];
    for (const e of entries) await walk(e, below(dir, e.name), out);
    return out;
  })();
}
