/**
 * Storage of the built-in container registry (task VM-292, SPEC §17.40): blobs content-addressed under
 * `<dataDir>/registry` and per-repository links, like registry:2 lays them out (written from scratch):
 *
 * ```
 * blobs/sha256/<2 hex>/<64 hex>                 content (layers, configs and manifests)
 * uploads/<uuid>  uploads/<uuid>.json           an upload in progress and its repository
 * repositories/<name>/_layers/<64 hex>          the blob is part of the repository
 * repositories/<name>/_manifests/revisions/<64 hex>   a manifest of the repository; content = its media type
 * repositories/<name>/_manifests/tags/<tag>     content = the tag's digest
 * ```
 *
 * Names follow the distribution spec's grammar (no `..`, no leading `_`), so `_layers`/`_manifests` never clash with
 * a nested repository. Only sha256 digests.
 *
 * Garbage collection ({@link RegistryStore.collect}) starts from the tags. A link's or blob's mtime is the last time a
 * push used it; what a push used within the grace time stays. The collection checks the time and deletes in one
 * synchronous step, and {@link renew} is one too, so a push never hears "exists" about something that goes right then.
 */
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream, rmSync, statSync, utimesSync, type ReadStream } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { Readable } from 'node:stream';

export const NAME_RE = /^[a-z0-9]+(?:(?:\.|_|__|-+)[a-z0-9]+)*(?:\/[a-z0-9]+(?:(?:\.|_|__|-+)[a-z0-9]+)*)*$/;
export const TAG_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;
export const DIGEST_RE = /^sha256:([a-f0-9]{64})$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Largest manifest accepted (registry:2 uses 4 MiB too). */
export const MAX_MANIFEST_BYTES = 4 * 1024 * 1024;

export const MANIFEST_TYPES = new Set([
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
]);

/** A distribution-spec error (`{errors: [{code, message}]}` with an HTTP status). */
export class RegistryError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly detail?: unknown,
  ) {
    super(message);
    this.name = 'RegistryError';
  }
}

export const validName = (name: string): boolean => name.length <= 255 && NAME_RE.test(name);

const hexOf = (digest: string): string => {
  const m = DIGEST_RE.exec(digest);
  if (m) return m[1]!;
  const other = /^[a-z0-9]+(?:[+._-][a-z0-9]+)*:[a-zA-Z0-9=_-]+$/.test(digest) && !digest.startsWith('sha256:');
  throw new RegistryError(
    400,
    other ? 'UNSUPPORTED' : 'DIGEST_INVALID',
    `invalid or unsupported digest ${digest.slice(0, 80)} (only sha256)`,
  );
};

const exists = async (path: string): Promise<boolean> => {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
};

const isMissing = (err: unknown): boolean =>
  ['ENOENT', 'ENOTDIR'].includes((err as NodeJS.ErrnoException | null)?.code ?? '');

/** `undefined` for a path that is not there; any other error is thrown (the collection must not take it for "empty"). */
const ifThere = async <T>(read: Promise<T>): Promise<T | undefined> => {
  try {
    return await read;
  } catch (err) {
    if (isMissing(err)) return undefined;
    throw err;
  }
};

/** Sets the time of a link or blob to now: a push uses it. False when it is not there. */
const renew = (path: string): boolean => {
  const now = new Date();
  try {
    utimesSync(path, now, now);
    return true;
  } catch (err) {
    if (isMissing(err)) return false;
    throw err;
  }
};

export interface StoredManifest {
  digest: string;
  mediaType: string;
  body: Buffer;
}

export interface UploadState {
  uuid: string;
  name: string;
  size: number;
}

export class RegistryStore {
  /** Uploads a request is writing or completing right now (requests per uuid): never abandoned, however slow. */
  private readonly writing = new Map<string, number>();

  constructor(readonly dir: string) {}

