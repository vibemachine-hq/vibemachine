/**
 * Facts of a build's file (SPEC §17.47, task VM-3141): what an APK, an npm tarball, a Python wheel or sdist and a
 * Debian package say about themselves. The format is told by the content, not by the name. The files are untrusted:
 * only the parts that are needed are read, each within a limit checked against the bytes that really come out, and
 * nothing is written or run. {@link readFacts} never throws: a file it cannot read has no facts.
 */
import { promisify } from 'node:util';
import { createGunzip, gunzip, zstdDecompress } from 'node:zlib';
import { Readable } from 'node:stream';
import type { ArtifactStore, BuildFacts } from '@vibem/shared';
import { archiveText, zipDirectory, zipEntries, zipSmallContent, type ZipEntry } from '@vibem/shared/archive';
// CommonJS: plain Node finds no named exports in it (vitest does).
import xz from 'xz-decompress';
import { tarEntries, type TarEntry } from '../../archive/tar.js';
import { isBinaryXml, readAndroidManifest } from './android-manifest.js';
import { apkSigners } from './apk-signers.js';
import { storedSource, type FactSource } from './source.js';

const MiB = 1024 * 1024;
const LIMITS = {
  /** The list of a zip's files. */
  directory: 16 * MiB,
  entries: 100_000,
  /** One metadata file, unpacked. */
  metadata: 4 * MiB,
  /** What a `.tar.gz` may unpack to until its metadata was found. */
  unpacked: 256 * MiB,
  /** A Debian control archive, packed and unpacked. */
  control: 8 * MiB,
};
export const FACTS_TIMEOUT_MS = 30_000;

/** One line of readable text, or null. */
function clean(value: unknown, max = 200): string | null {
  if (typeof value !== 'string') return null;
  const text = value.replace(/\p{C}+/gu, ' ').trim();
  return text ? text.slice(0, max) : null;
}

/** The first value of each `Name: value` line up to the first empty line (Python metadata, Debian control). */
function fields(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    if (line === '') break;
    const m = /^([A-Za-z][A-Za-z0-9-]*):[ \t]*(.*)$/.exec(line);
    if (m && !out.has(m[1]!.toLowerCase())) out.set(m[1]!.toLowerCase(), m[2]!);
  }
  return out;
}

function pythonFacts(format: 'wheel' | 'sdist', metadata: string): BuildFacts | null {
  const f = fields(metadata);
  if (!f.has('metadata-version')) return null;
  const requires = clean(f.get('requires-python'));
  return {
    format,
    name: clean(f.get('name')),
    version: clean(f.get('version')),
    ...(requires ? { requires: `python ${requires}` } : {}),
  };
}

function npmFacts(text: string): BuildFacts | null {
  const p = JSON.parse(text) as { name?: unknown; version?: unknown; engines?: { node?: unknown } } | null;
  const name = clean(p?.name);
  if (!name) return null;
  const node = clean(p?.engines?.node);
  return { format: 'npm', name, version: clean(p?.version), ...(node ? { requires: `node ${node}` } : {}) };
}

async function zipFacts(file: FactSource): Promise<BuildFacts | null> {
  const directory = await zipDirectory(file, file.size, LIMITS.directory);
  let manifest: ZipEntry | undefined;
  let metadata: ZipEntry | undefined;
  let wheel: ZipEntry | undefined;
  const signatures: ZipEntry[] = [];
  const abis = new Set<string>();
  let seen = 0;
  for (const e of zipEntries(directory.data)) {
    if (++seen > LIMITS.entries) throw new Error('too many files');
    if (e.name === 'AndroidManifest.xml') manifest ??= e;
    else if (/^[^/]+\.dist-info\/METADATA$/.test(e.name)) metadata ??= e;
    else if (/^[^/]+\.dist-info\/WHEEL$/.test(e.name)) wheel ??= e;
    else if (/^META-INF\/[^/]+\.(?:RSA|DSA|EC)$/i.test(e.name)) signatures.push(e);
    const abi = /^lib\/([a-z0-9_-]{1,40})\/[^/]+\.so$/.exec(e.name)?.[1];
    if (abi && abis.size < 20) abis.add(abi);
  }
  const text = async (e: ZipEntry) => archiveText(await zipSmallContent(file, e, LIMITS.metadata));
  if (manifest) {
    const xml = await zipSmallContent(file, manifest, LIMITS.metadata);
    if (!isBinaryXml(xml)) return null;
    const m = readAndroidManifest(xml);
    // An app whose signature cannot be read still has a name and a version.
    const signers = await apkSigners(file, directory.at, signatures).catch(() => []);
    return {
      format: 'apk',
      name: clean(m.package),
      version: clean(m.versionName),
      ...(m.versionCode !== null ? { version_code: m.versionCode } : {}),
      ...(m.minSdk !== null ? { min_sdk: m.minSdk } : {}),
      abis: [...abis].sort(),
      signers,
    };
  }
  if (metadata && wheel) {
    const facts = pythonFacts('wheel', await text(metadata));
    const tags = [...(await text(wheel)).matchAll(/^Tag:[ \t]*(\S+)[ \t]*\r?$/gm)].map((m) => m[1]!.split('-').pop()!);
    const architecture = clean([...new Set(tags)].join(', '));
    return facts && { ...facts, ...(architecture ? { architecture } : {}) };
  }
  return null;
}

