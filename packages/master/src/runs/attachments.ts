/**
 * Attachments of owner messages (task 537): validation against config `attachments` (count, types, sizes), image
 * detection by signature, secret redaction of text files (the existing `Redactor` rules), unique workspace paths
 * `attachments/<YYYY-MM-DD>/<HHMMSS>-<name>`, storage as artifacts of the run (kind `attachment`) and the note the agent
 * reads about them. Pure functions plus a store interface (the ArtifactService in the app, a fake in tests).
 */
import {
  ATTACHMENTS_DIR,
  ATTACHMENT_IMAGE_TYPES,
  attachmentFileName,
  mimeMatches,
  sniffImageType,
  type AttachmentRef,
  type Config,
  type MessageAttachment,
  type NodeAttachment,
  type Run,
} from '@vibem/shared';
import type { ArtifactService } from '../artifacts/index.js';
import { HttpError } from '../errors.js';

export type AttachmentLimits = Config['attachments'];

/** An attachment that passed validation: final name, type, kind, (redacted) bytes and its workspace path. */
export interface ValidatedAttachment {
  name: string;
  mime: string;
  kind: 'image' | 'file';
  bytes: Buffer;
  path: string;
  redacted: boolean;
}

/** Stores an attachment for a run (an artifact); returns its id, or null when nothing could be stored. */
export interface AttachmentStore {
  put(run: Run, attachment: ValidatedAttachment, actor: string): Promise<string | null>;
}

/** The artifact service as attachment store: kind `attachment`, uploaded with the owner's grant. */
export function attachmentArtifacts(artifacts: Pick<ArtifactService, 'upload'>): AttachmentStore {
  return {
    async put(run, a, actor) {
      const artifact = await artifacts.upload({
        runId: run.id,
        name: a.name,
        kind: 'attachment',
        mime: a.mime,
        tasks: [],
        data: (async function* () {
          yield new Uint8Array(a.bytes);
        })(),
        length: a.bytes.length,
        grant: { kind: 'owner' },
        actor,
      });
      return artifact.id;
    },
  };
}

/** Everything a message's attachments become once validated and stored. */
export interface PreparedAttachments {
  refs: AttachmentRef[];
  node: NodeAttachment[];
}

const MB = 1024 * 1024;
/** Types read as text (redacted before saving) besides `text/*`. */
const TEXT_TYPES = /^application\/(json|xml|yaml|x-yaml|toml|javascript|x-sh|x-ndjson|sql|csv)\b/;

const tooLarge = (message: string) => new HttpError(413, 'bad_request', message, { reason: 'too_large' });

/**
 * UTF-8 text without NUL bytes (logs, sources, configs, keys); binary files are saved as they are. Decided by the
 * content, never by the client-claimed type (task 556: browsers type `.ts` as video/mp2t, `.pem` as
 * application/x-x509-ca-cert).
 */
