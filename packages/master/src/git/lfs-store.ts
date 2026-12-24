/**
 * Git LFS of the built-in git server (task VM-2901): the contents of a repo live in the repo's own directory in git-lfs's
 * layout (`<name>.git/lfs/objects/<aa>/<bb>/<oid>`), so they are backed up, sized and removed with it. The batch API
 * and the basic transfers are served beside smart HTTP (`git/http.ts`), which has checked the credential and the repo:
 * a download needs what a fetch needs, an upload what a push needs. A content is stored only when its SHA-256 and size
 * are the ones named; contents no commit points to any more stay. The lock API is not served.
 */
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { readBody } from './request-body.js';
import { LFS_MEDIA_TYPE, LfsError, type LfsOperation, type LfsPointer } from './lfs-upstream.js';

/** A batch request names at most this many files (git-lfs sends 100). */
const BATCH_MAX = 1000;
const BATCH_MAX_BYTES = 1 << 20;
/** An upload a stopped master left behind is removed by a later upload. */
const STALE_UPLOAD_MS = 24 * 3_600_000;
const OID = /^[0-9a-f]{64}$/;

export class LfsStore {
  /** `repoDir`: the bare repo; it must exist (it is never created here, a removed repo stays removed). */
  constructor(private readonly repoDir: string) {}

  private path(oid: string): string {
    if (!OID.test(oid)) throw new LfsError(422, 'not a SHA-256 object id');
    return join(this.repoDir, 'lfs', 'objects', oid.slice(0, 2), oid.slice(2, 4), oid);
  }

  /** The stored size, or undefined. */
  async size(oid: string): Promise<number | undefined> {
    const st = await stat(this.path(oid)).catch(() => undefined);
    return st?.isFile() ? st.size : undefined;
  }

  read(oid: string, range?: { start: number; end: number }): Readable {
    return createReadStream(this.path(oid), range);
  }

  readAll(oid: string): Promise<Buffer> {
    return readFile(this.path(oid));
  }

  /** Every stored content. */
  async list(): Promise<LfsPointer[]> {
    const root = join(this.repoDir, 'lfs', 'objects');
    const out: LfsPointer[] = [];
    for (const name of (await readdir(root, { recursive: true }).catch(() => [])).sort()) {
      const oid = name.split('/').pop()!;
      const size = OID.test(oid) ? await this.size(oid) : undefined;
      if (size !== undefined) out.push({ oid, size });
    }
    return out;
  }

  /** Stores `body`; refused (nothing kept) unless it is exactly the content the pointer names. */
  async put(pointer: LfsPointer, body: Readable): Promise<void> {
    const path = this.path(pointer.oid);
    const incoming = await this.dir('lfs', 'incoming');
    await dropStale(incoming);
    const tmp = join(incoming, `${pointer.oid}-${randomBytes(6).toString('hex')}`);
    const hash = createHash('sha256');
    let size = 0;
    const check = new Transform({
      transform(chunk: Buffer, _enc, done) {
        size += chunk.length;
        if (size > pointer.size) return done(new LfsError(422, 'the file is larger than the size named'));
        hash.update(chunk);
        done(null, chunk);
      },
    });
    try {
      // A refused upload must not destroy the request: its client would never get the answer.
      await pipeline(
        body.iterator({ destroyOnReturn: false }),
        check,
        createWriteStream(tmp, { mode: 0o600, flush: true }),
      );
      if (size !== pointer.size) throw new LfsError(422, 'the file is smaller than the size named');
      if (hash.digest('hex') !== pointer.oid) throw new LfsError(422, 'the file is not the one its SHA-256 names');
      await this.dir('lfs', 'objects', pointer.oid.slice(0, 2), pointer.oid.slice(2, 4));
      await rename(tmp, path);
    } catch (err) {
      await rm(tmp, { force: true });
      if ((err as NodeJS.ErrnoException).code === 'ENOSPC') throw new LfsError(507, "the master's disk is full");
      throw err;
    }
  }

  /** Makes a directory below the repo's one by one: a repo removed meanwhile is not made again. */
  private async dir(...parts: string[]): Promise<string> {
    let dir = this.repoDir;
    for (const p of parts) {
      dir = join(dir, p);
      await mkdir(dir, { mode: 0o700 }).catch((err: NodeJS.ErrnoException) => {
        if (err.code === 'ENOENT') throw new LfsError(404, 'repository not found');
        if (err.code !== 'EEXIST') throw err;
      });
    }
    return dir;
  }
}

async function dropStale(dir: string): Promise<void> {
  for (const name of await readdir(dir).catch(() => [])) {
    const st = await stat(join(dir, name)).catch(() => undefined);
    if (st && Date.now() - st.mtimeMs > STALE_UPLOAD_MS) await rm(join(dir, name), { force: true });
  }
}

/** `/info/lfs/objects/batch` or `/info/lfs/objects/<oid>/<size>`, the part of the path after `<name>.git`. */
export const LFS_REST = /^\/info\/lfs\/objects\/(?:batch|([0-9a-f]{64})\/(\d{1,15}))$/;