async function entryText(e: TarEntry): Promise<string> {
  if (e.size > LIMITS.metadata) throw new Error('a metadata file is too large');
  const parts: Buffer[] = [];
  for await (const part of e.content) parts.push(part);
  return archiveText(Buffer.concat(parts));
}

const isFile = (e: TarEntry) => (e.type === '0' || e.type === '7') && !e.sparse;

async function tarGzFacts(file: FactSource): Promise<BuildFacts | null> {
  const raw = Readable.from(file.stream(0, file.size), { objectMode: false });
  const unzip = createGunzip();
  raw.on('error', (err) => unzip.destroy(err));
  let unpacked = 0;
  const limited = async function* () {
    for await (const chunk of raw.pipe(unzip) as AsyncIterable<Buffer>) {
      unpacked += chunk.length;
      if (unpacked > LIMITS.unpacked) throw new Error('it unpacks to too much');
      yield chunk;
    }
  };
  let headers = 0;
  const count = () => {
    if (++headers > LIMITS.entries) throw new Error('too many files');
  };
  try {
    for await (const e of tarEntries(limited(), count)) {
      if (!isFile(e)) continue;
      const path = e.path.replace(/^\.\//, '');
      if (path === 'package/package.json') return npmFacts(await entryText(e));
      if (/^[^/]+\/PKG-INFO$/.test(path)) return pythonFacts('sdist', await entryText(e));
    }
    return null;
  } finally {
    raw.destroy();
    unzip.destroy();
  }
}

/** Unpacks the control archive of a Debian package by the ending of its name. */
async function control(name: string, data: Buffer): Promise<Buffer> {
  const maxOutputLength = LIMITS.control;
  if (name === 'control.tar') return data;
  if (name === 'control.tar.gz') return promisify(gunzip)(data, { maxOutputLength });
  if (name === 'control.tar.zst') return promisify(zstdDecompress)(data, { maxOutputLength });
  if (name !== 'control.tar.xz') throw new Error('an unknown compression');
  const parts: Uint8Array[] = [];
  let size = 0;
  const input = new Blob([new Uint8Array(data)]).stream();
  for await (const part of new xz.XzReadableStream(input) as unknown as AsyncIterable<Uint8Array>) {
    size += part.byteLength;
    if (size > LIMITS.control) throw new Error('it unpacks to too much');
    // The decoder reuses its buffer.
    parts.push(part.slice());
  }
  return Buffer.concat(parts);
}

async function debFacts(file: FactSource): Promise<BuildFacts | null> {
  // `ar`: a header of 60 bytes before each member; the control archive is the second or third.
  for (let at = 8, n = 0; n < 5; n++) {
    const h = await file.bytes(at, 60);
    if (h.length < 60 || h.toString('latin1', 58, 60) !== '`\n') throw new Error('a member without a header');
    const name = h.toString('latin1', 0, 16).trim().replace(/\/$/, '');
    const size = Number(h.toString('latin1', 48, 58).trim());
    if (!Number.isSafeInteger(size) || size < 0) throw new Error('a member without a size');
    if (name.startsWith('control.tar')) {
      if (size > LIMITS.control) throw new Error('the control archive is too large');
      const tar = await control(name, await file.bytes(at + 60, size));
      for await (const e of tarEntries(Readable.from([tar], { objectMode: true }) as AsyncIterable<Buffer>)) {
        if (!isFile(e) || e.path.replace(/^\.\//, '') !== 'control') continue;
        const f = fields(await entryText(e));
        const architecture = clean(f.get('architecture'));
        return {
          format: 'deb',
          name: clean(f.get('package')),
          version: clean(f.get('version')),
          ...(architecture ? { architecture } : {}),
        };
      }
      return null;
    }
    at += 60 + size + (size % 2);
  }
  return null;
}

/** The facts of a file; throws for a damaged one. */
export async function factsOf(file: FactSource): Promise<BuildFacts | null> {
  const magic = await file.bytes(0, 8);
  if (magic.toString('latin1', 0, 4) === 'PK\x03\x04') return zipFacts(file);
  if (magic[0] === 0x1f && magic[1] === 0x8b) return tarGzFacts(file);
  if (magic.toString('latin1') === '!<arch>\n') return debFacts(file);
  return null;
}

/** The facts of a stored file, or null: damaged, too large, too slow or of a format it does not know. */
export async function readFacts(
  store: ArtifactStore,
  file: { store_ref: string; size: number },
  onError: (err: unknown) => void = () => {},
): Promise<BuildFacts | null> {
  try {
    return await factsOf(storedSource(store, file.store_ref, file.size, AbortSignal.timeout(FACTS_TIMEOUT_MS)));
  } catch (err) {
    onError(err);
    return null;
  }
}
