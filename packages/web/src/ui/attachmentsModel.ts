/**
 * Composer attachments (task 537): images and files the owner pastes (Ctrl+V, screenshots), drops or picks (file
 * picker; on a phone the camera/gallery picker). Images of the configured types are downscaled in the browser to
 * `attachments.image_max_px` on their long side and re-encoded until they fit `attachments.image_max_mb` (GIFs within
 * the limits stay as they are, keeping their animation); other files are checked against `file_max_mb`. Images and
 * small files travel as base64 with the message (`attachments` of the message routes); larger files (over
 * `UPLOAD_ABOVE_BYTES`, task VM-2106) are uploaded at once with progress (`POST /api/v1/uploads`, streamed to disk on
 * the master) and the message names them by `upload_id`.
 */
import type { MessageAttachment } from '@vibem/shared';

export interface AttachmentLimits {
  max_files: number;
  image_types: readonly string[];
  image_max_px: number;
  image_max_mb: number;
  file_max_mb: number;
  total_max_mb: number;
}

/** The defaults of config `attachments` (SPEC §5), used until the effective config loaded. */
export const DEFAULT_ATTACHMENT_LIMITS: AttachmentLimits = {
  max_files: 10,
  image_types: ['image/png', 'image/jpeg', 'image/gif', 'image/webp'],
  image_max_px: 2000,
  image_max_mb: 5,
  file_max_mb: 10,
  total_max_mb: 20,
};

/** A prepared attachment in a composer, shown as a thumbnail or chip until the message is sent. */
export interface AttachmentDraft {
  id: string;
  name: string;
  mime: string;
  kind: 'image' | 'file';
  /** Bytes after downscaling. */
  size: number;
  /** base64 (images and small files). */
  data?: string;
  /** The staged upload a large file became (task VM-2106). */
  upload_id?: string;
  /** Upload progress 0…1 while a large file is uploading (no `upload_id` yet). */
  progress?: number;
  /** `data:` URL for an image thumbnail. */
  preview?: string;
  /** What the browser did to it, e.g. `downscaled from 4032×3024`. */
  note?: string;
}

const MB = 1024 * 1024;
/** Files above this go up as uploads with progress instead of base64 in the message (task VM-2106). */
export const UPLOAD_ABOVE_BYTES = 2 * MB;

/** `0 B`, `512 B`, `12 KB`, `1.4 MB`. */
export function formatSize(bytes: number): string {
  if (bytes >= MB) return `${(bytes / MB).toFixed(1)} MB`;
  if (bytes < 1024) return `${bytes} B`;
  return `${Math.round(bytes / 1024)} KB`;
}

/** Size of the target box for an image: the long side at most `max`, aspect kept; null = no resize needed. */
export function fitWithin(width: number, height: number, max: number): { width: number; height: number } | null {
  const long = Math.max(width, height);
  if (long <= max) return null;
  const scale = max / long;
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

/** A name for a pasted image without a useful one (`image.png` from the clipboard): `pasted-2026-11-29-153012.png`. */
export function pastedName(mime: string, now = new Date()): string {
  const ext = mime === 'image/jpeg' ? 'jpg' : (mime.split('/')[1] ?? 'png').replace(/[^a-z0-9]/g, '');
  const p = (n: number) => String(n).padStart(2, '0');
  return `pasted-${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}.${ext}`;
}

/** Why a set of drafts cannot go with a message (count/total over the limits), or null. */
export function draftsProblem(drafts: readonly AttachmentDraft[], limits: AttachmentLimits): string | null {
  if (drafts.length > limits.max_files) return `At most ${limits.max_files} attachments per message.`;
  const total = drafts.reduce((n, d) => n + d.size, 0);
  if (total > limits.total_max_mb * MB) {
    return `The attachments are ${formatSize(total)} together, over the ${limits.total_max_mb} MB limit of a message — remove some.`;
  }
  return null;
}

/** The drafts as the API's `attachments` (inline data or the upload). */
export function toPayload(drafts: readonly AttachmentDraft[]): MessageAttachment[] {
  return drafts.map((d) =>
    d.upload_id
      ? { name: d.name, mime: d.mime, upload_id: d.upload_id }
      : { name: d.name, mime: d.mime, data: d.data ?? '' },
  );
}

/** What the master answers to an upload. */
export interface UploadResult {
  id: string;
  size: number;
}

/** Uploads a file with progress (0…1) until `signal` aborts; rejects with the master's message. Swappable for tests. */
export type Uploader = (
  file: Blob,
  name: string,
  onProgress: (fraction: number) => void,
  signal: AbortSignal,
) => Promise<UploadResult>;

/** `POST /api/v1/uploads` with XMLHttpRequest (fetch has no upload progress); the body is streamed by the browser. */
export const xhrUpload: Uploader = (file, name, onProgress, signal) =>
  new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `/api/v1/uploads?name=${encodeURIComponent(name)}`);
    xhr.withCredentials = true;
    xhr.setRequestHeader('Content-Type', file.type || 'application/octet-stream');
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable && e.total > 0) onProgress(e.loaded / e.total);
    };
    xhr.onload = () => {
      type Body = { id?: string; size?: number; error?: { message?: string } } | null;
      let body: Body;
      try {
        body = JSON.parse(xhr.responseText) as Body;
      } catch {
        body = null;
      }
      if (xhr.status >= 200 && xhr.status < 300 && body?.id) {
        resolve({ id: body.id, size: body.size ?? file.size });
        return;
      }
      reject(new Error(uploadError(xhr.status, name, body?.error?.message)));
    };
    xhr.onerror = () => reject(new Error(`${name} could not be uploaded: the connection to the master failed.`));
    xhr.onabort = () => reject(new Error(`The upload of ${name} was cancelled.`));
    signal.addEventListener('abort', () => xhr.abort(), { once: true });
    xhr.send(file);
  });

