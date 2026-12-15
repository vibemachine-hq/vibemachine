/**
 * Message attachments (task 537): images and files the owner pastes, drops or picks in a chat composer (controller,
 * global controller, manual chats, steer, takeover). They travel inline (base64) with the message: images reach the
 * agent as image input (Claude: image content blocks of the stream-json user message; Codex: `--image <file>`), every
 * attachment is saved into the session workspace under `attachments/<date>/` (git-excluded) and stored as an artifact
 * of the run (kind `attachment`). Limits come from config `attachments` (SPEC §5).
 */
import { z } from 'zod';
import { Ulid } from './common.js';
import { ATTACHMENT_INLINE_MAX_MB, ATTACHMENT_MAX_FILES, type AttachmentImageType } from './attachment-limits.js';
import { named } from './registry.js';

export {
  ATTACHMENT_IMAGE_TYPES,
  ATTACHMENT_MAX_FILES,
  ATTACHMENT_TOTAL_MAX_MB,
  ATTACHMENT_INLINE_MAX_MB,
  ATTACHMENT_FILE_MAX_MB,
  ATTACHMENT_NODE_INLINE_BYTES,
  ATTACHMENT_UPLOAD_TTL_MS,
  ATTACHMENT_BODY_LIMIT,
  ATTACHMENTS_DIR,
  attachmentMimeOf,
  type AttachmentImageType,
} from './attachment-limits.js';

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/**
 * One attachment of a message as the client sends it: the file name, its mime type and either the bytes as base64
 * (`data`, up to `ATTACHMENT_INLINE_MAX_MB`) or the id of a file uploaded before (`upload_id`, `POST /uploads`, task
 * VM-2106: large files, streamed to disk).
 */
export const MessageAttachment = named(
  'MessageAttachment',
  z
    .object({
      name: z.string().trim().min(1).max(200),
      /** The browser's type; empty or unknown = `application/octet-stream` (images are checked by their bytes). */
      mime: z.string().trim().max(200).optional(),
      data: z
        .string()
        .min(1)
        .max(Math.ceil((ATTACHMENT_INLINE_MAX_MB * 4 * 1024 * 1024) / 3) + 4)
        .regex(BASE64, 'base64')
        .optional(),
      /** A file uploaded with `POST /uploads` by the same caller (task VM-2106). */
      upload_id: Ulid.optional(),
    })
    .refine((a) => (a.data === undefined) !== (a.upload_id === undefined), {
      message: 'an attachment has either data (base64) or an upload_id',
    }),
);
export type MessageAttachment = z.infer<typeof MessageAttachment>;

/** The `attachments` field of the message routes. */
export const MessageAttachments = z.array(MessageAttachment).max(ATTACHMENT_MAX_FILES);

/** `POST /tasks/:id/attachments` (task VM-147): files for a task, validated like a message's attachments. */
export const TaskAttachmentsRequest = named(
  'TaskAttachmentsRequest',
  z.object({ attachments: MessageAttachments.min(1) }),
);
export type TaskAttachmentsRequest = z.infer<typeof TaskAttachmentsRequest>;

/** `POST /uploads?name=…`: the raw body is the file (task VM-2106). */
export const AttachmentUploadQuery = named(
  'AttachmentUploadQuery',
  z.object({
    name: z.string().trim().min(1).max(200),
    /** The project whose config `attachments` limits the file (default: the global config). */
    project: z.string().min(1).max(100).optional(),
  }),
);
export type AttachmentUploadQuery = z.infer<typeof AttachmentUploadQuery>;

/** An uploaded file waiting to be attached to a message (`upload_id` of a `MessageAttachment`). */
export const AttachmentUpload = named(
  'AttachmentUpload',
  z.object({
    id: Ulid,
    name: z.string(),
    mime: z.string(),
    size: z.int().min(0),
    expires_at: z.string(),
  }),
);
export type AttachmentUpload = z.infer<typeof AttachmentUpload>;

/**
 * A stored attachment (in `run.input` / `run.steer` event data and owner transcript events): what the transcript
 * shows next to the owner's message. No content — images load from the artifact.
 */
