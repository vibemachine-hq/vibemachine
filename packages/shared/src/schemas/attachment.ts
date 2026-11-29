/**
 * Message attachments (task 537): images and files the owner pastes, drops or picks in a chat composer (controller,
 * global controller, manual chats, steer, takeover). They travel inline (base64) with the message: images reach the
 * agent as image input (Claude: image content blocks of the stream-json user message; Codex: `--image <file>`), every
 * attachment is saved into the session workspace under `attachments/<date>/` (git-excluded) and stored as an artifact
 * of the run (kind `attachment`). Limits come from config `attachments` (SPEC §5).
 */
import { z } from 'zod';
import { Ulid } from './common.js';
import { named } from './registry.js';

/** Image types sent to the providers as image input (the formats both Claude and Codex accept). */
export const ATTACHMENT_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const;
export type AttachmentImageType = (typeof ATTACHMENT_IMAGE_TYPES)[number];

/** Most attachments one message may carry, whatever the config says. */
export const ATTACHMENT_MAX_FILES = 20;
/** Hard ceiling of all attachments of one message (MiB, decoded); config `attachments.total_max_mb` stays below it. */
export const ATTACHMENT_TOTAL_MAX_MB = 24;
/** Body limit of the message routes that take attachments: the total as base64 plus the JSON around it. */
export const ATTACHMENT_BODY_LIMIT = Math.ceil(((ATTACHMENT_TOTAL_MAX_MB * 4) / 3 + 2) * 1024 * 1024);
/** Workspace directory attachments are saved in (`attachments/<YYYY-MM-DD>/<name>`); git-excluded in sessions. */
export const ATTACHMENTS_DIR = 'attachments';

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** One attachment of a message as the client sends it: the file name, its mime type and the bytes as base64. */
export const MessageAttachment = named(
  'MessageAttachment',
  z.object({
    name: z.string().trim().min(1).max(200),
    /** The browser's type; empty or unknown = `application/octet-stream` (images are checked by their bytes). */
    mime: z.string().trim().max(200).optional(),
    data: z
      .string()
      .min(1)
      .max(Math.ceil((ATTACHMENT_TOTAL_MAX_MB * 4 * 1024 * 1024) / 3) + 4)
      .regex(BASE64, 'base64'),
  }),
);
export type MessageAttachment = z.infer<typeof MessageAttachment>;

/** The `attachments` field of the message routes. */
export const MessageAttachments = z.array(MessageAttachment).max(ATTACHMENT_MAX_FILES);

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

/** Workspace path of a node attachment: `attachments/<YYYY-MM-DD>/<file name>` (no other directories). */
export const ATTACHMENT_PATH = /^attachments\/\d{4}-\d{2}-\d{2}\/[A-Za-z0-9._][A-Za-z0-9 ._()+,=@-]{0,199}$/;

/** An attachment as the master hands it to the node (protocol 22): where to save it and the bytes. */
export const NodeAttachment = z.object({
  path: z.string().regex(ATTACHMENT_PATH),
  mime: z.string().max(200),
  kind: z.enum(['image', 'file']),
  data: z.string().regex(BASE64),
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
