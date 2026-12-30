/**
 * Zod-free attachment constants (task 537; split out in task 551 so the `vibem` CLI and `vibem-mcp` read them through
 * `@vibem/shared/light`): accepted image types, the hard count/size ceilings and the mime type of a file by its name.
 */

/** Image types sent to the providers as image input (the formats both Claude and Codex accept). */
export const ATTACHMENT_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const;
export type AttachmentImageType = (typeof ATTACHMENT_IMAGE_TYPES)[number];

/** Most attachments one message may carry, whatever the config says. */
export const ATTACHMENT_MAX_FILES = 20;
/**
 * Ceiling of attachments sent inline as base64 in a message's JSON body (MiB, decoded; images always travel inline
 * and stay below it, config `attachments.image_max_mb`). Bigger files are uploaded first (`POST /uploads`, task
 * VM-2106) and named by their upload id.
 */
export const ATTACHMENT_INLINE_MAX_MB = 24;
/** Hard ceiling of one uploaded file (MiB): the artifact store's largest object; config `attachments.file_max_mb`. */
export const ATTACHMENT_FILE_MAX_MB = 100;
/** Hard ceiling of all attachments of one message (MiB, decoded); config `attachments.total_max_mb` stays below it. */
export const ATTACHMENT_TOTAL_MAX_MB = 1024;
/** Body limit of the message routes that take attachments: the inline ceiling as base64 plus the JSON around it. */
export const ATTACHMENT_BODY_LIMIT = Math.ceil(((ATTACHMENT_INLINE_MAX_MB * 4) / 3 + 2) * 1024 * 1024);
/**
 * Files up to this size travel to the node inside the message (base64); bigger ones the node streams from the
 * master's artifact store into the workspace (protocol 49, task VM-2106), so neither side holds them whole.
 */
export const ATTACHMENT_NODE_INLINE_BYTES = 1024 * 1024;
/** How long an upload waits to be attached to a message before it is removed (ms). */
export const ATTACHMENT_UPLOAD_TTL_MS = 6 * 60 * 60 * 1000;
/** Workspace directory attachments are saved in (`attachments/<YYYY-MM-DD>/<name>`); git-excluded in sessions. */
export const ATTACHMENTS_DIR = 'attachments';

/** Video and sound by file extension, as browsers play them (task VM-3126). */
export const MEDIA_MIME: Readonly<Record<string, string>> = {
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  mkv: 'video/x-matroska',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  opus: 'audio/ogg',
  wav: 'audio/wav',
  flac: 'audio/flac',
};

/** Mime types by file extension for clients that attach files from disk (CLI `--attach`, vibem-mcp `{path}`). */
const MIME_BY_EXT: Readonly<Record<string, string>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  ...MEDIA_MIME,
  pdf: 'application/pdf',
  json: 'application/json',
  xml: 'application/xml',
  yaml: 'application/yaml',
  yml: 'application/yaml',
  toml: 'application/toml',
  csv: 'text/csv',
  html: 'text/html',
  md: 'text/markdown',
  txt: 'text/plain',
  log: 'text/plain',
};

/**
 * The mime type of a file by its extension: the provider image types, a few common document types, else
 * `application/octet-stream` (the master decides text vs binary by the content and images by their signature).
 */
export function attachmentMimeOf(fileName: string): string {
  const ext = /\.([A-Za-z0-9]+)$/.exec(fileName)?.[1]?.toLowerCase() ?? '';
  return MIME_BY_EXT[ext] ?? 'application/octet-stream';
}
