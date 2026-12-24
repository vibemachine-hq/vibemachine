/**
 * Attachments of owner messages (task 537): validation against config `attachments` (count, types, sizes), image
 * detection by signature, secret redaction of text files (the existing `Redactor` rules), unique workspace paths
 * `attachments/<YYYY-MM-DD>/<HHMMSS>-<name>`, storage as artifacts of the run (kind `attachment`) and the note the agent
 * reads about them. Pure functions plus a store interface (the ArtifactService in the app, a fake in tests).
 *
 * Large files (task VM-2106) come as staged uploads (`upload_id`, `uploads.ts`) and stay on disk: validation reads
 * their head and streams the rest (UTF-8 check and redaction in line-aligned chunks, a redacted copy beside them),
 * the artifact is stored from a file stream, and the node gets files above `ATTACHMENT_NODE_INLINE_BYTES` by
 * reference (it streams them from the artifact store, protocol 49).
 */
import { createReadStream, createWriteStream } from 'node:fs';
import { open, readFile, rm, stat } from 'node:fs/promises';
import {
  ATTACHMENTS_DIR,
  ATTACHMENT_IMAGE_TYPES,
  ATTACHMENT_NODE_INLINE_BYTES,
  attachmentFileName,
  attachmentPathName,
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

/**
 * An attachment as the master handles it: a client's (`data` or `upload_id`) or a stored file of an earlier message
 * (`artifact_id`: a held message re-sent to a fresh session, VM-1297).
 */
export type AttachmentInput = MessageAttachment | { name: string; mime?: string | undefined; artifact_id: string };

/** Where the content of an attachment that is not inline comes from. */
export interface AttachmentSources {
  /** The staged upload `id` (throws 404 when it is not the caller's or has expired). */
  upload?(id: string): { file: string; size: number };
  /** An artifact's content copied to a staged file (held messages' files). */
  artifact?(id: string): Promise<{ file: string; size: number }>;
  /** A staging path for a redacted copy. */
  tempPath?(suffix: string): Promise<string>;
}

/**
 * An attachment that passed validation: final name, type, kind, its content — `bytes` in memory (inline data,
 * images) or `file` on disk (uploads) — its size and its workspace path.
 */
export interface ValidatedAttachment {
  name: string;
  mime: string;
  kind: 'image' | 'file';
  bytes?: Buffer;
  file?: string;
  size: number;
  path: string;
  redacted: boolean;
}

/** The content of a validated attachment as a stream. */
export function attachmentData(a: Pick<ValidatedAttachment, 'bytes' | 'file'>): AsyncIterable<Uint8Array> {
  if (a.bytes) {
    const bytes = a.bytes;
    return (async function* () {
      yield new Uint8Array(bytes);
    })();
  }
  return createReadStream(a.file!, { highWaterMark: 256 * 1024 });
}

/** The content of a validated attachment in memory (images, small files). */
export async function attachmentBytes(a: Pick<ValidatedAttachment, 'bytes' | 'file'>): Promise<Buffer> {
  return a.bytes ?? (await readFile(a.file!));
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
        data: attachmentData(a),
        length: a.size,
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
 * gives each a unique workspace path. `now` decides the date directory and time prefix (UTC). Uploads and artifacts
 * come from `sources` and are read in chunks, never whole (task VM-2106).
 */
export async function validateAttachments(
  list: readonly AttachmentInput[],
  limits: AttachmentLimits,
  redact: (text: string) => string,
  now: Date,
  sources: AttachmentSources = {},
): Promise<ValidatedAttachment[]> {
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
  const fileTooLarge = (name: string) =>
    tooLarge(`file ${name} is larger than ${limits.file_max_mb} MB (config attachments.file_max_mb)`);
  const totalTooLarge = () =>
    tooLarge(`the attachments are larger than ${limits.total_max_mb} MB together (config attachments.total_max_mb)`);
  // Sizes known up front (uploads) are checked before anything is read.
  let known = 0;
  for (const a of list) {
    if ('upload_id' in a && a.upload_id) {
      const size = sources.upload?.(a.upload_id).size ?? 0;
      if (size > Math.max(limits.file_max_mb, limits.image_max_mb) * MB) throw fileTooLarge(a.name);
      known += size;
    }
  }
  if (known > limits.total_max_mb * MB) throw totalTooLarge();
  const out: ValidatedAttachment[] = [];
  for (const a of list) {
    let bytes: Buffer | undefined;
    let file: string | undefined;
    let size: number;
    if ('data' in a && a.data !== undefined) {
      bytes = Buffer.from(a.data, 'base64');
      size = bytes.length;
    } else if ('upload_id' in a && a.upload_id) {
      if (!sources.upload) throw HttpError.badRequest('this master takes no uploaded attachments here');
      ({ file, size } = sources.upload(a.upload_id));
    } else if ('artifact_id' in a) {
      if (!sources.artifact) throw HttpError.badRequest('this master cannot re-attach stored files');
      ({ file, size } = await sources.artifact(a.artifact_id));
    } else {
      throw HttpError.badRequest(`attachment ${a.name} has no content`);
    }
    if (size === 0) throw HttpError.badRequest(`attachment ${a.name} is empty`);
    const head = bytes ? bytes.subarray(0, 8192) : await readHead(file!, 8192);
    const sniffed = sniffImageType(head);
    const kind = sniffed && imageTypes.has(sniffed) ? 'image' : 'file';
    const claimed = (a.mime ?? '').toLowerCase().split(';')[0]!.trim();
    const typed =
      kind === 'image' ? sniffed! : /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(claimed) ? claimed : 'application/octet-stream';
    if (kind === 'image' && size > limits.image_max_mb * MB) {
      throw tooLarge(`image ${a.name} is larger than ${limits.image_max_mb} MB (config attachments.image_max_mb)`);
    }
    if (kind === 'file') {
      if (size > limits.file_max_mb * MB) throw fileTooLarge(a.name);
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
    // Images reach the provider inline: read into memory (at most `image_max_mb`).
    if (kind === 'image' && !bytes) bytes = await readFile(file!);
    let redacted = false;
    let mime = typed;
    if (kind === 'file') {
      const isText = (t: boolean) => {
        // Text the client typed as something else is stored and announced as plain text.
        if (t && !typed.startsWith('text/') && !TEXT_TYPES.test(typed) && !/\+(xml|json)$/.test(typed))
          mime = 'text/plain';
      };
      if (bytes) {
        const text = textOf(bytes);
        isText(text !== null);
        if (text !== null) {
          const clean = redact(text);
          if (clean !== text) {
            bytes = Buffer.from(clean, 'utf8');
            size = bytes.length;
            redacted = true;
          }
        }
      } else if (!head.includes(0)) {
        const r = await redactFile(file!, redact, sources);
        isText(r.text);
        if (r.redactedFile) {
          file = r.redactedFile;
          size = r.size;
          redacted = true;
        }
      }
    }
    total += size;
    if (total > limits.total_max_mb * MB) throw totalTooLarge();
    const name = uniqueName(`${time}-${attachmentFileName(a.name)}`, used);
    out.push({
      name,
      mime,
      kind,
      ...(bytes ? { bytes } : { file: file! }),
      size,
      path: `${ATTACHMENTS_DIR}/${date}/${attachmentPathName(name)}`,
      redacted,
    });
  }
  return out;
}

/** The first `n` bytes of `file`. */
async function readHead(file: string, n: number): Promise<Buffer> {
  const fh = await open(file, 'r');
  try {
    const buf = Buffer.alloc(n);
    const { bytesRead } = await fh.read(buf, 0, n, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

/** Chunks of about this size (cut at a line end) are redacted at a time. */
const REDACT_CHUNK = 1024 * 1024;

/**
 * Streams `file` through a fatal UTF-8 decoder and `redact` in line-aligned chunks (task VM-2106: a large log is never
 * held whole). Not UTF-8 or containing NUL → `{text: false}`. Text with something redacted → a redacted copy in the
 * staging directory (`redactedFile`, `size`); unchanged text → no copy.
 */
async function redactFile(
  file: string,
  redact: (text: string) => string,
  sources: AttachmentSources,
): Promise<{ text: boolean; redactedFile?: string; size: number }> {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const target = sources.tempPath ? await sources.tempPath('redacted') : `${file}.redacted`;
  const out = createWriteStream(target, { flags: 'wx', mode: 0o600 });
  // Without a listener a failed copy (a full disk) would end the master (VM-2442). It is also the reason to report: a
  // write after it only says that the stream is destroyed.
  let failed: Error | undefined;
  out.on('error', (err) => (failed ??= err));
  const write = (text: string) =>
    new Promise<number>((resolve, reject) => {
      const buf = Buffer.from(text, 'utf8');
      out.write(buf, (err) => (err ? reject(err) : resolve(buf.length)));
    });
  let changed = false;
  let size = 0;
  let pending = '';
  const flush = async (all: boolean) => {
    if (!pending) return;
    let cut = pending.length;
    if (!all) {
      const nl = pending.lastIndexOf('\n');
      if (nl < 0 && pending.length < REDACT_CHUNK * 4) return;
      if (nl >= 0) cut = nl + 1;
    }
    const part = pending.slice(0, cut);
    pending = pending.slice(cut);
    const clean = redact(part);
    if (clean !== part) changed = true;
    size += await write(clean);
  };
  try {
    for await (const chunk of createReadStream(file, { highWaterMark: 256 * 1024 })) {
      const buf = chunk as Buffer;
      if (buf.includes(0)) throw new NotText();
      pending += decoder.decode(buf, { stream: true });
      if (pending.length >= REDACT_CHUNK) await flush(false);
    }
    pending += decoder.decode();
    await flush(true);
    await new Promise<void>((resolve, reject) => out.end((err?: Error | null) => (err ? reject(err) : resolve())));
  } catch (err) {
    out.destroy();
    await rm(target, { force: true });
    if (err instanceof NotText || err instanceof TypeError) return { text: false, size: 0 };
    throw failed ?? err;
  }
  if (!changed) {
    await rm(target, { force: true });
    return { text: true, size: (await stat(file)).size };
  }
  return { text: true, redactedFile: target, size };
}

class NotText extends Error {}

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

/**
 * Stores validated attachments for `run`. Errors of the store are left out (the message still goes through) for
 * what can travel inline; a file the node must stream from the store (over `ATTACHMENT_NODE_INLINE_BYTES`) fails
 * the message when it could not be stored.
 */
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
    const inline = a.kind === 'image' || a.size <= ATTACHMENT_NODE_INLINE_BYTES;
    try {
      id = (await store?.put(run, a, actor)) ?? null;
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      log?.('storing an attachment failed', { run_id: run.id, name: a.name, error });
      if (!inline) {
        throw err instanceof HttpError
          ? err
          : new HttpError(500, 'internal', `attachment ${a.name} could not be stored: ${error}`);
      }
    }
    if (!inline && !id) {
      throw new HttpError(503, 'unavailable', `attachment ${a.name} needs the artifact store, which this master lacks`);
    }
    out.refs.push({
      artifact_id: id,
      name: a.name,
      mime: a.mime,
      size: a.size,
      kind: a.kind,
      path: a.path,
      ...(a.redacted ? { redacted: true } : {}),
    });
    out.node.push(
      inline
        ? {
            path: a.path,
            mime: a.mime,
            kind: a.kind,
            data: (await attachmentBytes(a)).toString('base64'),
            artifact_id: id,
          }
        : { path: a.path, mime: a.mime, kind: a.kind, size: a.size, artifact_id: id },
    );
  }
  return out;
}

/** ` — named "Договор.pdf"` for a file whose workspace path cannot carry the name the user gave it (VM-2648). */
export function givenName(name: string): string {
  return attachmentPathName(name) === name ? '' : ` — named "${name}"`;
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
    `- ${r.path} (${r.mime}, ${sizeLabel(r.size)}${r.redacted ? ', secrets redacted' : ''})${givenName(r.name)}`;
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