export const AttachmentRef = named(
  'AttachmentRef',
  z.object({
    /** The run's artifact holding the bytes (null when the master has no artifact store). */
    artifact_id: Ulid.nullable(),
    name: z.string(),
    mime: z.string(),
    size: z.int().min(0),
    kind: z.enum(['image', 'file']),
    /** Path in the session workspace (`attachments/<date>/<name>`). */
    path: z.string(),
    /** Secrets were redacted from this text file before it was saved and sent (the existing redaction rules). */
    redacted: z.boolean().optional(),
  }),
);
export type AttachmentRef = z.infer<typeof AttachmentRef>;

/**
 * Workspace path of a node attachment: `attachments/<YYYY-MM-DD>/<file name>` (message attachments) or
 * `attachments/task-<KEY>/<file name>` (a task's files for the run on it, protocol 26, task VM-150); no other
 * directories.
 */
export const ATTACHMENT_PATH =
  /^attachments\/(?:\d{4}-\d{2}-\d{2}|task-[A-Za-z][A-Za-z0-9]{0,19}-\d{1,9})\/[A-Za-z0-9._][A-Za-z0-9 ._()+,=@-]{0,199}$/;

/** Workspace directory of a task's attachments in a run (task VM-150): `attachments/task-VM-12`. */
export const taskAttachmentDir = (key: string): string => `attachments/task-${key}`;

/**
 * An attachment as the master hands it to the node (protocol 22): where to save it and the bytes. Since protocol 49
 * (task VM-2106) a large file comes without `data`: the node streams it from the master (`attachment.fetch` of
 * `artifact_id`) straight into the workspace; `size` is its length.
 */
export const NodeAttachment = z.object({
  path: z.string().regex(ATTACHMENT_PATH),
  mime: z.string().max(200),
  kind: z.enum(['image', 'file']),
  data: z.string().regex(BASE64).optional(),
  size: z.int().min(0).optional(),
  artifact_id: Ulid.nullable().optional(),
});
export type NodeAttachment = z.infer<typeof NodeAttachment>;

/** Image type of `bytes` from its signature (png/jpeg/gif/webp), or null. */
export function sniffImageType(bytes: Uint8Array): AttachmentImageType | null {
  const b = bytes;
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length >= 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return 'image/gif';
  if (
    b.length >= 12 &&
    b[0] === 0x52 &&
    b[1] === 0x49 &&
    b[2] === 0x46 &&
    b[3] === 0x46 &&
    b[8] === 0x57 &&
    b[9] === 0x45 &&
    b[10] === 0x42 &&
    b[11] === 0x50
  ) {
    return 'image/webp';
  }
  return null;
}

/**
 * A file name safe for artifacts and the workspace: characters outside `A-Za-z0-9 ._()+,=@-` become `_`, no leading
 * dot run or dash, at most 120 characters with the extension kept; empty → `attachment`.
 */
export function attachmentFileName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? '';
  let out = base.replace(/[^A-Za-z0-9 ._()+,=@-]/g, '_').replace(/^[^A-Za-z0-9_]+/, '');
  if (!out || /^[_ ]+$/.test(out.replace(/\.[^.]*$/, ''))) {
    const ext = /\.[A-Za-z0-9]{1,8}$/.exec(base)?.[0] ?? '';
    out = `attachment${ext}`;
  }
  if (out.length > 120) {
    const ext = /\.[A-Za-z0-9]{1,8}$/.exec(out)?.[0] ?? '';
    out = `${out.slice(0, 120 - ext.length)}${ext}`;
  }
  return out.trimEnd();
}

/** Mime type matches one of `patterns` (`text/*`, `*\/*`, `application/pdf`). */
export function mimeMatches(mime: string, patterns: readonly string[]): boolean {
  const m = mime.toLowerCase().split(';')[0]!.trim();
  return patterns.some((p) => {
    const q = p.toLowerCase().trim();
    if (q === '*/*' || q === '*') return true;
    if (q.endsWith('/*')) return m.startsWith(q.slice(0, -1));
    return m === q;
  });
}