/** A clear message for a failed upload: the master's words, or what the status means. */
export function uploadError(status: number, name: string, message?: string): string {
  if (status === 413) return message ? `${message.replace(/\.$/, '')}.` : `${name} is larger than the upload limit.`;
  if (message) return `${name} could not be uploaded: ${message}.`;
  return `${name} could not be uploaded (HTTP ${status || 'error'}).`;
}

/** Files of a paste or drop (clipboard items that are files, e.g. a screenshot). */
export function filesOf(data: Pick<DataTransfer, 'files' | 'items'> | null): File[] {
  if (!data) return [];
  if (data.files?.length) return [...data.files];
  return [...(data.items ?? [])].flatMap((i) =>
    i.kind === 'file' ? [i.getAsFile()].filter((f): f is File => !!f) : [],
  );
}

/** `data:` URL → base64 payload. */
const base64Of = (dataUrl: string) => dataUrl.slice(dataUrl.indexOf(',') + 1);

function readDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(r.error ?? new Error('could not read the file'));
    r.readAsDataURL(blob);
  });
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('not a readable image'));
    img.src = src;
  });
}

function canvasBlob(canvas: HTMLCanvasElement, type: string, quality?: number): Promise<Blob | null> {
  return new Promise((resolve) => canvas.toBlob(resolve, type, quality));
}

let seq = 0;
const nextId = () => `att-${Date.now().toString(36)}-${(seq++).toString(36)}`;

/** Reads a file into a draft: images downscaled/re-encoded to the limits, files checked. Rejects with a message. */
export async function prepareFile(file: File, limits: AttachmentLimits, pasted = false): Promise<AttachmentDraft> {
  const type = (file.type || '').toLowerCase();
  const name = pasted && type.startsWith('image/') ? pastedName(type) : file.name || pastedName(type || 'image/png');
  // The master refuses an empty file, and the whole message with it (VM-2683).
  if (file.size === 0) throw new Error(`${name} is empty (0 B), so it was not added.`);
  if (limits.image_types.includes(type)) return prepareImage(file, type, name, limits);
  if (file.size > limits.file_max_mb * MB) {
    throw new Error(`${name} is ${formatSize(file.size)}, over the ${limits.file_max_mb} MB limit for a file.`);
  }
  // Large files are uploaded by the composer (progress) instead of read into the page (task VM-2106).
  if (file.size > UPLOAD_ABOVE_BYTES) {
    return { id: nextId(), name, mime: type || 'application/octet-stream', kind: 'file', size: file.size, progress: 0 };
  }
  const url = await readDataUrl(file);
  return {
    id: nextId(),
    name,
    mime: type || 'application/octet-stream',
    kind: 'file',
    size: file.size,
    data: base64Of(url),
  };
}

async function prepareImage(
  file: File,
  type: string,
  name: string,
  limits: AttachmentLimits,
): Promise<AttachmentDraft> {
  const url = await readDataUrl(file);
  const img = await loadImage(url).catch(() => {
    throw new Error(`${name} is not a readable image.`);
  });
  const w = img.naturalWidth;
  const h = img.naturalHeight;
  const box = fitWithin(w, h, limits.image_max_px);
  const maxBytes = limits.image_max_mb * MB;
  if (!box && file.size <= maxBytes) {
    return { id: nextId(), name, mime: type, kind: 'image', size: file.size, data: base64Of(url), preview: url };
  }
  const target = box ?? { width: w, height: h };
  const canvas = document.createElement('canvas');
  canvas.width = target.width;
  canvas.height = target.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('this browser cannot resize images');
  ctx.drawImage(img, 0, 0, target.width, target.height);
  // Keep the format where the browser can encode it (a GIF becomes PNG); JPEG at falling quality as the last resort.
  const first = type === 'image/gif' ? 'image/png' : type;
  const attempts: [string, number | undefined][] = [
    [first, first === 'image/png' ? undefined : 0.9],
    ['image/jpeg', 0.85],
    ['image/jpeg', 0.7],
    ['image/jpeg', 0.5],
  ];
  for (const [mime, quality] of attempts) {
    const blob = await canvasBlob(canvas, mime, quality);
    if (!blob || blob.type !== mime || blob.size > maxBytes) continue;
    const out = await readDataUrl(blob);
    const renamed =
      mime === type ? name : name.replace(/\.[A-Za-z0-9]+$/, '') + (mime === 'image/jpeg' ? '.jpg' : '.png');
    return {
      id: nextId(),
      name: renamed,
      mime,
      kind: 'image',
      size: blob.size,
      data: base64Of(out),
      preview: out,
      note: box ? `downscaled from ${w}×${h}` : `re-encoded from ${formatSize(file.size)}`,
    };
  }
  throw new Error(`${name} does not fit ${limits.image_max_mb} MB even downscaled.`);
}
