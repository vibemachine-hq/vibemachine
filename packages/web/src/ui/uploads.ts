/**
 * Uploads of large attachments, kept outside the composers (VM-2635): leaving the page does not stop one, and the
 * composer that shows the draft again finds its progress, its result or its failure here. A reload of the app does stop
 * an upload; then nothing is known here and the composer says that the file was not uploaded.
 */
import type { AttachmentDraft, UploadResult } from './attachmentsModel.js';

type Upload =
  | { state: 'running'; fraction: number; abort: AbortController }
  | { state: 'done'; result: UploadResult }
  | { state: 'failed'; message: string };

const uploads = new Map<string, Upload>();
const listeners = new Set<() => void>();
let version = 0;

function set(id: string, upload: Upload): void {
  uploads.set(id, upload);
  version++;
  for (const l of listeners) l();
}

/** For `useSyncExternalStore`: changes with every progress, result and failure. */
export const uploadsVersion = (): number => version;
export function subscribeUploads(cb: () => void): () => void {
  listeners.add(cb);
  return () => void listeners.delete(cb);
}

/** Follows the upload of draft `id`; settles with it (null: failed or cancelled) and never rejects. */
export async function trackUpload(
  id: string,
  start: (onProgress: (fraction: number) => void, signal: AbortSignal) => Promise<UploadResult>,
): Promise<UploadResult | null> {
  const abort = new AbortController();
  set(id, { state: 'running', fraction: 0, abort });
  try {
    const result = await start((fraction) => {
      if (uploads.get(id)?.state === 'running') set(id, { state: 'running', fraction, abort });
    }, abort.signal);
    if (abort.signal.aborted) return null;
    set(id, { state: 'done', result });
    return result;
  } catch (err) {
    if (abort.signal.aborted) return null;
    set(id, { state: 'failed', message: err instanceof Error ? err.message : String(err) });
    return null;
  }
}

/** The file was removed from its message (VM-2636): its upload stops, and nothing is said about it any more. */
export function cancelUpload(id: string): void {
  const upload = uploads.get(id);
  uploads.delete(id);
  if (upload?.state === 'running') upload.abort.abort();
}

/** A large file without its upload yet. */
export const uploading = (d: AttachmentDraft): boolean => d.progress !== undefined && d.upload_id === undefined;

/** The draft of a finished upload. */
export const uploadedDraft = (d: AttachmentDraft, res: UploadResult): AttachmentDraft => ({
  ...d,
  upload_id: res.id,
  size: res.size,
  progress: undefined,
});

/** The drafts with what their uploads have become (the same array when nothing changed), and why failed ones left. */
export function applyUploads(drafts: AttachmentDraft[]): { drafts: AttachmentDraft[]; failed: string[] } {
  const failed: string[] = [];
  let changed = false;
  const next = drafts.flatMap((d) => {
    const u = uploading(d) ? uploads.get(d.id) : undefined;
    if (!u || (u.state === 'running' && u.fraction === d.progress)) return [d];
    changed = true;
    if (u.state === 'running') return [{ ...d, progress: u.fraction }];
    if (u.state === 'done') return [uploadedDraft(d, u.result)];
    failed.push(u.message);
    return [];
  });
  return { drafts: changed ? next : drafts, failed };
}

/** Stored drafts that can be shown again, and a message about the files whose upload a reload cut off. */
export function restoreDrafts(saved: readonly AttachmentDraft[]): { drafts: AttachmentDraft[]; lost: string | null } {
  const alive = (d: AttachmentDraft) => d.data !== undefined || d.upload_id !== undefined || uploads.has(d.id);
  const names = saved.filter((d) => !alive(d)).map((d) => d.name);
  const lost =
    names.length === 0
      ? null
      : names.length === 1
        ? `${names[0]} was not uploaded: the page was closed or reloaded before the upload finished. Attach it again.`
        : `${names.join(', ')} were not uploaded: the page was closed or reloaded before the uploads finished. Attach them again.`;
  return { drafts: saved.filter(alive), lost };
}
