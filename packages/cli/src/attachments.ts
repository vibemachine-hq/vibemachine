/**
 * Files from disk as message attachments (task 551): `vibem run say|steer`, `controller say`, `chat new` and
 * `project create --chat` take `--attach <file>` (repeatable); vibem-mcp takes `{path}` items in `body.attachments`.
 * Each file is read, base64-encoded and typed by its extension into the API's `attachments` field (the master checks
 * the configured limits and sniffs images by their bytes). The hard ceilings are checked here first so a too-large
 * file fails before any upload.
 */
import type { MessageAttachment } from '@vibem/shared';
import { ATTACHMENT_MAX_FILES, ATTACHMENT_TOTAL_MAX_MB, attachmentMimeOf } from '@vibem/shared/light';
import type { CliIO } from './io.js';

const MB = 1024 * 1024;

/** A file that cannot be attached (missing, unreadable, too large, too many). */
export class AttachmentError extends Error {}

const baseName = (path: string) => path.split(/[\\/]/).pop() || path;
const mb = (bytes: number) => `${(bytes / MB).toFixed(1)} MB`;

/** One file as an attachment: its base name, the mime type from the extension, the bytes as base64. */
export async function readAttachment(io: Pick<CliIO, 'readBytes'>, path: string): Promise<MessageAttachment> {
  if (!io.readBytes) throw new AttachmentError('this build cannot read binary files for attachments');
  let bytes: Uint8Array;
  try {
    bytes = await io.readBytes(path);
  } catch (err) {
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
  }
  if (bytes.length === 0) throw new AttachmentError(`cannot attach ${path}: the file is empty`);
  if (bytes.length > ATTACHMENT_TOTAL_MAX_MB * MB) {
    throw new AttachmentError(
      `cannot attach ${path}: ${mb(bytes.length)} is over the ${ATTACHMENT_TOTAL_MAX_MB} MB limit of a message`,
    );
  }
  const name = baseName(path);
  return { name, mime: attachmentMimeOf(name), data: Buffer.from(bytes).toString('base64') };
}

/** Several files (in order); checks the count and the total against the hard ceilings. */
export async function readAttachments(
  io: Pick<CliIO, 'readBytes'>,
  paths: readonly string[],
): Promise<MessageAttachment[]> {
  if (paths.length > ATTACHMENT_MAX_FILES) {
    throw new AttachmentError(`at most ${ATTACHMENT_MAX_FILES} attachments per message (got ${paths.length})`);
  }
  const out: MessageAttachment[] = [];
  let total = 0;
  for (const p of paths) {
    const a = await readAttachment(io, p);
    total += Math.floor((a.data.length * 3) / 4);
    if (total > ATTACHMENT_TOTAL_MAX_MB * MB) {
      throw new AttachmentError(`attachments are over ${ATTACHMENT_TOTAL_MAX_MB} MB together (at ${p})`);
    }
    out.push(a);
  }
  return out;
}
