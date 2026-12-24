/**
 * nixpkgs search and update preview (SPEC §17.32, task 304). Every NixOS channel release publishes `packages.json.br`
 * (attr → name, version, meta.description; ~380 MB of JSON for 144k packages). The master streams it once per revision
 * into a compact index `<data>/nixpkgs/index-<revision>.tsv` (`attr \t version \t description`, ~10 MB) — never the
 * whole document in memory (the master container is capped at 512 MB) — and answers search and version diffs from it.
 *
 * A revision's release is found through the channel (`channels.nixos.org/<channel>/git-revision` redirects to the
 * current release directory) or, for an older commit, the release bucket's directory listing. The listing comes from
 * the bucket's S3 endpoint: releases.nixos.org answers a listing query with an HTML browser page, so no older release
 * was ever found there (task VM-925).
 */
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { pipeline } from 'node:stream/promises';
import { JSONParser } from '@streamparser/json';
import { NIXPKGS_REVISION } from '@vibem/shared';

export interface NixpkgsEntry {
  attr: string;
  version: string;
  description: string;
}

/** Where releases come from (the real one talks to channels.nixos.org / releases.nixos.org; tests use a fake). */
export interface NixpkgsSource {
  /** The channel's current commit and its release directory URL. */
  current(channel: string): Promise<{ revision: string; release: string }>;
  /** The release directory of a commit of the channel, or null when none is found. */
  release(channel: string, revision: string): Promise<string | null>;
  /** The release's `packages.json` (decompressed) as a byte stream. */
  packages(release: string): Promise<AsyncIterable<Uint8Array>>;
}

export class NixpkgsError extends Error {
  constructor(
    message: string,
    readonly code: 'not_found' | 'unavailable',
  ) {
    super(message);
    this.name = 'NixpkgsError';
  }
}

const CHANNELS = 'https://channels.nixos.org';
const RELEASES = 'https://releases.nixos.org';
/** The S3 bucket behind releases.nixos.org: its XML listing (`ListBucketResult`). */
const BUCKET = 'https://nix-releases.s3.amazonaws.com';

/**
 * Where a channel's releases live in the bucket and the start of their directory names, e.g. `nixos-26.05` →
 * `nixos/26.05/` + `nixos-26.05.`; unstable channels hold every release since 2013, so their listing starts at the
 * version of the current release (`nixos-unstable` with current `nixos-27.05pre1133805.c555305170f8` →
 * `nixos/unstable/` + `nixos-27.05pre`). Null = a channel the bucket has no directory for.
 */
export function releasePrefix(channel: string, currentRelease?: string | null): { dir: string; name: string } | null {
  const stable = /^nixos-(\d+\.\d+(?:-small)?)$/.exec(channel);
  if (stable) return { dir: `nixos/${stable[1]}/`, name: `nixos-${stable[1]!.replace(/-small$/, '')}.` };
  const unstable = /^(nixos|nixpkgs)-unstable(-small)?$/.exec(channel);
  if (!unstable) return null;
  const dir = unstable[1] === 'nixos' ? `nixos/unstable${unstable[2] ?? ''}/` : 'nixpkgs/';
  const version = /\/((?:nixos|nixpkgs)-\d+\.\d+pre)\d+\.[0-9a-f]+\/?$/.exec(currentRelease ?? '')?.[1];
  return { dir, name: version ?? `${unstable[1]}-` };
}

