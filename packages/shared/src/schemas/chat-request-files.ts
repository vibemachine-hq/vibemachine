// Files for the owner (task VM-1414): a controller or chat session hands files over in its chat — a ruleset JSON to
// import, a script, an exported report — instead of pasting them. They are stored as artifacts of the session and shown
// as one card with name, size, type, Download and a preview; nobody answers it (stored answered at once, like a table).
import { z } from 'zod';
import { ATTACHMENT_MAX_FILES } from './attachment-limits.js';
import { MessageAttachments } from './attachment.js';
import { BodyText, TitleText, Ulid } from './common.js';
import { named } from './registry.js';

/** One file of a `files` card: the artifact, with what the master read from its record. */
export const ChatFile = named(
  'ChatFile',
  z.strictObject({
    artifact_id: Ulid,
    /** Set by the master from the artifact. */
    name: z.string().max(200).optional(),
    mime: z.string().max(200).optional(),
    size: z.int().min(0).optional(),
  }),
);
export type ChatFile = z.infer<typeof ChatFile>;

/** The spec of a `files` request: artifacts of the session (usually posted with `POST /runs/:id/chat-files`). */
export const ChatRequestFilesSpec = named(
  'ChatRequestFilesSpec',
  z.strictObject({
    /** One line; default "Files: <names>". */
    title: TitleText.optional(),
    /** What they are and what to do with them (markdown). */
    text: BodyText.optional(),
    files: z.array(ChatFile).min(1).max(ATTACHMENT_MAX_FILES),
  }),
);
export type ChatRequestFilesSpec = z.infer<typeof ChatRequestFilesSpec>;

/**
 * `POST /runs/:id/chat-files` (task VM-1414): files for the owner, validated like message attachments (config
 * `attachments`: count, sizes, types); a text file with a secret in it is refused (400 `secret_found`).
 */
export const ChatFilesRequest = named(
  'ChatFilesRequest',
  z.object({
    title: TitleText.optional(),
    /** What they are and what the owner does with them (markdown). */
    note: BodyText.optional(),
    attachments: MessageAttachments.min(1),
  }),
);
export type ChatFilesRequest = z.infer<typeof ChatFilesRequest>;

const names = (spec: ChatRequestFilesSpec | undefined) =>
  (spec?.files ?? []).map((f) => f.name ?? f.artifact_id).join(', ');

/** `Files: a.json, b.png`. */
export function filesTitle(spec: ChatRequestFilesSpec): string {
  return spec.title ?? `Files: ${names(spec)}`;
}

/** `shown: 2 files (a.json, b.png)`. */
export function filesSummary(spec: ChatRequestFilesSpec | undefined): string {
  const n = spec?.files.length ?? 0;
  return `shown: ${n} file${n === 1 ? '' : 's'}${n ? ` (${names(spec)})` : ''}`;
}