function textOf(bytes: Buffer): string | null {
  const head = bytes.subarray(0, 8192);
  if (head.includes(0)) return null;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

const pad = (n: number) => String(n).padStart(2, '0');

/**
 * Validates a message's attachments (400 count / empty, 413 sizes, 415 types), redacts secrets from text files and
 * gives each a unique workspace path. `now` decides the date directory and time prefix (UTC).
 */
export function validateAttachments(
  list: readonly MessageAttachment[],
  limits: AttachmentLimits,
  redact: (text: string) => string,
  now: Date,
): ValidatedAttachment[] {
  if (list.length === 0) return [];
  if (list.length > limits.max_files) {
    throw HttpError.badRequest(`at most ${limits.max_files} attachments per message (config attachments.max_files)`, {
      reason: 'too_many_attachments',
    });
  }
  const date = `${now.getUTCFullYear()}-${pad(now.getUTCMonth() + 1)}-${pad(now.getUTCDate())}`;
  const time = `${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`;
  const used = new Set<string>();
  let total = 0;
  const imageTypes = new Set<string>(
    limits.image_types.filter((t) => (ATTACHMENT_IMAGE_TYPES as readonly string[]).includes(t)),
  );
  return list.map((a) => {
    let bytes = Buffer.from(a.data, 'base64');
    if (bytes.length === 0) throw HttpError.badRequest(`attachment ${a.name} is empty`);
    const sniffed = sniffImageType(bytes);
    const kind = sniffed && imageTypes.has(sniffed) ? 'image' : 'file';
    const claimed = (a.mime ?? '').toLowerCase().split(';')[0]!.trim();
    const typed =
      kind === 'image' ? sniffed! : /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(claimed) ? claimed : 'application/octet-stream';
    if (kind === 'image' && bytes.length > limits.image_max_mb * MB) {
      throw tooLarge(`image ${a.name} is larger than ${limits.image_max_mb} MB (config attachments.image_max_mb)`);
    }
    if (kind === 'file') {
      if (bytes.length > limits.file_max_mb * MB) {
        throw tooLarge(`file ${a.name} is larger than ${limits.file_max_mb} MB (config attachments.file_max_mb)`);
      }
      if (!mimeMatches(typed, limits.file_types)) {
        throw new HttpError(
          415,
          'bad_request',
          `files of type ${typed} are not accepted (config attachments.file_types)`,
          {
            reason: 'unsupported_type',
          },
        );
      }
    }
    let redacted = false;
    let mime = typed;
    if (kind === 'file') {
      const text = textOf(bytes);
      if (text !== null) {
        // Text the client typed as something else is stored and announced as plain text.
        if (!typed.startsWith('text/') && !TEXT_TYPES.test(typed) && !/\+(xml|json)$/.test(typed)) mime = 'text/plain';
        const clean = redact(text);
        if (clean !== text) {
          bytes = Buffer.from(clean, 'utf8');
          redacted = true;
        }
      }
    }
    total += bytes.length;
    if (total > limits.total_max_mb * MB) {
      throw tooLarge(
        `the attachments are larger than ${limits.total_max_mb} MB together (config attachments.total_max_mb)`,
      );
    }
    const name = uniqueName(`${time}-${attachmentFileName(a.name)}`, used);
    return { name, mime, kind, bytes, path: `${ATTACHMENTS_DIR}/${date}/${name}`, redacted };
  });
}

/** `name`, or `name-2.ext`, `name-3.ext`, … when the message already has it. */
function uniqueName(name: string, used: Set<string>): string {
  let out = name;
  for (let i = 2; used.has(out.toLowerCase()); i++) {
    const ext = /\.[A-Za-z0-9]{1,8}$/.exec(name)?.[0] ?? '';
    out = `${name.slice(0, name.length - ext.length)}-${i}${ext}`;
  }
  used.add(out.toLowerCase());
  return out;
}

/** Stores validated attachments for `run` (errors of the store are left out: the message still goes through). */
export async function storeAttachments(
  run: Run,
  list: readonly ValidatedAttachment[],
  store: AttachmentStore | undefined,
  actor: string,
  log?: (msg: string, data?: Record<string, unknown>) => void,
): Promise<PreparedAttachments> {
  const out: PreparedAttachments = { refs: [], node: [] };
  for (const a of list) {
    let id: string | null = null;
    try {
      id = (await store?.put(run, a, actor)) ?? null;
    } catch (err) {
      log?.('storing an attachment failed', {
        run_id: run.id,
        name: a.name,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    out.refs.push({
      artifact_id: id,
      name: a.name,
      mime: a.mime,
      size: a.bytes.length,
      kind: a.kind,
      path: a.path,
      ...(a.redacted ? { redacted: true } : {}),
    });
    out.node.push({ path: a.path, mime: a.mime, kind: a.kind, data: a.bytes.toString('base64'), artifact_id: id });
  }
  return out;
}

/** `12 KB`, `1.4 MB`. */
export function sizeLabel(bytes: number): string {
  if (bytes >= MB) return `${(bytes / MB).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/**
 * The owner's text with what the agent needs to know about the attachments: images come as image input (and are saved
 * in the workspace), files are only in the workspace. Never empty when there are attachments.
 */
export function messageWithAttachments(text: string, refs: readonly AttachmentRef[]): string {
  if (refs.length === 0) return text;
  const line = (r: AttachmentRef) =>
    `- ${r.path} (${r.mime}, ${sizeLabel(r.size)}${r.redacted ? ', secrets redacted' : ''})`;
  const images = refs.filter((r) => r.kind === 'image');
  const files = refs.filter((r) => r.kind === 'file');
  const parts: string[] = [];
  if (text) parts.push(text);
  if (images.length) {
    parts.push(
      `[The owner attached ${images.length === 1 ? 'an image' : `${images.length} images`} to this message (sent with ` +
        `it; also saved in the workspace, not committed):\n${images.map(line).join('\n')}]`,
    );
  }
  if (files.length) {
    parts.push(
      `[The owner attached ${files.length === 1 ? 'a file' : `${files.length} files`}, saved in the workspace ` +
        `(git-excluded: commit one only if it belongs in the repo):\n${files.map(line).join('\n')}]`,
    );
  }
  return parts.join('\n\n');
}

/** Short summary suffix for activity: ` (+2 attachments)`. */
export function attachmentsSuffix(refs: readonly AttachmentRef[]): string {
  return refs.length ? ` (+${refs.length} attachment${refs.length === 1 ? '' : 's'})` : '';
}
