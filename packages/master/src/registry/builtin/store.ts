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
 * a nested repository. Only sha256 digests. Garbage collection removes blobs no repository links any more.
 */
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream, type ReadStream } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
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

  /** Size of a blob the repository links (manifests count as blobs too), null when unknown there. */
  async blobSize(name: string, digest: string): Promise<number | null> {
    const hex = hexOf(digest);
    if (!(await exists(this.layerLink(name, hex))) && !(await exists(this.revisionLink(name, hex)))) return null;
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

  /** Appends a chunk; `start` (from Content-Range) must be the current size. */
  async append(name: string, uuid: string, body: Readable, start?: number): Promise<UploadState> {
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
  async finish(name: string, uuid: string, digest: string): Promise<number> {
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
    if (await exists(target)) await rm(path, { force: true });
    else await rename(path, target);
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
    if (!(await exists(target))) {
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
        hexOf(m.digest);
        if (!(await exists(this.revisionLink(name, hexOf(m.digest))))) missing.push(m.digest);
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
    if (!reference.includes(':')) await this.link(this.tagLink(name, reference), `sha256:${hex}`);
    return `sha256:${hex}`;
  }

  /** Deletes a manifest by digest with every tag on it, or only a tag. False when neither is there. */
  async deleteManifest(name: string, reference: string): Promise<boolean> {
    if (!reference.includes(':')) {
      const link = this.tagLink(name, reference);
      if (!(await exists(link))) return false;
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
  async repositories(): Promise<string[]> {
    const out: string[] = [];
    const walk = async (dir: string, prefix: string[]): Promise<void> => {
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (!e.isDirectory()) continue;
        if (e.name === '_manifests') {
          if (prefix.length > 0) out.push(prefix.join('/'));
        } else if (!e.name.startsWith('_')) await walk(join(dir, e.name), [...prefix, e.name]);
      }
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
   * Garbage collection (VM-209 cleanup applied to the built-in registry): per repository, blob links no manifest of
   * it references go; then blobs no repository links go; then abandoned uploads. Only things older than `graceMs`
   * (default 1 h): a push in progress links its layers before its manifest arrives.
   */
  async collect(opts: { now?: number; graceMs?: number } = {}): Promise<{ blobs: number; bytes: number }> {
    const now = opts.now ?? Date.now();
    const grace = opts.graceMs ?? 3_600_000;
    const old = async (path: string) => {
      const s = await stat(path).catch(() => null);
      return s !== null && now - s.mtimeMs > grace;
    };
    const live = new Set<string>();
    for (const name of await this.repositories()) {
      const refs = new Set<string>();
      const revDir = join(this.repoDir(name), '_manifests', 'revisions');
      for (const hex of await readdir(revDir).catch(() => [] as string[])) {
        refs.add(hex);
        const body = await readFile(this.blobPath(hex), 'utf8').catch(() => null);
        if (!body) continue;
        try {
          const doc = JSON.parse(body) as { config?: { digest?: string }; layers?: { digest?: string }[] };
          for (const d of [doc.config?.digest, ...(doc.layers ?? []).map((l) => l.digest)]) {
            const m = typeof d === 'string' ? DIGEST_RE.exec(d) : null;
            if (m) refs.add(m[1]!);
          }
        } catch {
          /* not JSON: nothing referenced */
        }
      }
      const layerDir = join(this.repoDir(name), '_layers');
      for (const hex of await readdir(layerDir).catch(() => [] as string[])) {
        if (refs.has(hex) || !(await old(join(layerDir, hex)))) live.add(hex);
        else await rm(join(layerDir, hex), { force: true });
      }
      for (const hex of refs) live.add(hex);
    }
    // Repositories without manifests (a push that never finished) keep their fresh links alive.
    const walkLayers = async (dir: string): Promise<void> => {
      for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
        if (!e.isDirectory()) continue;
        if (e.name === '_layers') {
          for (const hex of await readdir(join(dir, e.name)).catch(() => [] as string[])) {
            if (live.has(hex)) continue;
            if (await old(join(dir, e.name, hex))) await rm(join(dir, e.name, hex), { force: true });
            else live.add(hex);
          }
        } else if (e.name !== '_manifests') await walkLayers(join(dir, e.name));
      }
    };
    await walkLayers(join(this.dir, 'repositories'));
    let blobs = 0;
    let bytes = 0;
    const root = join(this.dir, 'blobs', 'sha256');
    for (const shard of await readdir(root).catch(() => [] as string[])) {
      for (const hex of await readdir(join(root, shard)).catch(() => [] as string[])) {
        if (live.has(hex)) continue;
        const path = join(root, shard, hex);
        const s = await stat(path).catch(() => null);
        if (!s || now - s.mtimeMs <= grace) continue;
        await rm(path, { force: true });
        blobs++;
        bytes += s.size;
      }
    }
    const up = join(this.dir, 'uploads');
    for (const f of await readdir(up).catch(() => [] as string[])) {
      if (await old(join(up, f))) await rm(join(up, f), { force: true });
    }
    return { blobs, bytes };
  }

  /** Refreshes a link's time (tests; a re-push of an existing blob). */
  async touch(path: string, at: Date): Promise<void> {
    await utimes(path, at, at);
  }
}

const MANIFEST_TYPES_IMAGE = 'application/vnd.oci.image.manifest.v1+json';
const MANIFEST_TYPES_INDEX = 'application/vnd.oci.image.index.v1+json';
