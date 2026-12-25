/**
 * Git LFS in post-run git (task VM-2410). A commit holds only a pointer to a file kept in Git LFS; its contents lie in
 * the session's `.git/lfs/objects` and are normally uploaded by the pre-push hook of git-lfs, which the node never runs
 * (hooks of an untrusted repo). So the node links the session's contents into its staging repo when it imports the
 * branch, and before the push uploads them itself, or refuses the push when it cannot.
 *
 * Repos pushed through the master's git proxy (task VM-2888) are uploaded without git-lfs: it does not know git's
 * `http.curloptResolve`, by which the node reaches the proxy under the name in the master's certificate.
 */
import { createHash } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { copyFile, link, lstat, mkdir, readdir, rm } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { LookupFunction } from 'node:net';
import { join } from 'node:path';

/** git-lfs never takes a file of this size or more for a pointer. */
export const LFS_POINTER_MAX_BYTES = 1024;

const POINTER =
  /^version https:\/\/(?:git-lfs|hawser)\.github\.com\/spec\/v1\r?\n(?:ext-\d+-[^\n]*\n)*oid sha256:([0-9a-f]{64})\r?\nsize (\d+)\s*$/;

export interface LfsPointer {
  /** SHA-256 of the contents. */
  oid: string;
  size: number;
}

/** The pointer a blob consists of, or null for any other file (also one that merely contains a pointer). */
export function parseLfsPointer(text: string): LfsPointer | null {
  if (text.length >= LFS_POINTER_MAX_BYTES) return null;
  const m = POINTER.exec(text);
  return m ? { oid: m[1]!, size: Number(m[2]) } : null;
}

/** The blobs of `git cat-file --batch` output read as latin1 (one character per byte), by object id. */
export function parseCatFileBatch(out: string): Map<string, string> {
  const blobs = new Map<string, string>();
  let at = 0;
  while (at < out.length) {
    const eol = out.indexOf('\n', at);
    if (eol < 0) break;
    const [id, type, size] = out.slice(at, eol).split(' ');
    at = eol + 1;
    if (!/^\d+$/.test(size ?? '')) continue; // `<id> missing`
    if (type === 'blob') blobs.set(id!, out.slice(at, at + Number(size)));
    at += Number(size) + 1;
  }
  return blobs;
}

export function lfsObjectPath(gitDir: string, oid: string): string {
  return join(gitDir, 'lfs', 'objects', oid.slice(0, 2), oid.slice(2, 4), oid);
}

/**
 * Links the LFS contents of a session's `.git` into the staging repo (copied where the file system cannot link). Only
 * plain files below plain directories: a symlink could lead into another project. Sound only while the run cannot
 * swap entries (its container has exited or is frozen). Free when the session has no LFS contents.
 */
export async function importLfsObjects(gitDir: string, staging: string): Promise<void> {
  const plainDir = async (path: string) => (await lstat(path).catch(() => null))?.isDirectory() ?? false;
  if (!(await plainDir(join(gitDir, 'lfs')))) return;
  const root = join(gitDir, 'lfs', 'objects');
  if (!(await plainDir(root))) return;
  const dirs = async (path: string) =>
    (await readdir(path, { withFileTypes: true })).filter((e) => e.isDirectory() && /^[0-9a-f]{2}$/.test(e.name));
  for (const a of await dirs(root)) {
    for (const b of await dirs(join(root, a.name))) {
      const from = join(root, a.name, b.name);
      const to = join(staging, 'lfs', 'objects', a.name, b.name);
      let made = false;
      for (const file of await readdir(from, { withFileTypes: true })) {
        if (!file.isFile() || !/^[0-9a-f]{64}$/.test(file.name)) continue;
        const target = join(to, file.name);
        if (await lstat(target).catch(() => null)) continue;
        if (!made) await mkdir(to, { recursive: true });
        made = true;
        await link(join(from, file.name), target).catch(() =>
          copyFile(join(from, file.name), target, constants.COPYFILE_FICLONE),
        );
      }
    }
  }
}

/**
 * Whether the staging repo holds the contents of a pointer. The file may still be the run's own (a hard link), so it is
 * checked against its id; one that does not match is dropped, and the next import takes the session's again.
 */
export async function hasLfsObject(staging: string, pointer: LfsPointer): Promise<boolean> {
  const path = lfsObjectPath(staging, pointer.oid);
  const st = await lstat(path).catch(() => null);
  if (!st) return false;
  if (st.isFile() && st.size === pointer.size) {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
    if (hash.digest('hex') === pointer.oid) return true;
  }
  await rm(path, { force: true });
  return false;
}

