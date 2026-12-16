/**
 * Files from disk as message attachments (task 551): `vibem run say|steer`, `controller say`, `chat new` and
 * `project create --chat` take `--attach <file>` (repeatable); vibem-mcp takes `{path}` items in `body.attachments`.
 * Each file is read, base64-encoded and typed by its extension into the API's `attachments` field (the master checks
 * the configured limits and sniffs images by their bytes). The hard ceilings are checked here first so a too-large
 * file fails before any upload. Files over `UPLOAD_ABOVE_BYTES` (task VM-2106) are streamed to `POST /uploads` first
 * and named by their `upload_id` when the command can upload; without an uploader (vibem-mcp `{path}`) a file stays
 * within the inline ceiling.
 */
import type { MessageAttachment } from '@vibem/shared';
import {
  ATTACHMENT_FILE_MAX_MB,
  ATTACHMENT_INLINE_MAX_MB,
  ATTACHMENT_MAX_FILES,
  ATTACHMENT_TOTAL_MAX_MB,
  attachmentMimeOf,
} from '@vibem/shared/light';
import type { CliIO } from './io.js';

/** Files above this go up as uploads (streamed) instead of base64 in the request (task VM-2106). */
export const UPLOAD_ABOVE_BYTES = 2 * 1024 * 1024;

/** Streams a file to `POST /uploads`; the upload id. */
export type AttachmentUploader = (
  data: AsyncIterable<Uint8Array>,
  name: string,
  mime: string,
  size: number,
) => Promise<string>;

type AttachIO = Pick<CliIO, 'readBytes' | 'openRead' | 'fileSize'>;

const MB = 1024 * 1024;

/** A file that cannot be attached (missing, unreadable, too large, too many). */
export class AttachmentError extends Error {}

const baseName = (path: string) => path.split(/[\\/]/).pop() || path;
const mb = (bytes: number) => `${(bytes / MB).toFixed(1)} MB`;

/** One file as an attachment: its base name, the mime type from the extension, the bytes as base64 or an upload. */
export async function readAttachment(
  io: AttachIO,
  path: string,
  upload?: AttachmentUploader,
): Promise<{ attachment: MessageAttachment; size: number }> {
  if (!io.readBytes) throw new AttachmentError('this build cannot read binary files for attachments');
  const name = baseName(path);
  const mime = attachmentMimeOf(name);
  const fail = (err: unknown): never => {
    const code = (err as NodeJS.ErrnoException).code;
    const why =
      code === 'ENOENT' || /ENOENT/.test(String((err as Error).message))
        ? 'no such file'
        : code === 'EISDIR'
          ? 'is a directory'
          : code === 'EACCES'
            ? 'permission denied'
            : (err as Error).message;
    throw new AttachmentError(`cannot attach ${path}: ${why}`, { cause: err });
  };
  const size = io.fileSize ? await io.fileSize(path).catch(fail) : undefined;
  if (size !== undefined && size > UPLOAD_ABOVE_BYTES && upload && io.openRead) {
    if (size > ATTACHMENT_FILE_MAX_MB * MB) {
      throw new AttachmentError(
        `cannot attach ${path}: ${mb(size)} is over the ${ATTACHMENT_FILE_MAX_MB} MB limit of a file`,
      );
    }
    const id = await upload(await io.openRead(path).catch(fail), name, mime, size);
    return { attachment: { name, mime, upload_id: id }, size };
  }
  let bytes: Uint8Array;
  if (size !== undefined && size > ATTACHMENT_INLINE_MAX_MB * MB) {
    throw new AttachmentError(
      `cannot attach ${path}: ${mb(size)} is over the ${ATTACHMENT_INLINE_MAX_MB} MB this command sends inline; ` +
        'attach it with vibem run say / task attach, or in the web UI',
    );
  }
  try {
    bytes = await io.readBytes(path);
  } catch (err) {
    return fail(err);
  }
  if (bytes.length === 0) throw new AttachmentError(`cannot attach ${path}: the file is empty`);
  if (bytes.length > ATTACHMENT_INLINE_MAX_MB * MB) {
    throw new AttachmentError(
      `cannot attach ${path}: ${mb(bytes.length)} is over the ${ATTACHMENT_INLINE_MAX_MB} MB limit of an inline attachment`,
    );
  }
  return { attachment: { name, mime, data: Buffer.from(bytes).toString('base64') }, size: bytes.length };
}

/**
 * Several files (in order); checks the count and the total against the hard ceilings. Large files are uploaded with
 * `upload` (task VM-2106).
 */
export async function readAttachments(
  io: AttachIO,
  paths: readonly string[],
  upload?: AttachmentUploader,
): Promise<MessageAttachment[]> {
  if (paths.length > ATTACHMENT_MAX_FILES) {
    throw new AttachmentError(`at most ${ATTACHMENT_MAX_FILES} attachments per message (got ${paths.length})`);
  }
  const out: MessageAttachment[] = [];
  let total = 0;
  for (const p of paths) {
    const { attachment, size } = await readAttachment(io, p, upload);
    total += size;
    if (total > ATTACHMENT_TOTAL_MAX_MB * MB) {
      throw new AttachmentError(`attachments are over ${ATTACHMENT_TOTAL_MAX_MB} MB together (at ${p})`);
    }
    out.push(attachment);
  }
  return out;
}