/** Serves one LFS request; `access` says whether the caller may read or write the repo (else it answered already). */
export async function serveLfsStore(
  request: FastifyRequest,
  reply: FastifyReply,
  store: LfsStore,
  access: (operation: LfsOperation) => Promise<boolean>,
): Promise<FastifyReply> {
  const { pathname } = new URL(request.url, 'http://x');
  const [, oid, size] = LFS_REST.exec(pathname.replace(/^\/git\/[^/]+\.git/, '')) as unknown as [
    string,
    string?,
    string?,
  ];
  const say = (status: number, message: string) =>
    reply.code(status).type(LFS_MEDIA_TYPE).send(JSON.stringify({ message }));
  const body = (request.body as Readable | undefined) ?? request.raw;
  /** Refused: the rest of the body is read, or the client never finishes sending. */
  const drop = () => {
    body.resume();
    return reply;
  };
  try {
    if (!oid) {
      if (request.method !== 'POST') return say(405, 'method not allowed');
      if (!(await access('download'))) return drop();
      const { body: text, over } = await readBody(body, BATCH_MAX_BYTES);
      if (over) throw new LfsError(413, 'the batch request is too long');
      const { operation, objects } = parseBatch(text.toString('utf8'));
      if (operation === 'upload' && !(await access('upload'))) return reply;
      const root = `${request.protocol}://${request.host}${pathname.slice(0, -'batch'.length)}`;
      const answer = [];
      for (const o of objects) {
        const stored = await store.size(o.oid);
        const has = stored === o.size;
        if (operation === 'download' && !has) {
          answer.push({ ...o, error: { code: 404, message: 'the repo has no such Git LFS file' } });
          continue;
        }
        const href = `${root}${o.oid}/${o.size}`;
        const action = { [operation]: { href, header: { Authorization: request.headers.authorization } } };
        // No action on an upload = the file is there already.
        answer.push(operation === 'upload' && has ? o : { ...o, authenticated: true, actions: action });
      }
      return reply
        .type(LFS_MEDIA_TYPE)
        .send(JSON.stringify({ transfer: 'basic', hash_algo: 'sha256', objects: answer }));
    }
    const object = { oid, size: Number(size) };
    if (request.method === 'PUT') {
      if (!(await access('upload'))) return drop();
      const length = request.headers['content-length'];
      if (length !== undefined && Number(length) !== object.size)
        throw new LfsError(422, 'the size differs from the one named');
      if ((await store.size(oid)) === object.size) body.resume();
      else await store.put(object, body);
      return reply.code(200).send();
    }
    if (request.method !== 'GET') return say(405, 'method not allowed');
    if (!(await access('download'))) return reply;
    if ((await store.size(oid)) !== object.size) return say(404, 'the repo has no such Git LFS file');
    void reply.type('application/octet-stream').header('accept-ranges', 'bytes');
    // git-lfs resumes a download with `bytes=<start>-<end>`.
    const m = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range ?? '');
    if (!m) return reply.header('content-length', object.size).send(store.read(oid));
    const start = Number(m[1]);
    const end = Math.min(m[2] ? Number(m[2]) : Infinity, object.size - 1);
    if (start > end) return reply.code(416).header('content-range', `bytes */${object.size}`).send();
    return reply
      .code(206)
      .header('content-range', `bytes ${start}-${end}/${object.size}`)
      .header('content-length', end - start + 1)
      .send(store.read(oid, { start, end }));
  } catch (err) {
    body.resume();
    if (err instanceof LfsError) return say(err.status, err.message);
    request.log.warn({ err }, 'Git LFS request failed');
    return say(500, 'the Git LFS file could not be stored or read');
  }
}

function parseBatch(text: string): { operation: LfsOperation; objects: LfsPointer[] } {
  const bad = () => new LfsError(422, 'not a valid Git LFS batch request (basic transfers, sha256)');
  let asked: {
    operation?: unknown;
    transfers?: unknown;
    hash_algo?: unknown;
    objects?: ({ oid?: unknown; size?: unknown } | null)[];
  } | null;
  try {
    asked = JSON.parse(text) as typeof asked;
  } catch {
    throw bad();
  }
  if (!asked || (asked.operation !== 'download' && asked.operation !== 'upload')) throw bad();
  if (Array.isArray(asked.transfers) && !asked.transfers.includes('basic')) throw bad();
  if (asked.hash_algo !== undefined && asked.hash_algo !== 'sha256') throw bad();
  if (!Array.isArray(asked.objects) || asked.objects.length > BATCH_MAX) throw bad();
  const objects = asked.objects.map((o) => {
    if (typeof o?.oid !== 'string' || !OID.test(o.oid) || !Number.isSafeInteger(o.size) || Number(o.size) < 0)
      throw bad();
    return { oid: o.oid, size: Number(o.size) };
  });
  return { operation: asked.operation, objects };
}