/** channels.nixos.org + releases.nixos.org (official, no auth). */
export function nixosSource(f: typeof fetch = fetch): NixpkgsSource {
  const get = async (url: string, timeoutMs = 30_000) => {
    const res = await f(url, { redirect: 'follow', signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw new NixpkgsError(`${url}: HTTP ${res.status}`, res.status === 404 ? 'not_found' : 'unavailable');
    return res;
  };
  const source: NixpkgsSource = {
    async current(channel) {
      const res = await get(`${CHANNELS}/${channel}/git-revision`);
      const revision = (await res.text()).trim();
      if (!NIXPKGS_REVISION.test(revision)) throw new NixpkgsError(`${channel}: unexpected revision`, 'unavailable');
      return { revision, release: res.url.replace(/\/git-revision$/, '') };
    },
    async release(channel, revision) {
      const cur = await source.current(channel).catch(() => null);
      if (cur?.revision === revision) return cur.release;
      // Older commits: the bucket lists release directories `nixos/26.05/nixos-26.05.<n>.<rev12>/`.
      const where = releasePrefix(channel, cur?.release);
      if (!where) return null;
      const prefix = `${where.dir}${where.name}`;
      let marker = '';
      for (let page = 0; page < 30; page++) {
        const url = `${BUCKET}/?delimiter=/&prefix=${encodeURIComponent(prefix)}${marker ? `&marker=${encodeURIComponent(marker)}` : ''}`;
        const xml = await (await get(url)).text();
        if (!xml.includes('<ListBucketResult')) {
          throw new NixpkgsError(`${BUCKET}: the release listing is not an S3 bucket listing`, 'unavailable');
        }
        const prefixes = [...xml.matchAll(/<Prefix>([^<]+)<\/Prefix>/g)].map((x) => x[1]!).filter((p) => p !== prefix);
        const hit = prefixes.find((p) => p.endsWith(`.${revision.slice(0, 12)}/`));
        if (hit) return `${RELEASES}/${hit.replace(/\/$/, '')}`;
        if (!/<IsTruncated>true<\/IsTruncated>/.test(xml) || prefixes.length === 0) return null;
        marker = /<NextMarker>([^<]+)<\/NextMarker>/.exec(xml)?.[1] ?? prefixes.at(-1)!;
      }
      return null;
    },
    async packages(release) {
      // S3 serves it with `content-encoding: br`, which fetch decodes.
      const res = await get(`${release}/packages.json.br`, 10 * 60_000);
      if (!res.body) throw new NixpkgsError(`${release}: empty packages.json`, 'unavailable');
      return res.body as unknown as AsyncIterable<Uint8Array>;
    },
  };
  return source;
}

const clean = (s: unknown) =>
  typeof s === 'string'
    ? s
        .replace(/[\t\r\n]+/g, ' ')
        .trim()
        .slice(0, 300)
    : '';

/** Streams a `packages.json` into index lines; returns the number of packages. */
export async function writeIndex(json: AsyncIterable<Uint8Array>, file: string): Promise<number> {
  const tmp = `${file}.tmp-${process.pid}`;
  const parser = new JSONParser({ paths: ['$.packages.*'], keepStack: false });
  let n = 0;
  let pending: string[] = [];
  let failure: unknown;
  parser.onValue = ({ value, key }) => {
    const v = value as { version?: unknown; meta?: { description?: unknown } } | undefined;
    if (typeof key !== 'string' || !v || typeof v !== 'object') return;
    pending.push(`${key}\t${clean(v.version)}\t${clean(v.meta?.description)}\n`);
    n++;
  };
  parser.onError = (err) => {
    failure = err;
  };
  const blocks = async function* () {
    for await (const chunk of json) {
      parser.write(chunk);
      if (failure) throw failure;
      if (pending.length >= 2000) {
        const block = pending.join('');
        pending = [];
        yield block;
      }
    }
    if (pending.length) yield pending.join('');
  };
  try {
    // pipeline(): a write that fails (a full disk) is this call's error, not an uncaught one (VM-2442).
    await pipeline(blocks, createWriteStream(tmp));
    if (n === 0) throw new NixpkgsError('packages.json listed no packages', 'unavailable');
    await rename(tmp, file);
    return n;
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
}

/** Indexes per revision in `<dir>`, at most two loaded at a time (current + candidate for a diff). */
export class NixpkgsIndex {
  private readonly loaded = new Map<string, Map<string, NixpkgsEntry>>();

  constructor(
    private readonly dir: string,
    private readonly source: NixpkgsSource,
  ) {}

  private file(revision: string): string {
    if (!NIXPKGS_REVISION.test(revision)) throw new NixpkgsError(`invalid revision ${revision}`, 'not_found');
    return join(this.dir, `index-${revision}.tsv`);
  }

  async has(revision: string): Promise<boolean> {
    return (await stat(this.file(revision)).catch(() => null))?.isFile() === true;
  }

  /** Downloads and indexes a revision of the channel (no-op when indexed); returns the package count or null. */
  async build(channel: string, revision: string): Promise<number | null> {
    if (await this.has(revision)) return null;
    const release = await this.source.release(channel, revision);
    if (!release) {
      throw new NixpkgsError(
        `no ${channel} release for nixpkgs ${revision.slice(0, 12)}: search needs a channel release's package list ` +
          `(releases.nixos.org); pick a ${channel} commit with \`vibem pkg update-nixpkgs\``,
        'not_found',
      );
    }
    await mkdir(this.dir, { recursive: true });
    return writeIndex(await this.source.packages(release), this.file(revision));
  }

  /** The index of a revision (it must be built). */
  async load(revision: string): Promise<Map<string, NixpkgsEntry>> {
    const cached = this.loaded.get(revision);
    if (cached) return cached;
    const map = new Map<string, NixpkgsEntry>();
    const lines = createInterface({ input: createReadStream(this.file(revision)), crlfDelay: Infinity });
    for await (const l of lines) {
      const [attr, version = '', description = ''] = l.split('\t');
      if (attr) map.set(attr, { attr, version, description });
    }
    if (this.loaded.size >= 2) this.loaded.delete(this.loaded.keys().next().value!);
    this.loaded.set(revision, map);
    return map;
  }

  /** Attr matches first (exact, prefix, substring), then description matches; case-insensitive. */
  async search(revision: string, query: string, limit = 50): Promise<NixpkgsEntry[]> {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    const rank = (e: NixpkgsEntry): number => {
      const a = e.attr.toLowerCase();
      const last = a.split('.').pop()!;
      if (a === q || last === q) return 0;
      if (a.startsWith(q) || last.startsWith(q)) return 1;
      if (a.includes(q)) return 2;
      if (e.description.toLowerCase().includes(q)) return 3;
      return -1;
    };
    const hits: { e: NixpkgsEntry; r: number }[] = [];
    for (const e of (await this.load(revision)).values()) {
      const r = rank(e);
      if (r >= 0) hits.push({ e, r });
    }
    hits.sort((x, y) => x.r - y.r || x.e.attr.length - y.e.attr.length || x.e.attr.localeCompare(y.e.attr));
    return hits.slice(0, limit).map((h) => h.e);
  }
}

export interface NixpkgsChange {
  attr: string;
  from: string | null;
  to: string | null;
  /** `shared` and/or `project:<slug>` lists that hold the package. */
  scopes: string[];
}

/** Version changes of the listed packages between two indexed revisions (unchanged ones are left out). */
export async function diffRevisions(
  index: NixpkgsIndex,
  from: string,
  to: string,
  listed: ReadonlyMap<string, string[]>,
): Promise<{ changes: NixpkgsChange[]; unchanged: number }> {
  const [a, b] = [await index.load(from), await index.load(to)];
  const changes: NixpkgsChange[] = [];
  let unchanged = 0;
  for (const [attr, scopes] of [...listed].sort(([x], [y]) => x.localeCompare(y))) {
    const old = a.get(attr)?.version ?? null;
    const next = b.get(attr)?.version ?? null;
    if (old === next) unchanged++;
    else changes.push({ attr, from: old, to: next, scopes });
  }
  return { changes, unchanged };
}