  private blobPath(hex: string): string {
    return join(this.dir, 'blobs', 'sha256', hex.slice(0, 2), hex);
  }
  private repoDir(name: string): string {
    if (!validName(name)) throw new RegistryError(400, 'NAME_INVALID', `invalid repository name ${name.slice(0, 80)}`);
    return join(this.dir, 'repositories', ...name.split('/'));
  }
  private layerLink(name: string, hex: string): string {
    return join(this.repoDir(name), '_layers', hex);
  }
  private revisionLink(name: string, hex: string): string {
    return join(this.repoDir(name), '_manifests', 'revisions', hex);
  }
  private tagLink(name: string, tag: string): string {
    if (!TAG_RE.test(tag)) throw new RegistryError(400, 'TAG_INVALID', `invalid tag ${tag.slice(0, 80)}`);
    return join(this.repoDir(name), '_manifests', 'tags', tag);
  }
  private uploadPath(uuid: string): string {
    if (!UUID_RE.test(uuid)) throw new RegistryError(404, 'BLOB_UPLOAD_UNKNOWN', 'unknown upload');
    return join(this.dir, 'uploads', uuid);
  }

  private async link(path: string, content = ''): Promise<void> {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content);
  }

  // --- blobs ---------------------------------------------------------------------------------------------------

  /**
   * Size of a blob the repository links (manifests count as blobs too), null when unknown there. A push that hears a
   * size skips the blob, so asking renews it for the garbage collection; `renewed: false` for a mere reader.
   */
  async blobSize(name: string, digest: string, opts: { renewed?: boolean } = {}): Promise<number | null> {
    const hex = hexOf(digest);
    const links = [this.layerLink(name, hex), this.revisionLink(name, hex)];
    if (opts.renewed ?? true) {
      if (links.filter(renew).length === 0 || !renew(this.blobPath(hex))) return null;
    } else if (!(await exists(links[0]!)) && !(await exists(links[1]!))) return null;
    try {
      return (await stat(this.blobPath(hex))).size;
    } catch {
      return null;
    }
  }

  /** A read stream of a blob (`start`/`end` inclusive for a range). */
  readBlob(digest: string, range?: { start: number; end: number }): ReadStream {
    return createReadStream(this.blobPath(hexOf(digest)), range ?? {});
  }

  /** Removes the repository's link to a blob (the content goes at the next garbage collection). */
  async deleteBlob(name: string, digest: string): Promise<boolean> {
    const link = this.layerLink(name, hexOf(digest));
    if (!(await exists(link))) return false;
    await rm(link, { force: true });
    return true;
  }

  /** Cross-repository mount: links an existing blob of `from` into `name`; false when `from` does not have it. */
  async mount(name: string, digest: string, from: string): Promise<boolean> {
    if (!validName(from)) return false;
    const hex = hexOf(digest);
    if ((await this.blobSize(from, digest)) === null) return false;
    await this.link(this.layerLink(name, hex));
    return true;
  }

  // --- uploads -------------------------------------------------------------------------------------------------

  async startUpload(name: string): Promise<UploadState> {
    this.repoDir(name);
    const uuid = randomUUID();
    const path = this.uploadPath(uuid);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, '');
    await writeFile(`${path}.json`, JSON.stringify({ name }));
    return { uuid, name, size: 0 };
  }

  async upload(name: string, uuid: string): Promise<UploadState> {
    const path = this.uploadPath(uuid);
    try {
      const meta = JSON.parse(await readFile(`${path}.json`, 'utf8')) as { name?: unknown };
      if (meta.name !== name) throw new Error('other repository');
      return { uuid, name, size: (await stat(path)).size };
    } catch {
      throw new RegistryError(404, 'BLOB_UPLOAD_UNKNOWN', 'unknown upload');
    }
  }

  /** Runs `work` with the upload marked as being written, so that a garbage collection leaves it alone. */
  private async whileWriting<T>(uuid: string, work: () => Promise<T>): Promise<T> {
    this.writing.set(uuid, (this.writing.get(uuid) ?? 0) + 1);
    try {
      return await work();
    } finally {
      const left = this.writing.get(uuid)! - 1;
      if (left > 0) this.writing.set(uuid, left);
      else this.writing.delete(uuid);
    }
  }

  /** Appends a chunk; `start` (from Content-Range) must be the current size. */
  append(name: string, uuid: string, body: Readable, start?: number): Promise<UploadState> {
    return this.whileWriting(uuid, () => this.appendChunk(name, uuid, body, start));
  }

  private async appendChunk(name: string, uuid: string, body: Readable, start?: number): Promise<UploadState> {
    const state = await this.upload(name, uuid);
    if (start !== undefined && start !== state.size) {
      body.resume();
      throw new RegistryError(
        416,
        'BLOB_UPLOAD_INVALID',
        `chunk starts at ${start}, the upload has ${state.size} bytes`,
        {
          size: state.size,
        },
      );
    }
    await pipeline(body, createWriteStream(this.uploadPath(uuid), { flags: 'a' }));
    return this.upload(name, uuid);
  }

  /** Completes an upload: verifies the digest, moves the content into place and links it into the repository. */
  finish(name: string, uuid: string, digest: string): Promise<number> {
    return this.whileWriting(uuid, () => this.complete(name, uuid, digest));
  }

  private async complete(name: string, uuid: string, digest: string): Promise<number> {
    const hex = hexOf(digest);
    await this.upload(name, uuid);
    const path = this.uploadPath(uuid);
    const hash = createHash('sha256');
    await pipeline(createReadStream(path), hash);
    if (hash.digest('hex') !== hex) {
      throw new RegistryError(400, 'DIGEST_INVALID', 'the uploaded content does not match the digest');
    }
    const target = this.blobPath(hex);
    await mkdir(dirname(target), { recursive: true });
    if (renew(target)) await rm(path, { force: true });
    else {
      renew(path);
      await rename(path, target);
    }
    await rm(`${path}.json`, { force: true });
    await this.link(this.layerLink(name, hex));
    return (await stat(target)).size;
  }

  async cancelUpload(name: string, uuid: string): Promise<void> {
    await this.upload(name, uuid);
    const path = this.uploadPath(uuid);
    await rm(path, { force: true });
    await rm(`${path}.json`, { force: true });
  }

  /** Stores a whole blob from a buffer (monolithic POST, manifests). */
  private async putContent(body: Buffer): Promise<string> {
    const hex = createHash('sha256').update(body).digest('hex');
    const target = this.blobPath(hex);
    if (!renew(target)) {
      await mkdir(dirname(target), { recursive: true });
      const tmp = join(this.dir, 'uploads', `${randomUUID()}.tmp`);
      await mkdir(dirname(tmp), { recursive: true });
      await writeFile(tmp, body);
      await rename(tmp, target);
    }
    return hex;
  }

  // --- manifests -----------------------------------------------------------------------------------------------

  /** Resolves a tag or digest of the repository to its manifest, null when unknown. */
  async manifest(name: string, reference: string): Promise<StoredManifest | null> {
    let hex: string;
    if (reference.includes(':')) hex = hexOf(reference);
    else {
      try {
        hex = hexOf((await readFile(this.tagLink(name, reference), 'utf8')).trim());
      } catch (err) {
        if (err instanceof RegistryError && err.code === 'TAG_INVALID') throw err;
        return null;
      }
    }
    let mediaType: string;
    try {
      mediaType = (await readFile(this.revisionLink(name, hex), 'utf8')).trim();
    } catch {
      return null;
    }
    try {
      return { digest: `sha256:${hex}`, mediaType, body: await readFile(this.blobPath(hex)) };
    } catch {
      return null;
    }
  }

  /**
   * Stores a manifest under a tag or its digest. Checks that it is JSON of a known media type and that everything it
   * references (config and layers, or the manifests of an index) is in the repository.
   */
  async putManifest(name: string, reference: string, body: Buffer, contentType: string | undefined): Promise<string> {
    this.repoDir(name);
    if (body.length > MAX_MANIFEST_BYTES) throw new RegistryError(413, 'SIZE_INVALID', 'manifest too large');
    let doc: {
      mediaType?: unknown;
      schemaVersion?: unknown;
      config?: { digest?: unknown };
      layers?: { digest?: unknown; urls?: unknown }[];
      manifests?: { digest?: unknown }[];
    };
    try {
      doc = JSON.parse(body.toString('utf8')) as typeof doc;
    } catch {
      throw new RegistryError(400, 'MANIFEST_INVALID', 'the manifest is not JSON');
    }
    const declared = typeof doc.mediaType === 'string' ? doc.mediaType : undefined;
    const header = contentType?.split(';')[0]?.trim();
    const mediaType =
      header && MANIFEST_TYPES.has(header)
        ? header
        : (declared ?? (Array.isArray(doc.manifests) ? MANIFEST_TYPES_INDEX : MANIFEST_TYPES_IMAGE));
    if (!MANIFEST_TYPES.has(mediaType)) {
      throw new RegistryError(400, 'MANIFEST_INVALID', `unsupported manifest media type ${mediaType.slice(0, 100)}`);
    }
    if (doc.schemaVersion !== 2) throw new RegistryError(400, 'MANIFEST_INVALID', 'schemaVersion must be 2');
    const isIndex = mediaType.endsWith('index.v1+json') || mediaType.endsWith('manifest.list.v2+json');
    const missing: string[] = [];
    if (isIndex) {
      if (!Array.isArray(doc.manifests)) throw new RegistryError(400, 'MANIFEST_INVALID', 'an index needs manifests');
      for (const m of doc.manifests) {
        if (typeof m.digest !== 'string') throw new RegistryError(400, 'MANIFEST_INVALID', 'a manifest without digest');
        if (!renew(this.revisionLink(name, hexOf(m.digest)))) missing.push(m.digest);
      }
    } else {
      if (typeof doc.config?.digest !== 'string' || !Array.isArray(doc.layers)) {
        throw new RegistryError(400, 'MANIFEST_INVALID', 'an image manifest needs config and layers');
      }
      const refs = [doc.config.digest, ...doc.layers.filter((l) => !Array.isArray(l.urls)).map((l) => l.digest)];
      for (const d of refs) {
        if (typeof d !== 'string') throw new RegistryError(400, 'MANIFEST_INVALID', 'a layer without digest');
        if ((await this.blobSize(name, d)) === null) missing.push(d);
      }
    }
    if (missing.length > 0) {
      throw new RegistryError(400, 'MANIFEST_BLOB_UNKNOWN', `the manifest references unknown blobs`, {
        digests: missing.slice(0, 20),
      });
    }
    const hex = createHash('sha256').update(body).digest('hex');
    if (reference.includes(':') && hexOf(reference) !== hex) {
      throw new RegistryError(400, 'DIGEST_INVALID', 'the manifest does not match the digest in the URL');
    }
    await this.putContent(body);
    await this.link(this.revisionLink(name, hex), mediaType);
    if (!reference.includes(':')) {
      await this.renewTagged(name, reference);
      await this.link(this.tagLink(name, reference), `sha256:${hex}`);
    }
    return `sha256:${hex}`;
  }

  /** A client with push access asked for a manifest and may skip it now: the collection takes it as just pushed. */
  renewManifest(name: string, digest: string): boolean {
    return renew(this.revisionLink(name, hexOf(digest)));
  }

  /** The image a tag names loses the tag: whoever pulls it right now gets the grace time to end. */
  private async renewTagged(name: string, tag: string): Promise<void> {
    const digest = (await ifThere(readFile(this.tagLink(name, tag), 'utf8')))?.trim();
    if (digest && DIGEST_RE.test(digest)) this.renewManifest(name, digest);
  }

  /** Deletes a manifest by digest with every tag on it, or only a tag. False when neither is there. */
  async deleteManifest(name: string, reference: string): Promise<boolean> {
    if (!reference.includes(':')) {
      const link = this.tagLink(name, reference);
      if (!(await exists(link))) return false;
      await this.renewTagged(name, reference);
      await rm(link, { force: true });
      return true;
    }
    const hex = hexOf(reference);
    const rev = this.revisionLink(name, hex);
    if (!(await exists(rev))) return false;
    await rm(rev, { force: true });
    for (const tag of await this.tags(name)) {
      const link = this.tagLink(name, tag);
      if ((await readFile(link, 'utf8').catch(() => '')).trim() === `sha256:${hex}`) await rm(link, { force: true });
    }
    return true;
  }

  async tags(name: string): Promise<string[]> {
    try {
      return (await readdir(join(this.repoDir(name), '_manifests', 'tags'))).filter((t) => TAG_RE.test(t)).sort();
    } catch {
      return [];
    }
  }

  async hasRepository(name: string): Promise<boolean> {
    return exists(join(this.repoDir(name), '_manifests'));
  }

  /** Every repository with at least one manifest, sorted. */
  repositories(): Promise<string[]> {
    return this.repositoriesWith(['_manifests']);
  }

  /** The repositories with one of these folders, sorted. */
  private async repositoriesWith(folders: string[]): Promise<string[]> {
    const out: string[] = [];
    const walk = async (dir: string, prefix: string[]): Promise<void> => {
      const dirs = ((await ifThere(readdir(dir, { withFileTypes: true }))) ?? []).filter((e) => e.isDirectory());
      if (prefix.length > 0 && dirs.some((e) => folders.includes(e.name))) out.push(prefix.join('/'));
      for (const e of dirs) if (!e.name.startsWith('_')) await walk(join(dir, e.name), [...prefix, e.name]);
    };
    await walk(join(this.dir, 'repositories'), []);
    return out.sort();
  }

  // --- usage and garbage collection ----------------------------------------------------------------------------

  /** Bytes and count of the stored blobs (what the registry takes on disk, uploads in progress aside). */
  async usage(): Promise<{ bytes: number; blobs: number }> {
    let bytes = 0;
    let blobs = 0;
    const root = join(this.dir, 'blobs', 'sha256');
    for (const shard of await readdir(root).catch(() => [] as string[])) {
      for (const f of await readdir(join(root, shard)).catch(() => [] as string[])) {
        const s = await stat(join(root, shard, f)).catch(() => null);
        if (s?.isFile()) {
          bytes += s.size;
          blobs++;
        }
      }
    }
    return { bytes, blobs };
  }

  /**
   * Garbage collection (VM-209 cleanup applied to the built-in registry; VM-2444). Abandoned uploads go first: those
   * that got no data for `graceMs` (default 1 h). Then, per repository, the manifests nothing needs (no tag names
   * them, no index in use lists them) and the links of blobs no manifest left references; then the blobs no
   * repository links. Only what no push used within `graceMs`: a push sends its layers before its manifest, and the
   * images of an index before the index. A repository with an upload in progress is left alone altogether, because a
   * push that takes longer than `graceMs` has sent its other layers long ago.
   */
  async collect(opts: { now?: number; graceMs?: number } = {}): Promise<{ blobs: number; bytes: number }> {
    const now = opts.now ?? Date.now();
    const grace = opts.graceMs ?? 3_600_000;
    /** Size and age of a file, null when it is gone. Synchronous, see the head of this file. */
    const look = (path: string): { size: number; old: boolean } | null => {
      const s = statSync(path, { throwIfNoEntry: false });
      return s ? { size: s.size, old: now - s.mtimeMs > grace } : null;
    };
    /** Removes a file no push used lately; its size, or null when it stays (or is gone). */
    const removeOld = (path: string): number | null => {
      const s = look(path);
      if (!s?.old) return null;
      rmSync(path, { force: true });
      return s.size;
    };
    const list = async (dir: string): Promise<string[]> => (await ifThere(readdir(dir))) ?? [];

    const pushing = await this.collectUploads(look);
    const live = new Set<string>();
    for (const name of await this.repositoriesWith(['_manifests', '_layers'])) {
      const busy = pushing.has(name);
      const revisions = join(this.repoDir(name), '_manifests', 'revisions');
      const known = new Map<string, ManifestRefs>();
      const refsOf = async (hex: string): Promise<ManifestRefs> => {
        const refs = known.get(hex) ?? manifestRefs(await ifThere(readFile(this.blobPath(hex), 'utf8')));
        known.set(hex, refs);
        return refs;
      };
      if (!busy) {
        const needed = new Set<string>();
        const need = async (hex: string): Promise<void> => {
          if (needed.has(hex)) return;
          needed.add(hex);
          for (const part of (await refsOf(hex)).manifests) await need(part);
        };
        for (const tag of await list(join(this.repoDir(name), '_manifests', 'tags'))) {
          const target = await ifThere(readFile(join(this.repoDir(name), '_manifests', 'tags', tag), 'utf8'));
          const m = DIGEST_RE.exec(target?.trim() ?? '');
          if (m) await need(m[1]!);
        }
        const all = await list(revisions);
        for (const hex of all) if (look(join(revisions, hex))?.old === false) await need(hex);
        for (const hex of all) if (!needed.has(hex)) removeOld(join(revisions, hex));
      }
      // Listed again: a manifest renewed or pushed meanwhile is still there, and so its layers are needed.
      const used = new Set<string>();
      for (const hex of await list(revisions)) {
        used.add(hex);
        for (const blob of (await refsOf(hex)).blobs) used.add(blob);
      }
      const layers = join(this.repoDir(name), '_layers');
      for (const hex of await list(layers)) {
        if (busy || used.has(hex) || removeOld(join(layers, hex)) === null) live.add(hex);
      }
      for (const hex of used) live.add(hex);
    }
    let blobs = 0;
    let bytes = 0;
    const root = join(this.dir, 'blobs', 'sha256');
    for (const shard of await list(root)) {
      for (const hex of await list(join(root, shard))) {
        const size = live.has(hex) ? null : removeOld(join(root, shard, hex));
        if (size === null) continue;
        blobs++;
        bytes += size;
      }
    }
    return { blobs, bytes };
  }

  /**
   * Removes the abandoned uploads and answers the repositories with one in progress. An upload is as young as the newer
   * of its files: the state file keeps the time of the start, the data file has that of the last bytes.
   */
  private async collectUploads(look: (path: string) => { old: boolean } | null): Promise<Set<string>> {
    const dir = join(this.dir, 'uploads');
    const pushing = new Set<string>();
    const ids = new Set(((await ifThere(readdir(dir))) ?? []).map((f) => f.replace(/\.json$/, '')));
    for (const id of ids) {
      const files = [join(dir, id), join(dir, `${id}.json`)];
      if (!this.writing.has(id) && files.every((f) => look(f)?.old !== false)) {
        for (const f of files) rmSync(f, { force: true });
        continue;
      }
      const state = await ifThere(readFile(files[1]!, 'utf8'));
      const name = state && (parseJson(state) as { name?: unknown } | null)?.name;
      if (typeof name === 'string') pushing.add(name);
    }
    return pushing;
  }
}

/** What a manifest references, as hex: config and layers of an image, the manifests of an index. */
interface ManifestRefs {
  blobs: string[];
  manifests: string[];
}

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

function manifestRefs(body: string | undefined): ManifestRefs {
  type Ref = { digest?: unknown };
  const doc = (body ? parseJson(body) : null) as { config?: Ref; layers?: Ref[]; manifests?: Ref[] } | null;
  const hexes = (refs: (Ref | undefined)[]) =>
    refs.flatMap((r) => (typeof r?.digest === 'string' ? (DIGEST_RE.exec(r.digest)?.[1] ?? []) : []));
  return { blobs: hexes([doc?.config, ...(doc?.layers ?? [])]), manifests: hexes(doc?.manifests ?? []) };
}

const MANIFEST_TYPES_IMAGE = 'application/vnd.oci.image.manifest.v1+json';
const MANIFEST_TYPES_INDEX = 'application/vnd.oci.image.index.v1+json';
