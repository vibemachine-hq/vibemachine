/**
 * Staged uploads (task VM-2106): `POST /uploads` streams a file to `<data dir>/uploads/<id>` (never held whole in
 * memory, refused with 413 once it passes the caller's limit) and hands back an id; a message or task attachment
 * names it as `{name, upload_id}` within `ATTACHMENT_UPLOAD_TTL_MS`. Only the actor who uploaded a file may attach
 * it. The index lives in memory: a master restart forgets (and removes) every staged file, the client uploads again.
 * Uploads are not removed when a message takes them (a queued message may be re-validated for a fresh session); the
 * sweep removes them after their time.
 */
import { createWriteStream } from 'node:fs';
import { mkdir, readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { ATTACHMENT_UPLOAD_TTL_MS, attachmentFileName, type AttachmentUpload } from '@vibem/shared';
import { newId } from '../db/ids.js';
import { HttpError } from '../errors.js';

export interface StagedUpload {
  id: string;
  /** Absolute path of the staged file. */
  file: string;
  name: string;
  mime: string;
  size: number;
  actor: string;
  expiresAt: number;
}

export interface UploadStoreOptions {
  dir: string;
  now?: () => number;
  ttlMs?: number;
}

const MB = 1024 * 1024;
const MIME = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i;

/** Raised when a stream passes its byte limit. */
class TooLarge extends Error {}

export class UploadStore {
  private readonly uploads = new Map<string, StagedUpload>();
  private readonly now: () => number;
  private readonly ttl: number;
  private ready: Promise<void> | null = null;

  constructor(private readonly opts: UploadStoreOptions) {
    this.now = opts.now ?? Date.now;
    this.ttl = opts.ttlMs ?? ATTACHMENT_UPLOAD_TTL_MS;
  }

  /** The staging directory, emptied once per process (the index of an earlier process is gone). */
  private init(): Promise<void> {
    this.ready ??= (async () => {
      await rm(this.opts.dir, { recursive: true, force: true });
      await mkdir(this.opts.dir, { recursive: true, mode: 0o700 });
    })();
    return this.ready;
  }

  /** A path in the staging directory for a derived file (a redacted copy, an artifact read back); swept with the rest. */
  async tempPath(suffix: string): Promise<string> {
    await this.init();
    return join(this.opts.dir, `${newId()}.${suffix}`);
  }

  /**
   * Streams `data` to a staged file of at most `maxBytes` (413 past it, nothing kept). `length` (Content-Length) is
   * checked before reading.
   */
  async put(input: {
    name: string;
    mime: string | undefined;
    data: AsyncIterable<Uint8Array>;
    length?: number;
    maxBytes: number;
    limitLabel: string;
    actor: string;
  }): Promise<AttachmentUpload> {
    const tooLarge = () =>
      new HttpError(413, 'bad_request', `${input.name} is larger than ${input.limitLabel}`, { reason: 'too_large' });
    if (input.length !== undefined && input.length > input.maxBytes) throw tooLarge();
    await this.init();
    await this.sweep();
    const id = newId();
    const file = join(this.opts.dir, id);
    let size = 0;
    const max = input.maxBytes;
    const counter = new Transform({
      transform(chunk: Buffer, _enc, done) {
        size += chunk.length;
        if (size > max) done(new TooLarge());
        else done(null, chunk);
      },
    });
    try {
      await pipeline(input.data, counter, createWriteStream(file, { flags: 'wx', mode: 0o600 }));
    } catch (err) {
      await rm(file, { force: true });
      if (err instanceof TooLarge) throw tooLarge();
      throw err;
    }
    if (size === 0) {
      await rm(file, { force: true });
      throw HttpError.badRequest(`${input.name} is empty`);
    }
    const claimed = (input.mime ?? '').split(';')[0]!.trim().toLowerCase();
    const upload: StagedUpload = {
      id,
      file,
      name: attachmentFileName(input.name),
      mime: MIME.test(claimed) && claimed.length <= 200 ? claimed : 'application/octet-stream',
      size,
      actor: input.actor,
      expiresAt: this.now() + this.ttl,
    };
    this.uploads.set(id, upload);
    return {
      id,
      name: upload.name,
      mime: upload.mime,
      size,
      expires_at: new Date(upload.expiresAt).toISOString(),
    };
  }

  /** The staged upload `id` of `actor`; 404 when unknown, expired or another caller's. */
  get(id: string, actor: string): StagedUpload {
    const u = this.uploads.get(id);
    if (!u || u.expiresAt <= this.now() || u.actor !== actor) {
      throw new HttpError(
        404,
        'not_found',
        `upload ${id} not found (uploads are kept ${Math.round(this.ttl / 3_600_000)} h; upload the file again)`,
        { reason: 'upload_not_found' },
      );
    }
    return u;
  }

  /** Copies `data` (an artifact's content) to a staged file swept like the rest (held messages' files, VM-1297). */
  async stage(data: AsyncIterable<Uint8Array>): Promise<{ file: string; size: number }> {
    const file = await this.tempPath('stored');
    let size = 0;
    const counter = new Transform({
      transform(chunk: Buffer, _enc, done) {
        size += chunk.length;
        done(null, chunk);
      },
    });
    try {
      await pipeline(data, counter, createWriteStream(file, { flags: 'wx', mode: 0o600 }));
    } catch (err) {
      await rm(file, { force: true });
      throw err;
    }
    return { file, size };
  }

  /** Removes expired uploads and stray files older than the TTL (derived copies). */
  async sweep(): Promise<void> {
    const at = this.now();
    for (const [id, u] of this.uploads) {
      if (u.expiresAt <= at) {
        this.uploads.delete(id);
        await rm(u.file, { force: true }).catch(() => undefined);
      }
    }
    const names = await readdir(this.opts.dir).catch(() => [] as string[]);
    for (const name of names) {
      if (this.uploads.has(name)) continue;
      const path = join(this.opts.dir, name);
      const st = await stat(path).catch(() => null);
      if (st && st.mtimeMs + this.ttl <= at) await rm(path, { force: true }).catch(() => undefined);
    }
  }
}

/** `100 MB` for a limit in MiB. */
export function mbLabel(mb: number): string {
  return `${Number.isInteger(mb) ? mb : mb.toFixed(1)} MB`;
}

export { MB as UPLOAD_MB };