/** The master's git proxy as the node reaches it. */
export interface LfsProxy {
  /** `<proxy>/<repo>.git/info/lfs`. */
  endpoint: string;
  token: string;
  ca?: string;
  /** `<host>:<port>:<address>`, like git's `http.curloptResolve`. */
  resolve?: string;
}

const LFS_JSON = 'application/vnd.git-lfs+json';
/** A transfer may stand still this long. */
const IDLE_MS = 120_000;

/**
 * Uploads through the master's git proxy what the server lacks of `pointers`; `missing` are those whose contents the
 * staging repo has not. Throws with the reason when a file stays without its contents.
 */
export async function uploadLfsObjects(
  proxy: LfsProxy,
  staging: string,
  pointers: readonly LfsPointer[],
  missing: readonly LfsPointer[],
  timeoutMs?: number,
): Promise<void> {
  const signal = timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined;
  const absent = new Set(missing.map((p) => p.oid));
  const wanted = [...new Map(pointers.map((p) => [p.oid, p])).values()].map(({ oid, size }) => ({ oid, size }));
  for (let i = 0; i < wanted.length; i += 100) {
    const body = Buffer.from(
      JSON.stringify({ operation: 'upload', transfers: ['basic'], objects: wanted.slice(i, i + 100) }),
    );
    const answer = JSON.parse(
      await send(proxy, 'POST', `${proxy.endpoint}/objects/batch`, body, body.length, signal),
    ) as {
      objects: (LfsPointer & { actions?: { upload?: { href: string } }; error?: { message: string } })[];
    };
    const told = new Map(answer.objects.map((o) => [o.oid, o]));
    for (const { oid, size } of wanted.slice(i, i + 100)) {
      const object = told.get(oid);
      if (!object) throw new Error('the master did not answer for every file');
      if (object.error) throw new Error(object.error.message);
      const href = object.actions?.upload?.href;
      if (!href) continue; // the server has it
      if (absent.has(oid)) throw new Error('neither the session nor the server has the contents');
      if (new URL(href).origin !== new URL(proxy.endpoint).origin)
        throw new Error('the upload address is not the master');
      await send(proxy, 'PUT', href, createReadStream(lfsObjectPath(staging, oid)), size, signal);
    }
  }
}

function send(
  proxy: LfsProxy,
  method: string,
  href: string,
  body: Buffer | NodeJS.ReadableStream,
  length: number,
  signal?: AbortSignal,
): Promise<string> {
  const url = new URL(href);
  // `host:port:address`; an IPv6 address stands in brackets.
  const pinned = /^([^:]+):(\d+):\[?([^\]]+)\]?$/.exec(proxy.resolve ?? '');
  const port = url.port || (url.protocol === 'https:' ? '443' : '80');
  const address = pinned && pinned[1] === url.hostname && pinned[2] === port ? pinned[3]! : undefined;
  const lookup: LookupFunction = (_host, options, callback) => {
    const family = address!.includes(':') ? 6 : 4;
    if (options.all) (callback as unknown as (e: null, a: object[]) => void)(null, [{ address, family }]);
    else callback(null, address!, family);
  };
  return new Promise((resolve, reject) => {
    const req = (url.protocol === 'https:' ? httpsRequest : httpRequest)(
      url,
      {
        method,
        timeout: IDLE_MS,
        headers: {
          authorization: `Basic ${Buffer.from(`vibem-node:${proxy.token}`).toString('base64')}`,
          accept: LFS_JSON,
          'content-type': method === 'POST' ? LFS_JSON : 'application/octet-stream',
          'content-length': length,
        },
        ...(proxy.ca ? { ca: proxy.ca } : {}),
        ...(address ? { lookup } : {}),
        ...(signal ? { signal } : {}),
      },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (d: string) => (text += d));
        res.on('error', reject);
        res.on('end', () => {
          const status = res.statusCode ?? 0;
          if (status >= 200 && status < 300) return resolve(text);
          let why = '';
          try {
            why = String((JSON.parse(text) as { message?: unknown }).message ?? '');
          } catch {
            // the status says it
          }
          reject(new Error(why || `the master answered HTTP ${status}`));
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('the master did not answer in time')));
    req.on('error', reject);
    if (Buffer.isBuffer(body)) return void req.end(body);
    body.on('error', (err) => req.destroy(err));
    body.pipe(req);
  });
}
